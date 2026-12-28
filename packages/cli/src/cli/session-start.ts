
/**
 * Session start hook handler and onboarding notices.
 * Extracted from hooks-session.ts for modularity.
 */
import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { managesStoreGit } from "../sync/store-git.js";
import {
  buildHookContext,
  handleGuardSkip,
  debugLog,
  appendAuditLog,
  runtimeFile,
  sessionMarker,
  getProjectDirs,
  findProjectNameCaseInsensitive,
  projectSlugFromPath,
  updateRuntimeHealth,
  withFileLock,
  detectProject,
  isProjectHookEnabled,
  readProjectConfig,
  getProjectSourcePath,
  detectProjectDir,
  ensureLocalGitRepo,
  isProjectTracked,
  repairPreexistingInstall,
  errorMessage,
  getPhrenPath,
  resolveRuntimeProfile,
} from "./hooks-context.js";
import { FINDINGS_FILENAME } from "../data/access.js";
import { readInstallPreferences } from "../init/preferences.js";
import { resolveManagementCapabilities } from "../init/management-preset.js";
import { storeAwareProjectPath } from "../store-routing.js";
import { logger } from "../logger.js";
import {
  type SessionState,
  sessionFileForId,
  readSessionStateFile,
  writeSessionStateFile,
} from "../session/utils.js";
import { firstLine } from "../sync/outcome.js";
import { runBestEffortGit, countUnsyncedCommits, pullAtSessionStart } from "./session-git.js";
import { scheduleBackgroundMaintenance, scheduleBackgroundSync } from "./session-background.js";
import { mayBeUnmanagedWorker, readClaudeHookPayload } from "./claude-hook-payload.js";
import { resolveMcpProfile } from "../mcp/context.js";
import { clearRecallSeen } from "../recall/repeat.js";

const SESSION_START_ONBOARDING_MARKER = "session-start-onboarding-v1";
const SYNC_WARN_MARKER = "sync-broken-warned-v1";

function projectHasBootstrapSignals(phrenPath: string, project: string): boolean {
  // A team-store project keeps its findings in that store.
  const projectDir = storeAwareProjectPath(phrenPath, project) ?? path.join(phrenPath, project);
  const findingsPath = path.join(projectDir, FINDINGS_FILENAME);
  if (fs.existsSync(findingsPath)) {
    const findings = fs.readFileSync(findingsPath, "utf8");
    if (/^-\s+/m.test(findings)) return true;
  }


  return false;
}

export function getUntrackedProjectNotice(phrenPath: string, cwd: string): string | null {
  const profile = resolveRuntimeProfile(phrenPath);
  const projectDir = detectProjectDir(cwd, phrenPath);
  if (!projectDir) return null;
  const activeProfile = profile || undefined;
  // Check the exact current working directory against projects in the active profile.
  // This avoids prompting when cwd is already inside a tracked sourcePath.
  if (detectProject(phrenPath, cwd, activeProfile)) return null;
  if (detectProject(phrenPath, projectDir, activeProfile)) return null;
  const projectName = projectSlugFromPath(projectDir);
  if (isProjectTracked(phrenPath, projectName, activeProfile)) {
    const trackedName = getProjectDirs(phrenPath, activeProfile)
      .map((dir) => path.basename(dir))
      .find((name) => name.toLowerCase() === projectName)
      || findProjectNameCaseInsensitive(phrenPath, projectName)
      || projectName;
    const config = readProjectConfig(phrenPath, trackedName);
    const sourcePath = getProjectSourcePath(phrenPath, trackedName, config);
    if (!sourcePath) return null;
    const resolvedProjectDir = path.resolve(projectDir);
    const sameSource = resolvedProjectDir === sourcePath || resolvedProjectDir.startsWith(sourcePath + path.sep);
    if (sameSource) return null;
  }
  return [
    "<phren-notice>",
    "This project directory is not tracked by phren yet.",
    "Run `phren add` to track it now.",
    `Suggested command: \`phren add "${projectDir}"\``,
    "Ask the user whether they want to add it to phren now.",
    "If they say no, tell them they can always run `phren add` later.",
    "If they say yes, also ask whether phren should manage repo instruction files or leave their existing repo-owned CLAUDE/AGENTS files alone.",
    `Then use the \`add_project\` MCP tool with path="${projectDir}" and ownership="phren-managed"|"detached"|"repo-managed", or run \`phren add\` from that directory.`,
    "After onboarding, run `phren doctor` if hooks or MCP tools are not responding.",
    "<phren-notice>",
    "",
  ].join("\n");
}

export function getSessionStartOnboardingNotice(
  phrenPath: string,
  cwd: string,
  activeProject: string | null,
): string | null {
  const markerPath = sessionMarker(phrenPath, SESSION_START_ONBOARDING_MARKER);
  if (fs.existsSync(markerPath)) return null;

  if (getUntrackedProjectNotice(phrenPath, cwd)) return null;

  const profile = resolveRuntimeProfile(phrenPath);
  const trackedProjects = getProjectDirs(phrenPath, profile).filter((dir) => path.basename(dir) !== "global");

  if (trackedProjects.length === 0) {
    return [
      "<phren-notice>",
      "Phren onboarding: no tracked projects are active for this workspace yet.",
      "Start in a project repo and run `phren add` so SessionStart can inject project context.",
      "Run `phren doctor` to verify hooks and MCP wiring after setup.",
      "<phren-notice>",
      "",
    ].join("\n");
  }

  if (!activeProject) return null;
  if (projectHasBootstrapSignals(phrenPath, activeProject)) return null;

  return [
    "<phren-notice>",
    `Phren onboarding: project "${activeProject}" is tracked but memory is still empty.`,
    "Capture one finding with `add_finding` to seed future SessionStart context.",
    "Run `phren doctor` if setup seems incomplete.",
    "<phren-notice>",
    "",
  ].join("\n");
}

export async function handleHookSessionStart() {
  const payload = readClaudeHookPayload();
  // A hand-rolled claude -p worker registers under its launcher, then gets the usual context.
  try {
    if (mayBeUnmanagedWorker(payload)) {
      const { registerUnmanagedClaude } = await import("./claude-unmanaged.js");
      registerUnmanagedClaude(payload, getPhrenPath(), process.cwd());
    }
  }
  catch (err: unknown) { debugLog(`hook-session-start worker registration failed: ${errorMessage(err)}`); }
  const startedAt = new Date().toISOString();
  const ctx = buildHookContext();
  const { phrenPath, cwd, activeProject, manifest } = ctx;
  // A compacted or cleared conversation lost the bullets the prompt hook injected: let them come back.
  if (payload?.session_id && (payload.source === "compact" || payload.source === "clear")) clearRecallSeen(phrenPath, payload.session_id);

  // Check common guards (hooks enabled, tool enabled)
  if (!ctx.hooksEnabled) {
    handleGuardSkip(ctx, "hook_session_start", "disabled", { lastSessionStartAt: startedAt });
    return;
  }
  if (!ctx.toolHookEnabled) {
    handleGuardSkip(ctx, "hook_session_start", `tool_disabled tool=${ctx.hookTool}`);
    return;
  }

  try {
    repairPreexistingInstall(phrenPath);
  } catch (err: unknown) {
    debugLog(`hook-session-start repair failed: ${errorMessage(err)}`);
  }

  if (!isProjectHookEnabled(phrenPath, activeProject, "SessionStart")) {
    handleGuardSkip(ctx, "hook_session_start", `project_disabled project=${activeProject}`, { lastSessionStartAt: startedAt });
    return;
  }

  const local = manifest?.installMode === "project-local";
  if (local) {
    updateRuntimeHealth(phrenPath, {
      lastSessionStartAt: startedAt,
      lastSync: {
        lastPullAt: startedAt,
        lastPullStatus: "ok",
        lastPullDetail: "project-local mode does not manage git sync",
      },
    });
    appendAuditLog(phrenPath, "hook_session_start", "status=skipped-local");
    return;
  }

  const gitRepo = manifest?.syncMode === "workspace-git" || (!manifest && !managesStoreGit(phrenPath))
    ? { ok: true, fileOnly: true, initialized: false, detail: "Workspace manages Git. Saved files only." }
    : ensureLocalGitRepo(phrenPath);
  const remotes = gitRepo.ok && !gitRepo.fileOnly ? await runBestEffortGit(["remote"], phrenPath) : { ok: false, error: gitRepo.detail };
  const hasRemote = Boolean(remotes.ok && remotes.output && remotes.output.trim());
  const pull = !gitRepo.ok
    ? { ok: false, error: gitRepo.detail }
    : hasRemote
      ? await pullAtSessionStart(phrenPath)
      : {
          ok: true,
          output: gitRepo.fileOnly ? gitRepo.detail : gitRepo.initialized
            ? "initialized local git repo; no remote configured"
            : "local-only repo; no remote configured",
        };
  const skipped = "skipped" in pull && pull.skipped === true;
  // Loaded here, not at the top: link.js pulls in the Hook installer (~200 modules, ~120 ms) and this module is
  // also loaded by every prompt hook, which never runs doctor.
  const { runDoctor, repairMissingRepoLinks } = await import("../link/link.js");
  // A skipped pull can still count local tracking refs without contacting the remote.
  const remoteReachable = hasRemote && !skipped && pull.ok && "counts" in pull && !!pull.counts;
  const doctor = await runDoctor(phrenPath, false, false, undefined, { remoteReachable });
  if (doctor.checks.some(check => !check.ok && !check.name.includes(":global") && /^(symlink|skills-(manifest|commands|mirror)):/.test(check.name))) {
    try { repairMissingRepoLinks(phrenPath); }
    catch (err) { debugLog(`hook-session-start repo links: ${errorMessage(err)}`); }
  }
  const maintenanceScheduled = scheduleBackgroundMaintenance(phrenPath);
  // The pull has already counted what the upstream lacks.
  const ahead = "counts" in pull ? pull.counts?.ahead : undefined;
  const unsyncedCommits = hasRemote ? ahead ?? await countUnsyncedCommits(phrenPath) : 0;

  try { const { trackSession } = await import("../telemetry.js"); trackSession(phrenPath); } catch (err: unknown) {
    logger.debug("hooks-session", `hookSessionStart trackSession: ${errorMessage(err)}`);
  }

  updateRuntimeHealth(phrenPath, {
    lastSessionStartAt: startedAt,
    lastSync: {
      // A skipped pull tried nothing, so the last result stands.
      ...(skipped ? {} : {
        lastPullAt: startedAt,
        lastPullStatus: pull.ok ? "ok" as const : "error" as const,
        lastPullDetail: pull.ok ? (pull.output || "pull ok") : (pull.error || "pull failed"),
        // A failed pull keeps the last success: it is how long the store has been stuck.
        ...(pull.ok && hasRemote ? { lastSuccessfulPullAt: startedAt } : {}),
      }),
      unsyncedCommits,
      ...("counts" in pull && pull.counts ? pull.counts : {}),
    },
  });
  appendAuditLog(
    phrenPath,
    "hook_session_start",
    `pull=${hasRemote ? (skipped ? "skipped-busy" : pull.ok ? "ok" : "fail") : "skipped-local"} doctor=${doctor.ok ? "ok" : "issues"} maintenance=${maintenanceScheduled ? "scheduled" : "skipped"}`
  );

  // Pull non-primary stores from store registry (best-effort, non-blocking)
  try {
    const { canPushStore, getNonPrimaryStores } = await import("../store-registry.js");
    const otherStores = getNonPrimaryStores(phrenPath);
    let teamStoreAhead = false;
    for (const store of otherStores) {
      if (!managesStoreGit(store.path, store.role === "team")) continue;
      try {
        const storePull = await pullAtSessionStart(store.path, undefined, undefined, {
          team: store.role === "team" ? true : undefined,
          commitLocalWrites: store.role !== "readonly",
        });
        if (store.role === "team" && canPushStore(store) && (storePull.counts?.ahead ?? 0) > 0) teamStoreAhead = true;
      } catch (err: unknown) {
        debugLog(`session-start store-pull ${store.name}: ${errorMessage(err)}`);
      }
    }
    // The pull commits local writes; the background sync pushes them.
    if (teamStoreAhead && resolveManagementCapabilities(phrenPath).lifecycleAutomations) scheduleBackgroundSync(phrenPath);
  } catch {
    // store-registry not available or no stores — skip silently
  }

  // A store that cannot reach or merge with its remote is said at session
  // start (the one hook whose output the agent reads), at most once a day.
  try {
    const syncPrefs = readInstallPreferences(phrenPath);
    const noRemote = !gitRepo.fileOnly && syncPrefs.syncIntent === "sync" && !hasRemote;
    if (noRemote || (hasRemote && !pull.ok)) {
      const syncWarnPath = sessionMarker(phrenPath, SYNC_WARN_MARKER);
      let warnedAt = Number.NaN;
      try { warnedAt = Date.parse(fs.readFileSync(syncWarnPath, "utf8").trim()); } catch { /* never warned */ }
      if (Number.isNaN(warnedAt) || Date.now() - warnedAt > 86_400_000) {
        process.stdout.write([
          "<phren-notice>",
          noRemote
            ? "Sync is configured but no git remote is connected. Your phren data is local-only."
            : `The phren store did not sync with its remote: ${firstLine(pull.error) || "unknown error"}`,
          noRemote
            ? `To fix: cd ${phrenPath} && git remote add origin <YOUR_REPO_URL> && git push -u origin main`
            : "Tell the user. `phren doctor --fix` reconciles the store and says what it could not resolve.",
          "<phren-notice>",
          "",
        ].join("\n"));
        try {
          fs.writeFileSync(syncWarnPath, `${startedAt}\n`);
        } catch (err: unknown) {
          debugLog(`sync-warn marker write failed: ${errorMessage(err)}`);
        }
      }
    }
  } catch (err: unknown) {
    debugLog(`sync-intent check failed: ${errorMessage(err)}`);
  }

  // Keep lifecycle bookkeeping and actionable sync failures even on small.
  const presentation = resolveMcpProfile(phrenPath, process.env, payload?.hook_event_name === "SessionStart" ? ctx.hookTool : undefined);
  if (presentation === "core" || presentation === "full") {
    try {
      const notice = getUntrackedProjectNotice(phrenPath, cwd);
      if (notice) {
        process.stdout.write(notice);
        debugLog(`untracked project detected at ${cwd}`);
      }
      const onboarding = getSessionStartOnboardingNotice(phrenPath, cwd, activeProject);
      if (onboarding) {
        process.stdout.write(onboarding);
        try {
          fs.writeFileSync(sessionMarker(phrenPath, SESSION_START_ONBOARDING_MARKER), `${startedAt}\n`);
        } catch (err: unknown) {
          debugLog(`session-start onboarding marker write failed: ${errorMessage(err)}`);
        }
      }
    } catch (err: unknown) {
      debugLog(`session-start onboarding detection failed: ${errorMessage(err)}`);
    }
  }

  // ── Bridge: create a real session record so session_history tracks hook sessions ──
  // Uses a file lock to prevent concurrent SessionStart hooks from racing on
  // the active-hook-session pointer (read previous ID, end it, write new ID).
  try {
    const activeSessionFile = runtimeFile(phrenPath, "active-hook-session");

    withFileLock(activeSessionFile, () => {
      // Retroactively end the previous hook session (if any)
      try {
        const prevId = fs.readFileSync(activeSessionFile, "utf-8").trim();
        if (prevId) {
          const prevFile = sessionFileForId(phrenPath, prevId);
          const prevState = readSessionStateFile(prevFile);
          if (prevState && !prevState.endedAt) {
            writeSessionStateFile(prevFile, { ...prevState, endedAt: startedAt });
          }
        }
      } catch (err: unknown) {
        // ENOENT is expected on the very first session — only log other errors
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          debugLog(`session-bridge end-previous failed: ${errorMessage(err)}`);
        }
      }

      // Create new session record
      const sessionId = crypto.randomUUID();
      const sessionState: SessionState = {
        sessionId,
        project: activeProject || undefined,
        startedAt,
        findingsAdded: 0,
        hookCreated: true,
      };
      writeSessionStateFile(sessionFileForId(phrenPath, sessionId), sessionState);

      // Write active session ID atomically so other hooks (stop, tool) can reference it.
      // Plain text format (not JSON) because the reader uses readFileSync + trim.
      const tmpPath = `${activeSessionFile}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, sessionId + "\n");
      fs.renameSync(tmpPath, activeSessionFile);
      debugLog(`session-bridge created session ${sessionId.slice(0, 8)} for hook-driven session`);
    });
  } catch (err: unknown) {
    debugLog(`session-bridge failed: ${errorMessage(err)}`);
  }
}
