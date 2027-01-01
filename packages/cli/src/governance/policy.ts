import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { appendAuditLog, debugLog, getProjectDirs, isRecord, runtimeDir, runtimeHealthFile, withDefaults, phrenErr, PhrenError, phrenOk, type PhrenResult, resolveFindingsPath } from "../shared.js";
import { withBestEffortFileLock } from "./locks.js";
import { withFileLock, isFiniteNumber, hasValidSchemaVersion } from "../shared/governance.js";
import { errorMessage, isValidProjectName } from "../utils.js";
import { isProjectReference, resolveProjectForWrite, storeAwareProjectPath } from "../store-routing.js";
import { parsePhrenErrorCode, withoutPhrenErrorCode } from "../phren-core.js";
import { readProjectConfig, readProjectConfigStrict, type ProjectConfigOverrides } from "../project-config.js";
import { getActiveProfileDefaults, type ProfilePolicyDefaults } from "../profile-store.js";
import { runCustomHooks } from "../hooks.js";
import { renameOverSync } from "../phren-paths.js";
import {
  METADATA_REGEX,
  isCitationLine,
  isArchiveStart as isArchiveStartMeta,
  isArchiveEnd as isArchiveEndMeta,
  stripLifecycleMetadata as stripLifecycleMetadataMeta,
} from "../content/metadata.js";
import { findingAgeLimitDays } from "../content/citation.js";
import {
  isValidRetentionDays,
  RETENTION_DAYS_ERROR,
  VALID_FINDING_SENSITIVITY,
  VALID_PROACTIVITY_LEVELS,
  VALID_RISKY_SECTIONS,
} from "./policy-constants.js";

/** @internal Exported for tests. */
export const MAX_QUEUE_ENTRY_LENGTH = 500;

/** Size budgets. A budget of 0 is off. Nothing a person or agent wrote is ever removed for one. */
export interface StoreBudgets {
  /** Review queue entries per project; past it machine-generated entries are not queued there. */
  reviewEntries: number;
  /** This computer's primary `.runtime`, in MB (1,048,576 bytes); reported only. */
  runtimeMB: number;
  /** `.runtime/agent-fanouts-archive` in MB; past it the archive sweep deletes the oldest finished folders. */
  fanoutArchiveMB: number;
  /** Remove regenerable `.runtime` files unused this many days (`runtimeAgeOut`). */
  runtimeAgeOutDays: number;
  /** Off by default; on, it still waits for a week of daily store health lines. */
  runtimeAgeOut: boolean;
}

export interface RetentionPolicy {
  schemaVersion?: number;
  ttlDays: number;
  retentionDays: number;
  autoAcceptThreshold: number;
  minInjectConfidence: number;
  decay: {
    d30: number;
    d60: number;
    d90: number;
    d120: number;
  };
  budgets: StoreBudgets;
}

export interface WorkflowPolicy {
  schemaVersion?: number;
  lowConfidenceThreshold: number;
  riskySections: Array<"Review" | "Stale" | "Conflicts">;
  findingSensitivity: "minimal" | "conservative" | "balanced" | "aggressive";
}

export interface IndexPolicy {
  schemaVersion?: number;
  includeGlobs: string[];
  excludeGlobs: string[];
  includeHidden: boolean;
}

/**
 * Outcome of the push leg of a sync.
 *
 * `saved-local` means "committed, nothing to push or no remote" — a success.
 * It used to double as the report for a *failed* push, which is how a store
 * could go two months without syncing while every Stop hook looked healthy.
 * Failures now get their own values:
 *
 * - `pull-failed`          - the fetch/merge leg failed, so push never ran
 * - `push-failed`          — push was attempted and rejected
 * - `unrelated-histories`  — local and remote share no merge base; no amount of
 *                            retrying will fix it, so it is called out by name
 */
export type PushStatus =
  | "saved-local"
  | "saved-pushed"
  | "no-upstream"
  | "pull-failed"
  | "push-failed"
  | "unrelated-histories"
  | "error";

export const PUSH_STATUSES: readonly PushStatus[] = [
  "saved-local", "saved-pushed", "no-upstream", "pull-failed", "push-failed", "unrelated-histories", "error",
];

/** Push statuses that mean the store is NOT in sync with its remote. */
export const FAILED_PUSH_STATUSES: ReadonlySet<PushStatus> = new Set<PushStatus>([
  "pull-failed", "push-failed", "unrelated-histories", "error",
]);

export type AutoSaveStatus =
  | "clean"
  | "saved-local"
  | "saved-pushed"
  | "no-upstream"
  | "sync-failed"
  | "error";

export const AUTO_SAVE_STATUSES: readonly AutoSaveStatus[] = [
  "clean", "saved-local", "saved-pushed", "no-upstream", "sync-failed", "error",
];

export interface RuntimeHealth {
  schemaVersion?: number;
  lastSessionStartAt?: string;
  lastPromptAt?: string;
  lastStopAt?: string;
  lastAutoSave?: {
    at: string;
    status: AutoSaveStatus;
    detail?: string;
  };
  lastGovernance?: {
    at: string;
    status: "ok" | "error";
    detail: string;
  };
  lastSync?: {
    lastPullAt?: string;
    lastPullStatus?: "ok" | "error";
    lastPullDetail?: string;
    lastSuccessfulPullAt?: string;
    lastPushAt?: string;
    lastPushStatus?: PushStatus;
    lastPushDetail?: string;
    unsyncedCommits?: number;
    /**
     * Consecutive sync attempts that failed to reach the remote. Reset to 0 on
     * any successful push. This is what turns "one flaky push" into "this store
     * has been broken for weeks" without needing to keep a history.
     */
    consecutiveFailures?: number;
    /** Last time a push actually reached the remote. */
    lastSuccessfulPushAt?: string;
    /** Commits ahead of and behind the upstream tracking ref at the last sync outcome. */
    ahead?: number;
    behind?: number;
    /** The last failure of a store sync in plain words, cleared by the next full success. */
    lastError?: string;
    lastErrorAt?: string;
    /** Unresolved paths from the last store merge, cleared once upstream is integrated. */
    conflictFiles?: string[];
  };
}

export type SyncStatus = NonNullable<RuntimeHealth["lastSync"]>;

export interface BuildSyncStatusOpts {
  now: string;
  pushStatus: SyncStatus["lastPushStatus"];
  pushDetail?: string;
  pullAt?: string;
  pullStatus?: SyncStatus["lastPullStatus"];
  pullDetail?: string;
  successfulPullAt?: string;
  unsyncedCommits?: number;
  consecutiveFailures?: number;
  successfulPushAt?: string;
}

export function buildSyncStatus(opts: BuildSyncStatusOpts): SyncStatus {
  return {
    ...(opts.pullAt !== undefined ? { lastPullAt: opts.pullAt } : {}),
    ...(opts.pullStatus !== undefined ? { lastPullStatus: opts.pullStatus } : {}),
    ...(opts.pullDetail !== undefined ? { lastPullDetail: opts.pullDetail } : {}),
    ...(opts.successfulPullAt !== undefined ? { lastSuccessfulPullAt: opts.successfulPullAt } : {}),
    lastPushAt: opts.now,
    lastPushStatus: opts.pushStatus,
    ...(opts.pushDetail !== undefined ? { lastPushDetail: opts.pushDetail } : {}),
    ...(opts.unsyncedCommits !== undefined ? { unsyncedCommits: opts.unsyncedCommits } : {}),
    ...(opts.consecutiveFailures !== undefined ? { consecutiveFailures: opts.consecutiveFailures } : {}),
    ...(opts.successfulPushAt !== undefined ? { lastSuccessfulPushAt: opts.successfulPushAt } : {}),
  };
}

/** Warn after this many consecutive failed syncs. */
export const SYNC_FAILURE_WARN_RUNS = 3;
/** ...or after this many days without a successful push, whichever comes first. */
export const SYNC_FAILURE_WARN_DAYS = 3;

export interface SyncOutageAssessment {
  /** True when the store has been failing long enough to tell the user. */
  degraded: boolean;
  consecutiveFailures: number;
  daysSinceSuccess: number | null;
  /** One-line, user-facing explanation. Empty when not degraded. */
  summary: string;
}

/**
 * Decide whether a store's sync failures have gone on long enough to warrant a
 * visible warning. Pure so both the Stop hook and `phren status` can ask the
 * same question and get the same answer.
 */
export function assessSyncOutage(sync: SyncStatus | undefined, nowMs: number = Date.now()): SyncOutageAssessment {
  const consecutiveFailures = sync?.consecutiveFailures ?? 0;
  const failingNow = sync?.lastPushStatus !== undefined && FAILED_PUSH_STATUSES.has(sync.lastPushStatus);

  let daysSinceSuccess: number | null = null;
  const successAt = sync?.lastSuccessfulPushAt;
  if (successAt) {
    const parsed = Date.parse(successAt);
    if (!Number.isNaN(parsed)) daysSinceSuccess = (nowMs - parsed) / 86_400_000;
  }

  const staleTooLong = failingNow && daysSinceSuccess !== null && daysSinceSuccess >= SYNC_FAILURE_WARN_DAYS;
  const degraded = (failingNow && consecutiveFailures >= SYNC_FAILURE_WARN_RUNS) || staleTooLong;
  if (!degraded) return { degraded: false, consecutiveFailures, daysSinceSuccess, summary: "" };

  const parts: string[] = [];
  if (consecutiveFailures > 0) parts.push(`${consecutiveFailures} consecutive failed sync${consecutiveFailures === 1 ? "" : "s"}`);
  if (daysSinceSuccess !== null) parts.push(`last successful push ${Math.floor(daysSinceSuccess)}d ago`);
  if (sync?.unsyncedCommits) parts.push(`${sync.unsyncedCommits} unpushed commit(s)`);

  const cause = sync?.lastPushStatus === "unrelated-histories"
    ? "local and remote histories are unrelated — the remote was most likely re-initialized"
    : (sync?.lastPushDetail || sync?.lastPullDetail || "see `phren status` for details");

  return {
    degraded: true,
    consecutiveFailures,
    daysSinceSuccess,
    summary: `phren has not synced (${parts.join(", ")}): ${cause}`,
  };
}

export type RetentionPolicyPatch = Partial<Omit<RetentionPolicy, "decay" | "budgets">> & {
  decay?: Partial<RetentionPolicy["decay"]>;
  budgets?: Partial<StoreBudgets>;
};

export const GOVERNANCE_SCHEMA_VERSION = 1;

/** Default retention policy. Exported so {@link config/schema} can render one source of truth. */
export const DEFAULT_POLICY: RetentionPolicy = {
  schemaVersion: GOVERNANCE_SCHEMA_VERSION,
  ttlDays: 120,
  retentionDays: 365,
  autoAcceptThreshold: 0.75,
  minInjectConfidence: 0.35,
  decay: {
    d30: 1.0,
    d60: 0.85,
    d90: 0.65,
    d120: 0.45,
  },
  // review entries 0 to 231 (2 past 150), `.runtime` 1.1 GB and the fanout archive 332 MB.
  budgets: {
    reviewEntries: 150,
    runtimeMB: 1024,
    fanoutArchiveMB: 512,
    runtimeAgeOutDays: 30,
    runtimeAgeOut: false,
  },
};

const BUDGET_NUMBERS = ["reviewEntries", "runtimeMB", "fanoutArchiveMB", "runtimeAgeOutDays"] as const;
const PROJECT_BUDGETS = new Set(["reviewEntries"]);
const WHOLE_BUDGETS = new Set(["reviewEntries", "runtimeAgeOutDays"]);
/** Age-out never removes a file unused for less than a week. */
export const MIN_RUNTIME_AGE_OUT_DAYS = 7;

/**
 * Budgets with every field present. Only a number is read, so a numeric 0 is off and anything else
 * (a string, a negative number) keeps the default. Age-out days have no off value: under a week reads as the default.
 */
export function normalizeBudgets(raw: unknown): StoreBudgets {
  const data = isRecord(raw) ? raw : {};
  const budgets = { ...DEFAULT_POLICY.budgets };
  for (const key of BUDGET_NUMBERS) if (isFiniteNumber(data[key]) && data[key] >= 0) budgets[key] = data[key];
  if (budgets.runtimeAgeOutDays < MIN_RUNTIME_AGE_OUT_DAYS) budgets.runtimeAgeOutDays = DEFAULT_POLICY.budgets.runtimeAgeOutDays;
  if (typeof data.runtimeAgeOut === "boolean") budgets.runtimeAgeOut = data.runtimeAgeOut;
  return budgets;
}

/** Why a budgets patch from the CLI or set_config is refused, or null. A project sets only its review budget. */
export function budgetsPatchError(patch: unknown, scope: "global" | "project"): string | null {
  if (!isRecord(patch)) return "budgets must be an object of budget names and values";
  for (const [key, value] of Object.entries(patch)) {
    const name = `budgets.${key}`;
    if (key !== "runtimeAgeOut" && !(BUDGET_NUMBERS as readonly string[]).includes(key)) {
      return `Unknown budget ${name}: use ${[...BUDGET_NUMBERS, "runtimeAgeOut"].join(", ")}`;
    }
    if (scope === "project" && !PROJECT_BUDGETS.has(key)) return `${name} is set for the whole computer, not per project`;
    if (key === "runtimeAgeOut") {
      if (typeof value !== "boolean") return `${name} must be true or false`;
      continue;
    }
    if (!isFiniteNumber(value) || value < 0) return `${name} must be a number, 0 or more (0 turns it off)`;
    if (WHOLE_BUDGETS.has(key) && !Number.isInteger(value)) return `${name} must be a whole number`;
    if (key === "runtimeAgeOutDays" && value < MIN_RUNTIME_AGE_OUT_DAYS) return `${name} must be at least ${MIN_RUNTIME_AGE_OUT_DAYS}`;
  }
  return null;
}

/** This computer's runtime age-out opt-in, in `.runtime` (never synced): when it first saw age-out on, and whether its week has passed. */
export interface RuntimeAgeOutState { enabledSince: string; ready: boolean }

export const RUNTIME_AGE_OUT_STATE = "runtime-age-out.json";

export function readRuntimeAgeOutState(phrenPath: string): RuntimeAgeOutState | null {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(runtimeDir(phrenPath), RUNTIME_AGE_OUT_STATE), "utf8"));
    return isRecord(state) && typeof state.enabledSince === "string" && Number.isFinite(Date.parse(state.enabledSince))
      ? { enabledSince: state.enabledSince, ready: state.ready === true }
      : null;
  } catch { return null; }
}

/** Age-out (and the fanout archive's byte ceiling) acts only while it is on and this computer has waited its week. */
export function runtimeAgeOutActive(phrenPath: string): boolean {
  return getRetentionPolicy(phrenPath).budgets.runtimeAgeOut && readRuntimeAgeOutState(phrenPath)?.ready === true;
}

/**
 * A project's budgets: its own store's retention policy with the project's overrides. `resolved` is budgets a
 * caller already merged for `store` (the prompt hook's config); they are used only when that is the project's store.
 */
export function projectBudgets(phrenPath: string, project: string, resolved?: { store: string; budgets: StoreBudgets }): StoreBudgets {
  const dir = storeAwareProjectPath(phrenPath, project);
  const store = dir ? path.dirname(dir) : phrenPath;
  if (resolved && path.resolve(resolved.store) === path.resolve(store)) return resolved.budgets;
  return getRetentionPolicy(store, project).budgets;
}

/** Default workflow policy. Exported so {@link config/schema} can render one source of truth. */
export const DEFAULT_WORKFLOW_POLICY: WorkflowPolicy = {
  schemaVersion: GOVERNANCE_SCHEMA_VERSION,
  lowConfidenceThreshold: 0.7,
  riskySections: ["Stale", "Conflicts"],
  findingSensitivity: "balanced",
};

/** Default index policy. Exported so {@link config/schema} can render one source of truth. */
export const DEFAULT_INDEX_POLICY: IndexPolicy = {
  schemaVersion: GOVERNANCE_SCHEMA_VERSION,
  // Skills are instructions you invoke by name, not knowledge to retrieve:
  // indexed, they crowd the findings out of a prompt's context budget (nine of
  // twelve injections in one session were skill files). They stay reachable
  // through list_skills and the global AGENTS.md.
  includeGlobs: ["**/*.md"],
  excludeGlobs: ["**/.git/**", "**/node_modules/**", "**/dist/**", "**/build/**", "**/skills/**", "**/.claude/skills/**"],
  includeHidden: false,
};

const DEFAULT_RUNTIME_HEALTH: RuntimeHealth = {
  schemaVersion: GOVERNANCE_SCHEMA_VERSION,
};

function governanceDir(phrenPath: string): string {
  return path.join(phrenPath, ".config");
}

type GovernanceSchema =
  | "retention-policy"
  | "workflow-policy"
  | "index-policy";

function govFile(phrenPath: string, schema: GovernanceSchema): string {
  return path.join(governanceDir(phrenPath), GOVERNANCE_REGISTRY[schema].file);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function pickNumber(value: unknown, fallback: number): number {
  return isFiniteNumber(value) ? value : fallback;
}

function pickBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function cleanStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const cleaned = value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
  return cleaned.length ? cleaned : [...fallback];
}

const GOVERNANCE_VALIDATORS: Record<GovernanceSchema, (data: Record<string, unknown>) => boolean> = {
  "retention-policy": (data) =>
    hasValidSchemaVersion(data)
    && (!("retentionDays" in data) || isValidRetentionDays(data.retentionDays))
    && ["ttlDays", "autoAcceptThreshold", "minInjectConfidence"].every(
      (key) => !(key in data) || isFiniteNumber(data[key]),
    )
    && (!("decay" in data) || (() => {
      if (!isRecord(data.decay)) return false;
      const decay = data.decay;
      return ["d30", "d60", "d90", "d120"].every((key) => !(key in decay) || isFiniteNumber(decay[key]));
    })())
    && (!("budgets" in data) || isRecord(data.budgets)),
  "workflow-policy": (data) =>
    hasValidSchemaVersion(data)
    && (!("lowConfidenceThreshold" in data) || isFiniteNumber(data.lowConfidenceThreshold))
    && (!("riskySections" in data) || isStringArray(data.riskySections)),
  "index-policy": (data) =>
    hasValidSchemaVersion(data)
    && ["includeGlobs", "excludeGlobs"].every((key) => !(key in data) || isStringArray(data[key]))
    && (!("includeHidden" in data) || typeof data.includeHidden === "boolean"),
};

interface GovernanceRegistryEntry {
  file: string;
  validate: (data: Record<string, unknown>) => boolean;
  defaults: () => Record<string, unknown>;
  normalize: (data: Record<string, unknown>) => Record<string, unknown>;
}

const GOVERNANCE_REGISTRY: Record<GovernanceSchema, GovernanceRegistryEntry> = {
  "retention-policy": {
    file: "retention-policy.json",
    validate: GOVERNANCE_VALIDATORS["retention-policy"],
    defaults: () => ({ ...DEFAULT_POLICY }),
    normalize: (data) => normalizeRetentionPolicy(data) as unknown as Record<string, unknown>,
  },
  "workflow-policy": {
    file: "workflow-policy.json",
    validate: GOVERNANCE_VALIDATORS["workflow-policy"],
    defaults: () => ({ ...DEFAULT_WORKFLOW_POLICY }),
    normalize: (data) => normalizeWorkflowPolicy(data) as unknown as Record<string, unknown>,
  },
  "index-policy": {
    file: "index-policy.json",
    validate: GOVERNANCE_VALIDATORS["index-policy"],
    defaults: () => ({ ...DEFAULT_INDEX_POLICY }),
    normalize: (data) => normalizeIndexPolicy(data) as unknown as Record<string, unknown>,
  },
};

const GOVERNANCE_FILE_SCHEMAS: Record<string, GovernanceSchema> = Object.fromEntries(
  Object.entries(GOVERNANCE_REGISTRY).map(([schema, entry]) => [entry.file, schema as GovernanceSchema]),
);

export function validateGovernanceJson(filePath: string, schema: GovernanceSchema): boolean {
  try {
    if (!fs.existsSync(filePath)) return true;
    const raw = fs.readFileSync(filePath, "utf8");
    const data = JSON.parse(raw);
    if (!isRecord(data)) {
      debugLog(`validateGovernanceJson: ${filePath} is not a JSON object`);
      return false;
    }
    if (!GOVERNANCE_REGISTRY[schema].validate(data)) {
      debugLog(`validateGovernanceJson: ${filePath} failed ${schema} schema check`);
      return false;
    }
    return true;
  } catch (err: unknown) {
    debugLog(`validateGovernanceJson parse error for ${filePath}: ${errorMessage(err)}`);
    return false;
  }
}

function extractGovernanceVersion(_schema: GovernanceSchema, data: Record<string, unknown>): number {
  return typeof data.schemaVersion === "number" ? data.schemaVersion : 0;
}

function normalizeRuntimeHealth(data: Record<string, unknown>): RuntimeHealth {
  const normalized: RuntimeHealth = { schemaVersion: GOVERNANCE_SCHEMA_VERSION };
  if (typeof data.lastSessionStartAt === "string") normalized.lastSessionStartAt = data.lastSessionStartAt;
  if (typeof data.lastPromptAt === "string") normalized.lastPromptAt = data.lastPromptAt;
  if (typeof data.lastStopAt === "string") normalized.lastStopAt = data.lastStopAt;
  if (isRecord(data.lastAutoSave) && typeof data.lastAutoSave.at === "string" && (AUTO_SAVE_STATUSES as readonly string[]).includes(String(data.lastAutoSave.status))) {
    normalized.lastAutoSave = {
      at: data.lastAutoSave.at,
      status: data.lastAutoSave.status as AutoSaveStatus,
      detail: typeof data.lastAutoSave.detail === "string" ? data.lastAutoSave.detail : undefined,
    };
  }
  if (isRecord(data.lastGovernance) && typeof data.lastGovernance.at === "string" && ["ok", "error"].includes(String(data.lastGovernance.status)) && typeof data.lastGovernance.detail === "string") {
    normalized.lastGovernance = {
      at: data.lastGovernance.at,
      status: data.lastGovernance.status as "ok" | "error",
      detail: data.lastGovernance.detail,
    };
  }
  if (isRecord(data.lastSync)) {
    normalized.lastSync = {};
    if (typeof data.lastSync.lastPullAt === "string") normalized.lastSync.lastPullAt = data.lastSync.lastPullAt;
    if (["ok", "error"].includes(String(data.lastSync.lastPullStatus))) normalized.lastSync.lastPullStatus = data.lastSync.lastPullStatus as "ok" | "error";
    if (typeof data.lastSync.lastPullDetail === "string") normalized.lastSync.lastPullDetail = data.lastSync.lastPullDetail;
    if (typeof data.lastSync.lastSuccessfulPullAt === "string") normalized.lastSync.lastSuccessfulPullAt = data.lastSync.lastSuccessfulPullAt;
    if (typeof data.lastSync.lastPushAt === "string") normalized.lastSync.lastPushAt = data.lastSync.lastPushAt;
    if ((PUSH_STATUSES as readonly string[]).includes(String(data.lastSync.lastPushStatus))) normalized.lastSync.lastPushStatus = data.lastSync.lastPushStatus as PushStatus;
    if (typeof data.lastSync.lastPushDetail === "string") normalized.lastSync.lastPushDetail = data.lastSync.lastPushDetail;
    if (isFiniteNumber(data.lastSync.unsyncedCommits)) normalized.lastSync.unsyncedCommits = data.lastSync.unsyncedCommits;
    if (isFiniteNumber(data.lastSync.consecutiveFailures)) normalized.lastSync.consecutiveFailures = data.lastSync.consecutiveFailures;
    if (typeof data.lastSync.lastSuccessfulPushAt === "string") normalized.lastSync.lastSuccessfulPushAt = data.lastSync.lastSuccessfulPushAt;
    if (isFiniteNumber(data.lastSync.ahead)) normalized.lastSync.ahead = data.lastSync.ahead;
    if (isFiniteNumber(data.lastSync.behind)) normalized.lastSync.behind = data.lastSync.behind;
    if (typeof data.lastSync.lastError === "string") normalized.lastSync.lastError = data.lastSync.lastError;
    if (typeof data.lastSync.lastErrorAt === "string") normalized.lastSync.lastErrorAt = data.lastSync.lastErrorAt;
    if (Array.isArray(data.lastSync.conflictFiles)) {
      normalized.lastSync.conflictFiles = data.lastSync.conflictFiles.filter((file): file is string => typeof file === "string");
    }
  }
  return normalized;
}

function normalizeRetentionPolicy(data: Record<string, unknown>): RetentionPolicy {
  const decay = isRecord(data.decay) ? data.decay : {};
  return {
    schemaVersion: GOVERNANCE_SCHEMA_VERSION,
    ttlDays: pickNumber(data.ttlDays, DEFAULT_POLICY.ttlDays),
    retentionDays: pickNumber(data.retentionDays, DEFAULT_POLICY.retentionDays),
    autoAcceptThreshold: pickNumber(data.autoAcceptThreshold, DEFAULT_POLICY.autoAcceptThreshold),
    minInjectConfidence: pickNumber(data.minInjectConfidence, DEFAULT_POLICY.minInjectConfidence),
    decay: {
      d30: pickNumber(decay.d30, DEFAULT_POLICY.decay.d30),
      d60: pickNumber(decay.d60, DEFAULT_POLICY.decay.d60),
      d90: pickNumber(decay.d90, DEFAULT_POLICY.decay.d90),
      d120: pickNumber(decay.d120, DEFAULT_POLICY.decay.d120),
    },
    budgets: normalizeBudgets(data.budgets),
  };
}

function normalizeWorkflowPolicy(data: Record<string, unknown>): WorkflowPolicy {
  const validSections = new Set(["Review", "Stale", "Conflicts"]);
  const riskySections = Array.isArray(data.riskySections)
    ? data.riskySections.filter((section): section is "Review" | "Stale" | "Conflicts" => validSections.has(String(section)))
    : [];
  const findingSensitivity = ["minimal", "conservative", "balanced", "aggressive"].includes(String(data.findingSensitivity))
    ? String(data.findingSensitivity) as WorkflowPolicy["findingSensitivity"]
    : DEFAULT_WORKFLOW_POLICY.findingSensitivity;
  return {
    schemaVersion: GOVERNANCE_SCHEMA_VERSION,
    lowConfidenceThreshold: pickNumber(data.lowConfidenceThreshold, DEFAULT_WORKFLOW_POLICY.lowConfidenceThreshold),
    riskySections: riskySections.length ? riskySections : [...DEFAULT_WORKFLOW_POLICY.riskySections],
    findingSensitivity,
  };
}

function normalizeIndexPolicy(data: Record<string, unknown>): IndexPolicy {
  return {
    schemaVersion: GOVERNANCE_SCHEMA_VERSION,
    includeGlobs: cleanStringArray(data.includeGlobs, DEFAULT_INDEX_POLICY.includeGlobs),
    excludeGlobs: cleanStringArray(data.excludeGlobs, DEFAULT_INDEX_POLICY.excludeGlobs),
    includeHidden: pickBoolean(data.includeHidden, DEFAULT_INDEX_POLICY.includeHidden),
  };
}

// ── Per-project config resolution ────────────────────────────────────────────

export interface ResolvedConfig {
  findingSensitivity: WorkflowPolicy["findingSensitivity"];
  proactivity: {
    base?: "high" | "medium" | "low";
    findings?: "high" | "medium" | "low";
  };
  retentionPolicy: RetentionPolicy;
  workflowPolicy: WorkflowPolicy;
}

export {
  VALID_PROACTIVITY_LEVELS,
  VALID_FINDING_SENSITIVITY,
  type FindingSensitivityLevel,
  VALID_RISKY_SECTIONS,
} from "./policy-constants.js";

function pickEnum<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === "string" && allowed.includes(value as T) ? value as T : undefined;
}

function pickPositiveInt(value: unknown): number | undefined {
  return Number.isInteger(value) && typeof value === "number" && value > 0 ? value : undefined;
}

function pickNonNegativeInt(value: unknown): number | undefined {
  return Number.isInteger(value) && typeof value === "number" && value >= 0 ? value : undefined;
}

function pickUnitInterval(value: unknown): number | undefined {
  return isFiniteNumber(value) && value >= 0 && value <= 1 ? value : undefined;
}

function normalizeProjectConfigOverrides(raw: unknown): ProjectConfigOverrides | undefined {
  if (!isRecord(raw)) return undefined;

  const retentionRaw = isRecord(raw.retentionPolicy) ? raw.retentionPolicy : undefined;
  const decayRaw = retentionRaw && isRecord(retentionRaw.decay) ? retentionRaw.decay : undefined;
  const retentionPolicy: ProjectConfigOverrides["retentionPolicy"] | undefined = retentionRaw
    ? {
      ttlDays: pickPositiveInt(retentionRaw.ttlDays),
      retentionDays: pickPositiveInt(retentionRaw.retentionDays),
      autoAcceptThreshold: pickUnitInterval(retentionRaw.autoAcceptThreshold),
      minInjectConfidence: pickUnitInterval(retentionRaw.minInjectConfidence),
      decay: decayRaw
        ? {
          d30: pickUnitInterval(decayRaw.d30),
          d60: pickUnitInterval(decayRaw.d60),
          d90: pickUnitInterval(decayRaw.d90),
          d120: pickUnitInterval(decayRaw.d120),
        }
        : undefined,
    }
    : undefined;
  if (retentionPolicy && retentionPolicy.decay && Object.values(retentionPolicy.decay).every((value) => value === undefined)) {
    delete retentionPolicy.decay;
  }
  // A project can set its own review budget; the computer-wide ones stay global.
  const budgetsRaw = retentionRaw && isRecord(retentionRaw.budgets) ? retentionRaw.budgets : undefined;
  const budgets = {
    reviewEntries: pickNonNegativeInt(budgetsRaw?.reviewEntries),
  };
  if (retentionPolicy && Object.values(budgets).some((value) => value !== undefined)) retentionPolicy.budgets = budgets;

  const workflowRaw = isRecord(raw.workflowPolicy) ? raw.workflowPolicy : undefined;
  const workflowPolicy: ProjectConfigOverrides["workflowPolicy"] | undefined = workflowRaw
    ? {
      lowConfidenceThreshold: pickUnitInterval(workflowRaw.lowConfidenceThreshold),
      riskySections: Array.isArray(workflowRaw.riskySections)
        ? workflowRaw.riskySections.filter((section): section is "Review" | "Stale" | "Conflicts" =>
          typeof section === "string" && VALID_RISKY_SECTIONS.includes(section as "Review" | "Stale" | "Conflicts"))
        : undefined,
    }
    : undefined;
  if (workflowPolicy && workflowPolicy.riskySections && workflowPolicy.riskySections.length === 0) {
    delete workflowPolicy.riskySections;
  }

  const overrides: ProjectConfigOverrides = {
    findingSensitivity: pickEnum(raw.findingSensitivity, VALID_FINDING_SENSITIVITY),
    proactivity: pickEnum(raw.proactivity, VALID_PROACTIVITY_LEVELS),
    proactivityFindings: pickEnum(raw.proactivityFindings, VALID_PROACTIVITY_LEVELS),
    retentionPolicy: retentionPolicy && Object.values(retentionPolicy).some((value) => value !== undefined)
      ? retentionPolicy
      : undefined,
    workflowPolicy: workflowPolicy && Object.values(workflowPolicy).some((value) => value !== undefined)
      ? workflowPolicy
      : undefined,
  };
  return overrides;
}

function readProjectConfigOverrides(phrenPath: string, projectName: string): ProjectConfigOverrides | undefined {
  try {
    const config = readProjectConfig(phrenPath, projectName);
    return normalizeProjectConfigOverrides(config.config);
  } catch {
    return undefined;
  }
}

export function getProjectConfigOverrides(phrenPath: string, projectName: string): ProjectConfigOverrides | null {
  return readProjectConfigOverrides(phrenPath, projectName) ?? null;
}

export function mergeConfig(phrenPath: string, projectName?: string, profile?: string): ResolvedConfig {
  const globalRetention = getRetentionPolicyGlobal(phrenPath);
  const globalWorkflow = getWorkflowPolicyGlobal(phrenPath);

  if (projectName && !isProjectReference(phrenPath, projectName)) {
    debugLog(`mergeConfig: invalid project name "${projectName}", using global defaults`);
    projectName = undefined;
  }

  // Load profile-level defaults (global → profile → project resolution chain)
  let profileDefaults: ProfilePolicyDefaults | undefined;
  try {
    profileDefaults = getActiveProfileDefaults(phrenPath, profile);
  } catch {
    // profile defaults are best-effort
  }

  // Apply profile defaults on top of global to get the profile-level base
  const profileRetention: RetentionPolicy = profileDefaults?.retentionPolicy
    ? {
      schemaVersion: globalRetention.schemaVersion,
      ttlDays: profileDefaults.retentionPolicy.ttlDays ?? globalRetention.ttlDays,
      retentionDays: profileDefaults.retentionPolicy.retentionDays ?? globalRetention.retentionDays,
      autoAcceptThreshold: profileDefaults.retentionPolicy.autoAcceptThreshold ?? globalRetention.autoAcceptThreshold,
      minInjectConfidence: profileDefaults.retentionPolicy.minInjectConfidence ?? globalRetention.minInjectConfidence,
      decay: {
        d30: profileDefaults.retentionPolicy.decay?.d30 ?? globalRetention.decay.d30,
        d60: profileDefaults.retentionPolicy.decay?.d60 ?? globalRetention.decay.d60,
        d90: profileDefaults.retentionPolicy.decay?.d90 ?? globalRetention.decay.d90,
        d120: profileDefaults.retentionPolicy.decay?.d120 ?? globalRetention.decay.d120,
      },
      budgets: globalRetention.budgets,
    }
    : globalRetention;

  const profileWorkflow: WorkflowPolicy = profileDefaults
    ? {
      schemaVersion: globalWorkflow.schemaVersion,
      lowConfidenceThreshold: profileDefaults.workflowPolicy?.lowConfidenceThreshold ?? globalWorkflow.lowConfidenceThreshold,
      riskySections: profileDefaults.workflowPolicy?.riskySections?.length
        ? profileDefaults.workflowPolicy.riskySections
        : globalWorkflow.riskySections,
      findingSensitivity: profileDefaults.findingSensitivity ?? globalWorkflow.findingSensitivity,
    }
    : globalWorkflow;

  if (!projectName) {
    return {
      findingSensitivity: profileWorkflow.findingSensitivity,
      proactivity: {
        base: profileDefaults?.proactivity,
        findings: profileDefaults?.proactivityFindings,
      },
      retentionPolicy: profileRetention,
      workflowPolicy: profileWorkflow,
    };
  }

  const overrides = readProjectConfigOverrides(phrenPath, projectName);
  if (!overrides) {
    return {
      findingSensitivity: profileWorkflow.findingSensitivity,
      proactivity: {
        base: profileDefaults?.proactivity,
        findings: profileDefaults?.proactivityFindings,
      },
      retentionPolicy: profileRetention,
      workflowPolicy: profileWorkflow,
    };
  }

  // Merge retention policy: profile as base, project overrides on top
  const retentionOverride = overrides.retentionPolicy;
  const mergedRetention: RetentionPolicy = retentionOverride
    ? {
      schemaVersion: profileRetention.schemaVersion,
      ttlDays: retentionOverride.ttlDays ?? profileRetention.ttlDays,
      retentionDays: retentionOverride.retentionDays ?? profileRetention.retentionDays,
      autoAcceptThreshold: retentionOverride.autoAcceptThreshold ?? profileRetention.autoAcceptThreshold,
      minInjectConfidence: retentionOverride.minInjectConfidence ?? profileRetention.minInjectConfidence,
      decay: {
        d30: retentionOverride.decay?.d30 ?? profileRetention.decay.d30,
        d60: retentionOverride.decay?.d60 ?? profileRetention.decay.d60,
        d90: retentionOverride.decay?.d90 ?? profileRetention.decay.d90,
        d120: retentionOverride.decay?.d120 ?? profileRetention.decay.d120,
      },
      budgets: {
        ...profileRetention.budgets,
        reviewEntries: retentionOverride.budgets?.reviewEntries ?? profileRetention.budgets.reviewEntries,
      },
    }
    : profileRetention;

  // Merge workflow policy: profile as base, project overrides on top
  const workflowOverride = overrides.workflowPolicy;
  const mergedWorkflow: WorkflowPolicy = {
    schemaVersion: profileWorkflow.schemaVersion,
    lowConfidenceThreshold: workflowOverride?.lowConfidenceThreshold ?? profileWorkflow.lowConfidenceThreshold,
    riskySections: workflowOverride?.riskySections?.length
      ? workflowOverride.riskySections
      : profileWorkflow.riskySections,
    findingSensitivity: overrides.findingSensitivity ?? profileWorkflow.findingSensitivity,
  };

  return {
    findingSensitivity: mergedWorkflow.findingSensitivity,
    proactivity: {
      base: overrides.proactivity ?? profileDefaults?.proactivity,
      findings: overrides.proactivityFindings ?? profileDefaults?.proactivityFindings,
    },
    retentionPolicy: mergedRetention,
    workflowPolicy: mergedWorkflow,
  };
}

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const basename = path.basename(filePath);
    const schema = GOVERNANCE_FILE_SCHEMAS[basename];
    if (schema && !validateGovernanceJson(filePath, schema)) {
      debugLog(`readJsonFile: ${filePath} failed validation, using defaults`);
      return fallback;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const fileVersion = schema ? extractGovernanceVersion(schema, parsed) : (typeof parsed.schemaVersion === "number" ? parsed.schemaVersion : 0);
    if (fileVersion > GOVERNANCE_SCHEMA_VERSION) {
      debugLog(`Warning: ${filePath} has schemaVersion ${fileVersion}, expected <= ${GOVERNANCE_SCHEMA_VERSION}. Consider updating phren.`);
    }
    return parsed as T;
  } catch (err: unknown) {
    debugLog(`readJsonFile failed for ${filePath}: ${errorMessage(err)}`);
    return fallback;
  }
}

function writeJsonFileUnlocked(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.tmp-${crypto.randomUUID()}`);
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n");
  renameOverSync(tmpPath, filePath);
}

function getRetentionPolicyGlobal(phrenPath: string): RetentionPolicy {
  const parsed = readJsonFile<Partial<RetentionPolicy>>(govFile(phrenPath, "retention-policy"), {});
  const merged = withDefaults(parsed, DEFAULT_POLICY);
  merged.budgets = normalizeBudgets(merged.budgets);
  return merged;
}

export function getRetentionPolicy(phrenPath: string, projectName?: string): RetentionPolicy {
  if (projectName) return mergeConfig(phrenPath, projectName).retentionPolicy;
  return getRetentionPolicyGlobal(phrenPath);
}

// A missing policy has defaults. A broken one must never silently supply a deletion cutoff.
// Validate after patching so an explicit correction keeps the other settings.
function checkedRetentionPolicy(file: string, patch: RetentionPolicyPatch = {}): PhrenResult<RetentionPolicy> {
  let raw: unknown = {};
  const invalid = "Cannot read the retention policy. Fix .config/retention-policy.json and retry.";
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return phrenErr(invalid, PhrenError.VALIDATION_ERROR);
  }
  if (!isRecord(raw)) return phrenErr(invalid, PhrenError.VALIDATION_ERROR);
  const next = { ...raw, ...patch };
  if ("retentionDays" in next && !isValidRetentionDays(next.retentionDays)) {
    return phrenErr(`Invalid .config/retention-policy.json. ${RETENTION_DAYS_ERROR}`, PhrenError.VALIDATION_ERROR);
  }
  if (!GOVERNANCE_VALIDATORS["retention-policy"](next)) return phrenErr(invalid, PhrenError.VALIDATION_ERROR);
  const current = withDefaults(raw as Partial<RetentionPolicy>, DEFAULT_POLICY);
  return phrenOk({
    ...current,
    ...patch,
    decay: { ...current.decay, ...patch.decay },
    budgets: normalizeBudgets({ ...current.budgets, ...patch.budgets }),
  });
}

export function updateRetentionPolicy(phrenPath: string, patch: RetentionPolicyPatch): PhrenResult<RetentionPolicy> {
  // Read and write under one lock, or a concurrent patch's fields are lost.
  const file = govFile(phrenPath, "retention-policy");
  const next = withFileLock(file, () => {
    const result = checkedRetentionPolicy(file, patch);
    if (result.ok) writeJsonFileUnlocked(file, result.data);
    return result;
  });
  if (next.ok) appendAuditLog(phrenPath, "update_policy", JSON.stringify(next.data));
  return next;
}

function getWorkflowPolicyGlobal(phrenPath: string): WorkflowPolicy {
  const parsed = readJsonFile<Partial<WorkflowPolicy>>(govFile(phrenPath, "workflow-policy"), {});
  const keys = Object.keys(DEFAULT_WORKFLOW_POLICY) as (keyof WorkflowPolicy)[];
  const values = Object.fromEntries(keys.filter(key => Object.hasOwn(parsed, key)).map(key => [key, parsed[key]]));
  const merged = withDefaults(values, DEFAULT_WORKFLOW_POLICY);
  const validSections = new Set(["Review", "Stale", "Conflicts"]);
  merged.riskySections = merged.riskySections.filter((section) => validSections.has(section));
  if (!merged.riskySections.length) merged.riskySections = DEFAULT_WORKFLOW_POLICY.riskySections;
  if (!["minimal", "conservative", "balanced", "aggressive"].includes(merged.findingSensitivity)) {
    merged.findingSensitivity = DEFAULT_WORKFLOW_POLICY.findingSensitivity;
  }
  return merged;
}

export function getWorkflowPolicy(phrenPath: string, projectName?: string): WorkflowPolicy {
  if (projectName) return mergeConfig(phrenPath, projectName).workflowPolicy;
  return getWorkflowPolicyGlobal(phrenPath);
}

export function updateWorkflowPolicy(phrenPath: string, patch: Partial<WorkflowPolicy>): PhrenResult<WorkflowPolicy> {
  const file = govFile(phrenPath, "workflow-policy");
  const next = withFileLock(file, () => {
    const merged = patchedWorkflowPolicy(getWorkflowPolicy(phrenPath), patch);
    writeJsonFileUnlocked(file, merged);
    return merged;
  });
  appendAuditLog(phrenPath, "update_workflow_policy", JSON.stringify(next));
  return phrenOk(next);
}

function patchedWorkflowPolicy(current: WorkflowPolicy, patch: Partial<WorkflowPolicy>): WorkflowPolicy {
  const riskySections = Array.isArray(patch.riskySections)
    ? patch.riskySections.filter((section): section is "Review" | "Stale" | "Conflicts" => ["Review", "Stale", "Conflicts"].includes(String(section)))
    : current.riskySections;
  const findingSensitivity = patch.findingSensitivity && ["minimal", "conservative", "balanced", "aggressive"].includes(String(patch.findingSensitivity))
    ? patch.findingSensitivity
    : current.findingSensitivity;
  const next: WorkflowPolicy = {
    schemaVersion: current.schemaVersion ?? GOVERNANCE_SCHEMA_VERSION,
    lowConfidenceThreshold: patch.lowConfidenceThreshold ?? current.lowConfidenceThreshold,
    riskySections: riskySections.length ? riskySections : current.riskySections,
    findingSensitivity,
  };
  return next;
}

/** An index glob is matched from each project's folder and stays inside it:
 * relative, with no `..` and no backslash (an escape in a glob, a separator
 * on Windows). Blank entries are not globs. */
export function isProjectGlob(glob: unknown): glob is string {
  return typeof glob === "string" && glob.length <= 1024 && !/\p{Cc}/u.test(glob)
    && glob.trim().length > 0 && !/^([/~]|[A-Za-z]:)/.test(glob.trim()) && !glob.includes("..") && !glob.includes("\\");
}

export function getIndexPolicy(phrenPath: string): IndexPolicy {
  const parsed = readJsonFile<Partial<IndexPolicy>>(govFile(phrenPath, "index-policy"), {});
  const merged = withDefaults(parsed, DEFAULT_INDEX_POLICY);
  // The file syncs with the store, so what it holds is checked on every read.
  merged.includeGlobs = merged.includeGlobs.filter(isProjectGlob);
  merged.excludeGlobs = merged.excludeGlobs.filter(isProjectGlob);
  if (!merged.includeGlobs.length) merged.includeGlobs = DEFAULT_INDEX_POLICY.includeGlobs;
  if (!merged.excludeGlobs.length) merged.excludeGlobs = DEFAULT_INDEX_POLICY.excludeGlobs;
  return merged;
}

export function updateIndexPolicy(phrenPath: string, patch: Partial<IndexPolicy>): PhrenResult<IndexPolicy> {
  for (const key of ["includeGlobs", "excludeGlobs"] as const) {
    const globs = patch[key];
    if (globs !== undefined && (!Array.isArray(globs) || !globs.every((glob: unknown) =>
      isProjectGlob(glob) || (typeof glob === "string" && /^ *$/.test(glob) && glob.length <= 1024)
    ))) {
      return phrenErr(`Invalid ${key}. Use relative index globs of at most 1024 characters without "..", backslashes, or control characters.`, PhrenError.VALIDATION_ERROR);
    }
  }
  if (patch.includeHidden !== undefined && typeof patch.includeHidden !== "boolean") {
    return phrenErr("includeHidden must be a boolean.", PhrenError.VALIDATION_ERROR);
  }
  const file = govFile(phrenPath, "index-policy");
  const next = withFileLock(file, () => {
    const merged = patchedIndexPolicy(getIndexPolicy(phrenPath), patch);
    writeJsonFileUnlocked(file, merged);
    return merged;
  });
  appendAuditLog(phrenPath, "update_index_policy", JSON.stringify(next));
  return phrenOk(next);
}

function patchedIndexPolicy(current: IndexPolicy, patch: Partial<IndexPolicy>): IndexPolicy {
  const next: IndexPolicy = {
    schemaVersion: current.schemaVersion ?? GOVERNANCE_SCHEMA_VERSION,
    includeGlobs: Array.isArray(patch.includeGlobs)
      ? patch.includeGlobs.filter((glob): glob is string => typeof glob === "string" && glob.trim().length > 0)
      : current.includeGlobs,
    excludeGlobs: Array.isArray(patch.excludeGlobs)
      ? patch.excludeGlobs.filter((glob): glob is string => typeof glob === "string" && glob.trim().length > 0)
      : current.excludeGlobs,
    includeHidden: patch.includeHidden ?? current.includeHidden,
  };
  return next;
}

export function getRuntimeHealth(phrenPath: string): RuntimeHealth {
  const parsed = readJsonFile<Record<string, unknown>>(runtimeHealthFile(phrenPath), {});
  if (!isRecord(parsed)) return { ...DEFAULT_RUNTIME_HEALTH };
  return normalizeRuntimeHealth(parsed);
}

export function updateRuntimeHealth(phrenPath: string, patch: Partial<RuntimeHealth>): RuntimeHealth {
  const file = runtimeHealthFile(phrenPath);
  return withFileLock(file, () => updateRuntimeHealthUnlocked(file, patch));
}

export function recordPromptHealth(phrenPath: string): void {
  const file = runtimeHealthFile(phrenPath);
  withBestEffortFileLock(file, () => updateRuntimeHealthUnlocked(file, { lastPromptAt: new Date().toISOString() }));
}

function updateRuntimeHealthUnlocked(file: string, patch: Partial<RuntimeHealth>): RuntimeHealth {
  const parsed = readJsonFile<Record<string, unknown>>(file, {});
  const current = isRecord(parsed) ? normalizeRuntimeHealth(parsed) : { ...DEFAULT_RUNTIME_HEALTH };
  const next: RuntimeHealth = {
    schemaVersion: current.schemaVersion ?? GOVERNANCE_SCHEMA_VERSION,
    ...current,
    ...patch,
    lastAutoSave: patch.lastAutoSave ?? current.lastAutoSave,
    lastGovernance: patch.lastGovernance ?? current.lastGovernance,
    lastSync: patch.lastSync ? { ...(current.lastSync ?? {}), ...patch.lastSync } : current.lastSync,
  };
  writeJsonFileUnlocked(file, next);
  return next;
}

function normalizeBulletForQueue(line: string): string {
  return line.startsWith("- ") ? line.slice(2).trim() : line.trim();
}

function cleanQueueEntryText(raw: string): string {
  return String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/\0/g, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/\\[nrt]/g, " ")
    .replace(/\\"/g, "\"")
    .replace(/\\\\/g, "\\")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeQueueEntryText(
  raw: string,
  opts: { truncate?: boolean } = {},
): PhrenResult<{ text: string; truncated: boolean }> {
  const cleaned = cleanQueueEntryText(raw);
  if (!cleaned) return phrenErr("Memory text cannot be empty.", PhrenError.EMPTY_INPUT);
  if (cleaned.length <= MAX_QUEUE_ENTRY_LENGTH) {
    return phrenOk({ text: cleaned, truncated: false });
  }
  if (!opts.truncate) {
    return phrenErr(
      `Memory text exceeds maximum length of ${MAX_QUEUE_ENTRY_LENGTH} characters (got ${cleaned.length}). Shorten it before saving.`,
      PhrenError.VALIDATION_ERROR,
    );
  }
  return phrenOk({
    text: cleaned.slice(0, MAX_QUEUE_ENTRY_LENGTH - 1).trimEnd() + "…",
    truncated: true,
  });
}

/**
 * A queue entry that carries structured provenance alongside its text.
 *
 * `meta` is a pre-rendered run of HTML comments (e.g. `<!-- source:extract -->
 * <!-- phren:cite {...} -->`) appended verbatim to the queue line. It exists so a
 * queued candidate stays *promotable*: `approveQueueItem` reads it back and hands
 * the same repo/commit/source provenance to the normal add-finding path, which
 * makes a promoted finding indistinguishable from one added directly.
 *
 * Producers build the comments themselves (this module deliberately does not import
 * the citation helpers, to keep governance free of a content-layer import cycle).
 */
export interface ReviewQueueEntry {
  text: string;
  meta?: string;
}

export type ReviewQueueEntryInput = string | ReviewQueueEntry;

/** Matches a string made up entirely of HTML comments (and whitespace). */
const QUEUE_META_ONLY_RE = /^(?:\s*<!--(?:(?!-->)[\s\S])*?-->)+\s*$/;

/** Strip every HTML comment from a line. */
function stripQueueComments(line: string): string {
  return line.replace(/<!--(?:(?!-->)[\s\S])*?-->/g, " ");
}

/**
 * Identity key for queue dedup: the entry's visible text with the date prefix,
 * bullet marker, and metadata comments removed. Comment-insensitive so a line
 * that gained provenance metadata still dedups against the same text queued
 * before metadata existed.
 */
function queueDedupKey(line: string): string {
  return stripQueueComments(line.trim())
    .replace(/^-\s*/, "")
    .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * `machine`: an entry phren generated on its own (governance, TTL review, extraction, the tool hook, a dream's
 * proposal), held back while the project's queue is over its review budget. `explicit`, the default: an entry
 * a person or agent asked for, which always goes in.
 */
export type ReviewQueueOrigin = "machine" | "explicit";

/** Over budget a machine-generated batch fails with `OVER_BUDGET`, so callers can tell it from a duplicate (ok, 0). */
export function appendReviewQueue(
  phrenPath: string,
  project: string,
  section: "Review" | "Stale" | "Conflicts",
  entries: ReviewQueueEntryInput[],
  opts: { origin: ReviewQueueOrigin },
): PhrenResult<number> {
  if (!isValidProjectName(project)) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  const resolvedDir = storeAwareProjectPath(phrenPath, project);
  if (!resolvedDir || !fs.existsSync(resolvedDir)) return phrenErr(`Project "${project}" not found in phren.`, PhrenError.PROJECT_NOT_FOUND);
  const queuePath = path.join(resolvedDir, "review.md");
  // A caller compiled without an origin (plain JS) counts as machine-generated, so the budget never fails open.
  const budget = (opts?.origin ?? "machine") === "machine" ? projectBudgets(phrenPath, project).reviewEntries : 0;
  const today = new Date().toISOString().slice(0, 10);

  const normalized: Array<{ text: string; meta: string }> = [];
  for (const entry of entries) {
    const rawText = typeof entry === "string" ? entry : entry.text;
    const rawMeta = typeof entry === "string" ? "" : (entry.meta ?? "");
    const sanitized = normalizeQueueEntryText(normalizeBulletForQueue(rawText), { truncate: true });
    if (!sanitized.ok) continue;
    if (sanitized.data.truncated) {
      debugLog(`appendReviewQueue: truncated oversized queue entry for ${project}`);
    }
    // Metadata must be comments only and single-line — anything else would leak
    // producer-controlled markup into a file humans read and agents may render.
    const meta = rawMeta.replace(/[\r\n]+/g, " ").trim();
    const safeMeta = meta && QUEUE_META_ONLY_RE.test(meta) ? meta : "";
    if (meta && !safeMeta) {
      debugLog(`appendReviewQueue: dropped non-comment queue metadata for ${project}`);
    }
    normalized.push({ text: sanitized.data.text, meta: safeMeta });
  }
  if (normalized.length === 0) return phrenOk(0);

  return withFileLock(queuePath, () => {
    let content = "";
    if (fs.existsSync(queuePath)) {
      content = fs.readFileSync(queuePath, "utf8");
    } else {
      content = `# ${project} Review Queue\n\n## Review\n\n## Stale\n\n## Conflicts\n`;
    }

    const lines = content.split("\n");
    // Over budget, a machine-generated batch waits; the daily store health line names the project.
    const queued = lines.filter((line) => line.startsWith("- ")).length;
    if (budget > 0 && queued > budget) {
      const held = `held back ${normalized.length} machine-generated entr${normalized.length === 1 ? "y" : "ies"}`;
      debugLog(`appendReviewQueue: ${project} review queue over budget (${queued}/${budget}), ${held}`);
      return phrenErr(`${project}'s review queue is over its budget (${queued} of ${budget}); ${held}.`, PhrenError.OVER_BUDGET);
    }
    const secHeader = `## ${section}`;
    let secIdx = lines.findIndex((line) => line.trim() === secHeader);
    if (secIdx === -1) {
      lines.push("", secHeader, "");
      secIdx = lines.length - 2;
    }

    let insertAt = secIdx + 1;
    while (insertAt < lines.length && !lines[insertAt].startsWith("## ")) insertAt++;

    // Dedup by entry text only (date prefix and metadata comments stripped) so the
    // same finding isn't queued again every day.
    const existingKeys = new Set(lines.filter((line) => line.trim().startsWith("- ")).map(queueDedupKey));
    const toInsert: string[] = [];
    for (const entry of normalized) {
      const key = queueDedupKey(entry.text);
      if (!key || existingKeys.has(key)) continue;
      existingKeys.add(key);
      toInsert.push(`- [${today}] ${entry.text}${entry.meta ? ` ${entry.meta}` : ""}`);
    }
    if (!toInsert.length) return phrenOk(0);

    lines.splice(insertAt, 0, ...toInsert, "");
    fs.writeFileSync(queuePath, lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n");
    return phrenOk(toInsert.length);
  });
}

export interface PruneMemoriesResult {
  /** Human-readable summary (plus dry-run detail lines), ready to print. */
  message: string;
  /** Entries deleted for exceeding the retention window. */
  pruned: number;
  /** TTL-expired entries promoted into review.md's `## Stale` section. */
  ttlExpired: number;
  /** Of those, entries not queued because the project's review queue was over its budget. */
  heldBack: number;
}

/**
 * Read the retrieval log once and index the most recent retrieval per document key.
 * Keys match what cli-hooks-output's recordRetrieval writes: `<project>/FINDINGS.md:<type>`.
 */
function lastRetrievalByDocument(phrenPath: string): Map<string, number> {
  const byKey = new Map<string, number>();
  const logPath = path.join(runtimeDir(phrenPath), "retrieval-log.jsonl");
  if (!fs.existsSync(logPath)) return byKey;
  try {
    for (const line of fs.readFileSync(logPath, "utf8").split("\n")) {
      if (!line) continue;
      let entry: { file?: unknown; section?: unknown; retrievedAt?: unknown };
      try {
        entry = JSON.parse(line) as { file?: unknown; section?: unknown; retrievedAt?: unknown };
      } catch {
        continue;
      }
      if (typeof entry.file !== "string" || typeof entry.retrievedAt !== "string") continue;
      const ts = Date.parse(entry.retrievedAt);
      if (Number.isNaN(ts)) continue;
      const key = `${entry.file}:${entry.section}`;
      if (ts > (byKey.get(key) || 0)) byKey.set(key, ts);
    }
  } catch (err: unknown) {
    debugLog(`pruneDeadMemories: retrieval log unreadable: ${errorMessage(err)}`);
  }
  return byKey;
}

/**
 * Findings past their TTL that haven't been retrieved recently, rendered for the queue.
 * Entries without a `<!-- created: -->` stamp are skipped defensively.
 */
function collectTtlExpiredEntries(
  file: string,
  project: string,
  ttlDays: number,
  lastRetrieval: Map<string, number>,
): ReviewQueueEntry[] {
  const now = Date.now();
  const expired: ReviewQueueEntry[] = [];
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8");
  } catch (err: unknown) {
    debugLog(`pruneDeadMemories: ${file} unreadable for TTL scan: ${errorMessage(err)}`);
    return expired;
  }

  for (const line of content.split("\n")) {
    if (!line.startsWith("- ")) continue;
    const createdMatch = line.match(/<!--\s*created:\s*(\d{4}-\d{2}-\d{2})\s*-->/);
    if (!createdMatch) continue;
    const createdDate = createdMatch[1];
    const createdMs = Date.parse(`${createdDate}T00:00:00Z`);
    if (Number.isNaN(createdMs)) continue;
    // The trust filter's expiry: a typed finding lives as long as its type allows, in place of the TTL.
    const limitDays = findingAgeLimitDays(line, ttlDays);
    if (Math.floor((now - createdMs) / 86_400_000) <= limitDays) continue;
    const retrievalGraceDays = Math.floor(limitDays / 2);

    // Retrieval is logged at document level, so look up the document key rather than
    // the bullet.
    const retrievedAt = lastRetrieval.get(`${project}/${path.basename(file)}:findings`) || 0;
    const daysSinceRetrieval = retrievedAt ? Math.floor((now - retrievedAt) / 86_400_000) : Infinity;
    if (daysSinceRetrieval <= retrievalGraceDays) continue;

    // The id lets a review find the whole finding again when its text was cut for the queue.
    expired.push({ text: `[ttl-expired: ${createdDate}] ${line.slice(2).trim()}`, meta: line.match(METADATA_REGEX.findingId)?.[0] });
  }
  return expired;
}

/**
 * Delete entries past the retention window and promote TTL-expired entries into review.md.
 *
 * TTL promotion lives here rather than in the CLI handler so that nightly maintenance
 * (`handleBackgroundMaintenance`, which calls this directly) gets it too — previously it
 * only ran on a manual `phren maintain prune`, leaving `## Stale` empty while `## Review`
 * filled up.
 */
export function pruneDeadMemories(phrenPath: string, project?: string, dryRun?: boolean): PhrenResult<PruneMemoriesResult> {
  if (project && !isValidProjectName(project)) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  let dirs: string[];
  if (project) {
    try {
      const owner = resolveProjectForWrite(phrenPath, project);
      phrenPath = owner.store.path;
      dirs = [owner.projectDir];
    } catch (err) {
      const message = errorMessage(err);
      return phrenErr(withoutPhrenErrorCode(message), parsePhrenErrorCode(message) ?? PhrenError.VALIDATION_ERROR);
    }
  } else {
    dirs = getProjectDirs(phrenPath).filter((dir) => path.basename(dir) !== "global");
  }
  let pruned = 0;
  const dryRunDetails: string[] = [];

  // Check every cutoff before changing the first file. Normal config reads discard
  // invalid overrides, which could shorten a project's retention without warning.
  const global = checkedRetentionPolicy(govFile(phrenPath, "retention-policy"));
  if (!global.ok) return phrenErr(`Pruning stopped. ${global.error}`, global.code);
  let profileDays: number | undefined;
  try {
    profileDays = getActiveProfileDefaults(phrenPath, undefined, true)?.retentionPolicy?.retentionDays;
  } catch (err) {
    return phrenErr(`Pruning stopped. ${errorMessage(err)}`, PhrenError.VALIDATION_ERROR);
  }
  const targets: Array<{ dir: string; file: string; cutoffDays: number }> = [];
  for (const dir of dirs) {
    const file = resolveFindingsPath(dir);
    if (!file) continue;
    const name = path.basename(dir);
    let days: number | undefined;
    try {
      days = readProjectConfigStrict(phrenPath, name).config?.retentionPolicy?.retentionDays;
    } catch {
      return phrenErr(`Pruning stopped. Check ${name}/phren.project.yaml and retry.`, PhrenError.VALIDATION_ERROR);
    }
    if (days !== undefined && !isValidRetentionDays(days)) {
      return phrenErr(`Pruning stopped. Invalid ${name}/phren.project.yaml. ${RETENTION_DAYS_ERROR}`, PhrenError.VALIDATION_ERROR);
    }
    targets.push({ dir, file, cutoffDays: days ?? profileDays ?? global.data.retentionDays });
  }

  for (const { dir, file, cutoffDays } of targets) {
    // Q23: see docs/decisions/Q23-per-file-lock-concurrent-writers.md
    withFileLock(file, () => {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      let currentDate: string | null = null;
      const next: string[] = [];
      let inArchive = false;

      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        // Detect archive block start (both <details> and phren:archive:start markers)
        if (isArchiveStartMeta(line)) {
          inArchive = true;
          next.push(line);
          continue;
        }
        // Detect archive block end
        if (isArchiveEndMeta(line)) {
          inArchive = false;
          next.push(line);
          continue;
        }
        const heading = line.match(/^## (\d{4}-\d{2}-\d{2})$/);
        if (heading) {
          currentDate = heading[1];
          next.push(line);
          continue;
        }
        if (line.startsWith("- ") && !inArchive && currentDate) {
          const age = Math.floor((Date.now() - Date.parse(`${currentDate}T00:00:00Z`)) / 86_400_000);
          if (!Number.isNaN(age) && age > cutoffDays) {
            pruned++;
            if (dryRun) dryRunDetails.push(`[${path.basename(dir)}] ${line.slice(0, 80)}`);
            const nextLine = lines[index + 1] || "";
            if (isCitationLine(nextLine)) {
              index++;
            }
            continue;
          }
        }
        if (isCitationLine(line)) {
          const previous = next.length ? next[next.length - 1] : "";
          if (!previous.startsWith("- ")) continue;
        }
        next.push(line);
      }
      if (!dryRun) {
        const tmpFile = file + `.tmp-${crypto.randomUUID()}`;
        fs.writeFileSync(tmpFile, next.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n");
        renameOverSync(tmpFile, file);
      }
    });
  }

  // TTL enforcement: promote entries older than ttlDays that haven't been retrieved recently.
  const lastRetrieval = lastRetrievalByDocument(phrenPath);
  let ttlExpired = 0;
  let heldBack = 0;
  for (const { dir, file } of targets) {
    const projectName = path.basename(dir);
    const expiredEntries = collectTtlExpiredEntries(file, projectName, getRetentionPolicy(phrenPath, projectName).ttlDays, lastRetrieval);
    if (!expiredEntries.length) continue;
    ttlExpired += expiredEntries.length;
    if (dryRun) {
      for (const entry of expiredEntries) {
        dryRunDetails.push(`[dry-run] [${projectName}] Would move to review queue: ${entry.text.slice(0, 120)}`);
      }
      continue;
    }
    const queued = appendReviewQueue(phrenPath, projectName, "Stale", expiredEntries, { origin: "machine" });
    if (!queued.ok && queued.code === PhrenError.OVER_BUDGET) heldBack += expiredEntries.length;
  }

  const entries = (n: number) => `${n} TTL-expired entr${n === 1 ? "y" : "ies"}`;
  const moved = ttlExpired - heldBack;
  const ttlLine = (moved > 0 ? `\n${dryRun ? "Would move" : "Moved"} ${entries(moved)} to review.md` : "")
    + (heldBack > 0 ? `\nHeld back ${entries(heldBack)}: the review queue is over its budget` : "");

  if (dryRun) {
    const summary = `[dry-run] Would prune ${pruned} stale memory entr${pruned === 1 ? "y" : "ies"}.`;
    const detail = dryRunDetails.length ? `${summary}\n${dryRunDetails.join("\n")}` : summary;
    return phrenOk({ message: `${detail}${ttlLine}`, pruned, ttlExpired, heldBack });
  }

  appendAuditLog(phrenPath, "prune_memories", `project=${project || "all"} pruned=${pruned} ttl_expired=${ttlExpired} held_back=${heldBack}`);
  return phrenOk({
    message: `Pruned ${pruned} stale memory entr${pruned === 1 ? "y" : "ies"}.${ttlLine}`,
    pruned,
    ttlExpired,
    heldBack,
  });
}

function mergeLifecycleAndIdComments(primary: string, fallback: string): string {
  const extract = (line: string, pattern: RegExp): string | undefined => line.match(pattern)?.[0];
  const strip = (line: string): string => {
    let result = line.replace(/\s*<!--\s*fid:[a-z0-9]{8}\s*-->/gi, "");
    result = stripLifecycleMetadataMeta(result);
    return result;
  };

  const fid = extract(primary, METADATA_REGEX.findingId) ?? extract(fallback, METADATA_REGEX.findingId);
  const status = extract(primary, METADATA_REGEX.status) ?? extract(fallback, METADATA_REGEX.status);
  const statusUpdated = extract(primary, METADATA_REGEX.statusUpdated) ?? extract(fallback, METADATA_REGEX.statusUpdated);
  const statusReason = extract(primary, METADATA_REGEX.statusReason) ?? extract(fallback, METADATA_REGEX.statusReason);
  const statusRef = extract(primary, METADATA_REGEX.statusRef) ?? extract(fallback, METADATA_REGEX.statusRef);

  const base = strip(primary).trimEnd();
  const suffix = [fid, status, statusUpdated, statusReason, statusRef].filter((part): part is string => Boolean(part));
  return suffix.length > 0 ? `${base} ${suffix.join(" ")}` : base;
}

export function consolidateProjectFindings(phrenPath: string, project: string, dryRun?: boolean): PhrenResult<string> {
  if (!isValidProjectName(project)) return phrenErr(`Invalid project name: "${project}".`, PhrenError.INVALID_PROJECT_NAME);
  const file = resolveFindingsPath(path.join(phrenPath, project));
  if (!file) return phrenErr(`No FINDINGS.md found for "${project}".`, PhrenError.FILE_NOT_FOUND);

  // Q23: see docs/decisions/Q23-per-file-lock-concurrent-writers.md
  const result = withFileLock(file, (): PhrenResult<string> => {
    const raw = fs.readFileSync(file, "utf8");
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);

    // Q12: see docs/decisions/Q12-active-vs-archive-separation.md
    const archiveBlocks: string[] = [];
    const activeLines: string[] = [];
    let inArchive = false;
    let currentArchiveBlock: string[] = [];

    for (const line of lines) {
      const archiveStart = isArchiveStartMeta(line);
      const archiveEnd = isArchiveEndMeta(line);

      if (!inArchive && archiveStart) {
        inArchive = true;
        currentArchiveBlock = [line];
        // If the start and end are on the same line, close immediately
        if (archiveEnd && isArchiveStartMeta(line) && isArchiveEndMeta(line)) {
          archiveBlocks.push(...currentArchiveBlock);
          currentArchiveBlock = [];
          inArchive = false;
        }
        continue;
      }
      if (inArchive) {
        currentArchiveBlock.push(line);
        if (archiveEnd) {
          archiveBlocks.push(...currentArchiveBlock);
          currentArchiveBlock = [];
          inArchive = false;
        }
        continue;
      }
      activeLines.push(line);
    }
    // Any unclosed archive block goes to archive verbatim
    if (currentArchiveBlock.length) archiveBlocks.push(...currentArchiveBlock);

    // The bullet writer cannot reproduce heading findings or their paragraphs.
    if (activeLines.some((line) => /^###\s+.+/.test(line))) {
      return phrenErr(`Kept ${project}'s findings unchanged. Convert heading findings to dated bullets before consolidating.`, PhrenError.VALIDATION_ERROR);
    }

    // Process only the active section: deduplicate bullets within each date group
    const byDate = new Map<string, Map<string, { bullet: string; citation?: string }>>();
    let currentDate: string | null = null;
    const title = activeLines.find((line: string) => line.startsWith("# ")) || `# ${project} Findings`;
    let totalBullets = 0;
    let uniqueBullets = 0;

    for (let index = 0; index < activeLines.length; index++) {
      const line = activeLines[index];
      const heading = line.match(/^## (\d{4}-\d{2}-\d{2})$/);
      if (heading) {
        const date = heading[1];
        currentDate = date;
        if (!byDate.has(date)) byDate.set(date, new Map<string, { bullet: string; citation?: string }>());
        continue;
      }
      if (line.startsWith("- ") && currentDate) {
        totalBullets++;
        const key = line.trim().toLowerCase().replace(METADATA_REGEX.findingId, "").replace(/\s+/g, " ");
        const nextLine = activeLines[index + 1] || "";
        const citation = isCitationLine(nextLine) ? nextLine : undefined;
        const trimmedBullet = line.trimEnd();
        const existing = byDate.get(currentDate)?.get(key);
        if (!existing) {
          byDate.get(currentDate)?.set(key, { bullet: trimmedBullet, citation });
          uniqueBullets++;
        } else {
          existing.bullet = mergeLifecycleAndIdComments(existing.bullet, trimmedBullet);
          if (!existing.citation && citation) existing.citation = citation;
        }
        if (citation) index++;
      }
    }

    // The rewrite below holds only what was read under a date heading.
    const undated = activeLines.filter((line) => line.startsWith("- ")).length - totalBullets;
    if (undated > 0) {
      return phrenErr(`Kept ${project}'s findings as they are: ${undated} finding(s) stand under no date heading and would be lost by consolidating.`, PhrenError.VALIDATION_ERROR);
    }

    const dates = [...byDate.keys()].sort().reverse();
    const duplicatesRemoved = totalBullets - uniqueBullets;

    if (dryRun) {
      return phrenOk(`[dry-run] ${project}: ${totalBullets} bullets, ${duplicatesRemoved} duplicate(s) would be removed, ${dates.length} date section(s).`);
    }

    // Reconstruct: consolidated active section first, then verbatim archive blocks
    const out: string[] = [title, ""];
    for (const date of dates) {
      const items = [...(byDate.get(date)?.values() || [])];
      if (!items.length) continue;
      out.push(`## ${date}`, "");
      for (const item of items) {
        out.push(item.bullet);
        if (item.citation) out.push(item.citation);
      }
      out.push("");
    }
    // Append archive blocks verbatim (separated by a blank line if there's active content)
    if (archiveBlocks.length) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      out.push(...archiveBlocks);
    }

    fs.copyFileSync(file, file + ".bak");
    const tmpFile = file + `.tmp-${crypto.randomUUID()}`;
    fs.writeFileSync(tmpFile, out.join(eol).trimEnd() + eol);
    renameOverSync(tmpFile, file);
    appendAuditLog(phrenPath, "consolidate_project", `project=${project} dates=${dates.length}`);
    return phrenOk(`Consolidated findings for ${project}.`);
  });
  // Fire post-consolidate hook outside the file lock to avoid deadlock
  // if the hook command reads or writes FINDINGS.md.
  if (result.ok) {
    runCustomHooks(phrenPath, "post-consolidate", { PHREN_PROJECT: project });
  }
  return result;
}
