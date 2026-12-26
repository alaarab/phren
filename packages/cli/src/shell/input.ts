import { nonInteractiveGitEnv } from "../utils-helpers.js";
/**
 * Command palette and input handling for the phren interactive shell.
 * Extracted from shell.ts to keep the orchestrator under 300 lines.
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  addFinding,
  addProjectToProfile,
  listProjectCards,
  readFindings,
  readReviewQueue,
  removeProjectFromProfile,
  resetShellState,
  saveShellState,
  setMachineProfile,
  ShellState,
  loadShellState,
  type FindingItem,
} from "../data/access.js";
import { runtimeFile } from "../shared.js";
import { handleGovernMemories } from "../cli/govern.js";
import { runSearch } from "../cli/search.js";
import { consolidateProjectFindings } from "../governance/policy.js";
import { normalizeFindingText } from "../content/metadata.js";
import { removeOneFinding, undoFindingChange } from "../finding/changes.js";
import { phrenErr, PhrenError, phrenOk, type PhrenResult } from "../phren-core.js";
import { ensureProject } from "../shared/data-utils.js";
import { style } from "./render.js";
import { SUB_VIEWS, enabledSubViews, TAB_ICONS, type DoctorResultLike, type ShellDeps, type ShellView, type UndoEntry } from "./types.js";
import { visibleSkills, getHookEntries, writeInstallPreferences } from "./view.js";
import { resolveProjectStorePath } from "../cli/namespaces-utils.js";
import { openInEditor } from "../editor/launch.js";
import { removeSkillPath, setSkillEnabledAndSync } from "../skill/files.js";
import {
  resultMsg,
  editDistance,
  splitCommandLine,
  queueByFilter,
} from "./palette.js";
import { errorMessage } from "../utils.js";
import { logger } from "../logger.js";
import type { GraphController } from "./graph/controller.js";

interface PaletteHost {
  phrenPath: string;
  profile: string;
  state: ShellState;
  deps: ShellDeps;
  showHelp: boolean;
  healthCache: { at: number; result: DoctorResultLike } | undefined;
  setMessage(msg: string): void;
  setView(view: ShellState["view"]): void;
  confirmThen(label: string, action: () => void): void;
  pushUndo(entry: UndoEntry): void;
  ensureProjectSelected(): string | null;
  popUndo(): string;
}

/** Extended host interface for navigation and view-action methods */
export interface NavigationHost extends PaletteHost {
  currentCursor(): number;
  setCursor(n: number): void;
  moveCursor(delta: number): void;
  getListItems(): { id?: string; stableId?: string; name?: string; text?: string; line?: string; path?: string; scopeType?: string; storePath?: string }[];
  startInput(ctx: string, initial: string): void;
  inputMqId: string;
  prevHealthView: ShellView | undefined;
  filter: string | undefined;
  setFilter(value: string): void;
  /** The knowledge-graph view's controller (created on first use). */
  graph(): GraphController;
  /** Run something with the terminal released; false when the host cannot. */
  suspend(fn: () => Promise<void> | void): Promise<boolean>;
  /** Open a file in the shell's own modal editor. */
  openEditor(filePath: string, label: string, kind: "skill" | "claude", scope?: string, storePath?: string): boolean;
}

/**
 * The file `e` and `E` edit for the current view. Skills edit their own
 * markdown; a project edits the AGENTS.md the store owns and symlinks into the
 * repo, so editing here reaches every linked checkout.
 */
export function editTargetFor(
  host: NavigationHost,
  item: { name?: string; path?: string; storePath?: string } | undefined,
): { path: string; label: string; kind: "skill" | "claude" } | null {
  if (host.state.view === "Skills") {
    if (!item?.path) return null;
    return { path: item.path, label: item.name ?? path.basename(item.path), kind: "skill" };
  }
  if (host.state.view === "Projects") {
    const project = item?.name ?? host.state.project;
    if (!project) return null;
    const store = resolveProjectStorePath(host.phrenPath, project);
    return { path: path.join(store, project, "AGENTS.md"), label: `${project}/AGENTS.md`, kind: "claude" };
  }
  return null;
}


type ChosenFinding = Pick<FindingItem, "id" | "text" | "stableId">;

/** The one finding a typed id (L3, fid:…) or text means. An id is never searched for as text. */
function chooseFinding(phrenPath: string, project: string, match: string): PhrenResult<ChosenFinding> {
  const all = readFindings(phrenPath, project);
  if (!all.ok) return all;
  let hits: FindingItem[];
  if (/^L\d+$/i.test(match)) hits = all.data.filter((item) => item.id === match.toUpperCase());
  else if (/^fid:/i.test(match)) hits = all.data.filter((item) => item.stableId === match.slice(4).toLowerCase());
  else {
    const needle = normalizeFindingText(match);
    if (!needle) return phrenErr("Nothing to match.", PhrenError.EMPTY_INPUT);
    hits = all.data.filter((item) => normalizeFindingText(item.text) === needle);
    if (hits.length === 0) hits = all.data.filter((item) => normalizeFindingText(item.text).includes(needle));
  }
  if (hits.length === 0) return phrenErr(`No finding matches "${match}".`, PhrenError.NOT_FOUND);
  if (hits.length > 1) return phrenErr(`${hits.length} findings match "${match}": ${hits.slice(0, 5).map((item) => item.id).join(", ")}. Use one of these ids.`, PhrenError.AMBIGUOUS_MATCH);
  return phrenOk(hits[0]);
}

function removeWithUndo(host: PaletteHost, project: string, finding: ChosenFinding): void {
  const dir = ensureProject(host.phrenPath, project);
  if (!dir.ok) { host.setMessage(`  ${resultMsg(dir)}`); return; }
  const removed = removeOneFinding(dir.data, { fid: finding.stableId, text: finding.text });
  if (removed.ok) host.pushUndo({ label: `remove finding ${finding.id}`, undo: () => undoFindingChange(dir.data, removed.data.undo) });
  host.setMessage(`  ${removed.ok ? removed.data.message : resultMsg(removed)}`);
}

export async function executePalette(host: PaletteHost, input: string): Promise<void> {
  const trimmed = input.trim();
  if (!trimmed) return;
  const parts = splitCommandLine(trimmed);
  const command = (parts[0] || "").toLowerCase();

  if (command === "help") {
    host.showHelp = true;
    host.setMessage("  Showing help — ↑↓ to scroll, any other key to dismiss");
    return;
  }

  if (command === "projects") { host.setView("Projects"); host.setMessage(`  ${TAB_ICONS.Projects} Projects`); return; }
  if (command === "learnings" || command === "findings" || command === "fragments") { host.setView("Findings"); host.setMessage(`  ${TAB_ICONS.Findings} Fragments`); return; }
  if (command === "memory") { host.setView("Review Queue"); host.setMessage(`  ${TAB_ICONS["Review Queue"]} Review Queue`); return; }
  if (command === "machines") { host.setView("Machines/Profiles"); host.setMessage("  Machines/Profiles"); return; }
  if (command === "health") {
    host.healthCache = undefined;
    host.setView("Health");
    host.setMessage(`  ${TAB_ICONS.Health} Health`);
    return;
  }
  if (command === "graph" || command === "map") { host.setView("Graph"); host.setMessage(`  ${TAB_ICONS.Graph} Graph`); return; }

  if (command === "open") {
    const project = parts[1];
    if (!project) { host.setMessage("  Usage: :open <project>"); return; }
    const cards = listProjectCards(host.phrenPath, host.profile);
    if (!cards.some((c) => c.name === project)) { host.setMessage(`  Unknown project: ${project}`); return; }
    host.state.project = project;
    saveShellState(host.phrenPath, host.state);
    host.setMessage(`  ${style.green("●")} ${style.boldCyan(project)} — project context set`);
    return;
  }

  if (command === "search") {
    const query = trimmed.slice("search".length).trim();
    if (!query) { host.setMessage("  Usage: :search <query>"); return; }
    host.setMessage("  Searching…");
    try {
      const result = await runSearch({
        query,
        limit: 6,
        project: host.state.project,
      }, host.phrenPath, host.profile);
      host.setMessage(result.lines.slice(0, 14).join("\n") || "  No results.");
    } catch (err: unknown) {
      host.setMessage(`  Search failed: ${errorMessage(err)}`);
    }
    return;
  }

  if (command === "intro") {
    const modeRaw = (parts[1] || "").toLowerCase();
    const mode = modeRaw === "always" || modeRaw === "off" ? modeRaw : modeRaw === "once" ? "once-per-version" : modeRaw;
    if (!["always", "once-per-version", "off"].includes(mode)) {
      host.setMessage("  Usage: :intro always|once-per-version|off");
      return;
    }
    host.state.introMode = mode as ShellState["introMode"];
    saveShellState(host.phrenPath, host.state);
    host.setMessage(`  Intro mode: ${style.boldCyan(mode)}`);
    return;
  }

  if (command === "learn" || command === "find") {
    const project = host.ensureProjectSelected();
    if (!project) return;
    const action = (parts[1] || "").toLowerCase();
    if (action === "add") {
      const text = trimmed.split(/\s+/).slice(2).join(" ").trim();
      if (!text) { host.setMessage("  Usage: :find add <text>"); return; }
      host.setMessage(`  ${resultMsg(addFinding(host.phrenPath, project, text))}`);
      return;
    }
    if (action === "remove") {
      const match = parts.slice(2).join(" ").trim();
      if (!match) { host.setMessage("  Usage: :find remove <id|match>"); return; }
      const found = chooseFinding(host.phrenPath, project, match);
      if (!found.ok) { host.setMessage(`  ${resultMsg(found)}`); return; }
      const shown = found.data.text.length > 80 ? `${found.data.text.slice(0, 78)}…` : found.data.text;
      host.confirmThen(`Remove finding ${found.data.id} "${shown}"?`, () => removeWithUndo(host, project, found.data));
      return;
    }
    host.setMessage("  Usage: :find add <text> | :find remove <id|match>");
    return;
  }

  if (command === "machine" && parts[1]?.toLowerCase() === "map") {
    if (parts.length < 4) { host.setMessage("  Usage: :machine map <hostname> <profile>"); return; }
    host.setMessage(`  ${resultMsg(setMachineProfile(host.phrenPath, parts[2], parts[3]))}`);
    return;
  }

  if (command === "profile") {
    const action = (parts[1] || "").toLowerCase();
    const profileName = parts[2];
    const project = parts[3];
    if (!profileName || !project) { host.setMessage("  Usage: :profile add-project|remove-project <profile> <project>"); return; }
    if (action === "add-project") {
      host.setMessage(`  ${resultMsg(addProjectToProfile(host.phrenPath, profileName, project))}`);
      return;
    }
    if (action === "remove-project") {
      host.setMessage(`  ${resultMsg(removeProjectFromProfile(host.phrenPath, profileName, project))}`);
      return;
    }
    host.setMessage("  Usage: :profile add-project|remove-project <profile> <project>");
    return;
  }

  if ((command === "run" && parts[1]?.toLowerCase() === "fix") || command === "doctor") {
    const t0 = Date.now();
    const doctor = await host.deps.runDoctor(host.phrenPath, true);
    host.healthCache = undefined;
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    host.setMessage(`  doctor --fix: ${doctor.ok ? style.green("ok") : style.red("issues remain")} (${elapsed}s)`);
    return;
  }

  if (command === "relink") {
    const t0 = Date.now();
    const r = await host.deps.runRelink(host.phrenPath);
    host.setMessage(`  ${r} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return;
  }

  if (command === "rerun" && parts[1]?.toLowerCase() === "hooks") {
    const t0 = Date.now();
    const r = await host.deps.runHooks(host.phrenPath);
    host.healthCache = undefined;
    host.setMessage(`  ${r} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return;
  }

  if (command === "update") {
    const t0 = Date.now();
    const r = await host.deps.runUpdate();
    host.setMessage(`  ${r} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return;
  }

  if (command === "govern") {
    const project = host.ensureProjectSelected();
    if (!project) return;
    try {
      const t0 = Date.now();
      const summary = await handleGovernMemories(project, true);
      host.setMessage(
        `  Governed memories: stale=${summary.staleCount}, conflicts=${summary.conflictCount}, review=${summary.reviewCount}` +
        ` (${((Date.now() - t0) / 1000).toFixed(1)}s)`
      );
    } catch (err: unknown) {
      host.setMessage(`  Governance failed: ${errorMessage(err)}`);
    }
    return;
  }

  if (command === "consolidate") {
    const project = host.ensureProjectSelected();
    if (!project) return;
    try {
      const t0 = Date.now();
      const backupPath = path.join(host.phrenPath, project, "FINDINGS.md.bak");
      const backupBefore = fs.existsSync(backupPath) ? fs.statSync(backupPath).mtimeMs : undefined;
      const result = consolidateProjectFindings(host.phrenPath, project);
      const backupAfter = fs.existsSync(backupPath) ? fs.statSync(backupPath).mtimeMs : undefined;
      const backupNote = result.ok && backupAfter !== undefined && backupAfter !== backupBefore
        ? `; Updated backup: ${path.relative(host.phrenPath, backupPath).replace(/\\/g, "/")}`
        : "";
      host.setMessage(`  ${resultMsg(result)}${backupNote} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } catch (err: unknown) {
      host.setMessage(`  Consolidation failed: ${errorMessage(err)}`);
    }
    return;
  }

  if (command === "conflicts") {
    try {
      const lines: string[] = [];
      try {
        const conflicted = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
          env: nonInteractiveGitEnv(),
          cwd: host.phrenPath, encoding: "utf8", timeout: 10_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        if (conflicted) {
          lines.push(style.boldRed("  Unresolved conflicts:"));
          for (const f of conflicted.split("\n").filter(Boolean)) {
            lines.push(`    ${style.red("!")} ${f}`);
          }
        }
      } catch (err: unknown) {
        logger.debug("shell-input", `shell status gitStatus: ${errorMessage(err)}`);
      }

      const auditPathNew = runtimeFile(host.phrenPath, "audit.log");
      const auditPathLegacy = path.join(host.phrenPath, ".config", "audit.log");
      const auditPath = fs.existsSync(auditPathNew) ? auditPathNew : auditPathLegacy;
      if (fs.existsSync(auditPath)) {
        const auditLines = fs.readFileSync(auditPath, "utf8").split("\n")
          .filter((l) => l.includes("auto_merge"))
          .slice(-10);
        if (auditLines.length) {
          lines.push(`  ${style.bold("Recent auto-merges:")}`);
          for (const l of auditLines) lines.push(`    ${style.dim(l)}`);
        }
      }

      const project = host.state.project;
      if (project) {
        const queueResult = readReviewQueue(host.phrenPath, project);
        if (queueResult.ok) {
        const conflictItems = queueResult.data.filter((q) => q.section === "Conflicts");
          if (conflictItems.length) {
            lines.push(`  ${style.yellow(`${conflictItems.length} conflict(s) in Review Queue`)}  (inspect in :review queue)`);
          }
        }
      }

      host.setMessage(lines.length ? lines.join("\n") : "  No conflicts found.");
    } catch (err: unknown) {
      host.setMessage(`  Conflict check failed: ${errorMessage(err)}`);
    }
    return;
  }

  if (command === "undo") {
    host.setMessage(`  ${host.popUndo()}`);
    return;
  }

  if (command === "diff") {
    const project = host.ensureProjectSelected();
    if (!project) return;
    try {
      const projectDir = path.join(host.phrenPath, project);
      const diff = execFileSync("git", ["diff", "--no-color", "--", projectDir], {
        env: nonInteractiveGitEnv(),
        cwd: host.phrenPath, encoding: "utf8", timeout: 10_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (!diff) {
        const staged = execFileSync("git", ["diff", "--cached", "--no-color", "--", projectDir], {
          env: nonInteractiveGitEnv(),
          cwd: host.phrenPath, encoding: "utf8", timeout: 10_000,
          stdio: ["ignore", "pipe", "ignore"],
        }).trim();
        host.setMessage(staged || "  No uncommitted changes.");
      } else {
        const lines = diff.split("\n").slice(0, 30);
        if (diff.split("\n").length > 30) lines.push(style.dim(`... (${diff.split("\n").length - 30} more lines)`));
        host.setMessage(lines.join("\n"));
      }
    } catch {
      host.setMessage("  Not a git repository or git not available.");
    }
    return;
  }

  if (command === "reset") {
    host.setMessage(`  ${resultMsg(resetShellState(host.phrenPath))}`);
    const newState = loadShellState(host.phrenPath);
    Object.assign(host.state, newState);
    const cards = listProjectCards(host.phrenPath, host.profile);
    host.state.project = cards[0]?.name;
    return;
  }

  const suggestion = suggestCommand(command);
  if (suggestion) {
    host.setMessage(`  Unknown: ${trimmed} — did you mean :${suggestion}?`);
  } else {
    host.setMessage(`  Unknown: ${trimmed} — press ${style.boldCyan("?")} for help`);
  }
}

function suggestCommand(input: string): string | undefined {
  const known = [
    "help", "projects", "findings", "review queue", "machines", "health", "graph",
    "open", "search",
    "find add", "find remove", "machine map", "profile add-project", "profile remove-project",
    "run fix", "relink", "rerun hooks", "update", "govern", "consolidate",
    "undo", "diff", "conflicts", "reset",
  ];
  let best: string | undefined;
  let bestDist = Infinity;
  for (const cmd of known) {
    const d = editDistance(input.toLowerCase(), cmd);
    if (d < bestDist && d <= 2) { bestDist = d; best = cmd; }
  }
  return best;
}

export function completeInput(line: string, phrenPath: string, profile: string, state: ShellState): string[] {
  const commands = [
    ":projects", ":findings", ":review queue", ":machines", ":health", ":graph",
    ":open", ":search", ":find add", ":find remove", ":machine map",
    ":profile add-project", ":profile remove-project",
    ":run fix", ":relink", ":rerun hooks", ":update", ":govern", ":consolidate",
    ":undo", ":diff", ":conflicts", ":reset", ":help",
  ];

  const trimmed = line.trimStart();
  if (!trimmed.startsWith(":")) return [];
  const after = trimmed.slice(1);
  const parts = splitCommandLine(after);
  const endsWithSpace = /\s$/.test(trimmed);

  if (parts.length === 0) return commands;
  if (parts.length === 1 && !endsWithSpace) {
    const prefix = `:${parts[0].toLowerCase()}`;
    return commands.filter((c) => c.startsWith(prefix));
  }

  const cmd = parts[0].toLowerCase();
  if (cmd === "open") {
    return listProjectCards(phrenPath, profile).map((c) => `:open ${c.name}`);
  }

  if (cmd === "find" && (parts[1] || "").toLowerCase() === "remove") {
    const project = state.project;
    if (!project) return [];
    const r = readFindings(phrenPath, project);
    if (!r.ok) return [];
    return r.data.map((item) => `:find remove ${item.id}`);
  }

  return commands;
}

// ── List items for each view ──────────────────────────────────────────────────

export function getListItems(
  phrenPath: string, profile: string, state: ShellState, healthLineCount: number,
): { id?: string; stableId?: string; name?: string; text?: string; line?: string; path?: string; scopeType?: string; storePath?: string }[] {
  switch (state.view) {
    case "Projects": {
      const cards = listProjectCards(phrenPath, profile);
      return state.filter
        ? cards.filter((c) => `${c.name} ${c.summary} ${c.docs.join(" ")}`.toLowerCase().includes(state.filter!.toLowerCase()))
        : cards;
    }
    case "Findings": {
      if (!state.project) return [];
      const result = readFindings(phrenPath, state.project);
      if (!result.ok) return [];
      return state.filter
        ? result.data.filter((i) => `${i.id} ${i.date} ${i.text}`.toLowerCase().includes(state.filter!.toLowerCase()))
        : result.data;
    }
    case "Review Queue": {
      if (!state.project) return [];
      const result = readReviewQueue(phrenPath, state.project);
      if (!result.ok) return [];
      return state.filter ? queueByFilter(result.data, state.filter) : result.data;
    }
    case "Skills": {
      if (!state.project) return [];
      return visibleSkills(phrenPath, state.project, state.filter).map((s) => ({
        name: s.name,
        text: `${s.enabled ? "enabled" : "disabled"} · ${s.path}`,
        path: s.path,
        scopeType: s.scopeType,
        storePath: s.storePath,
      }));
    }
    case "Hooks": {
      return getHookEntries(phrenPath).map((e) => ({ name: e.event, text: e.enabled ? "active" : "inactive" }));
    }
    case "Health":
      return Array.from({ length: Math.max(1, healthLineCount) }, (_, i) => ({ id: String(i) }));
    case "Graph":
      // The graph manages its own selection; the list cursor has nothing to walk.
      return [];
    default:
      return [];
  }
}

// ── Activation (Enter key) ────────────────────────────────────────────────────

async function activateSelected(host: NavigationHost): Promise<void> {
  const cursor = host.currentCursor();
  const items = host.getListItems();
  const item = items[cursor];
  if (!item) return;

  switch (host.state.view) {
    case "Projects":
      if (item.name) { host.state.project = item.name; saveShellState(host.phrenPath, host.state); host.setView("Findings"); host.setMessage(`  ${style.green("●")} ${style.boldCyan(item.name)}`); }
      break;
    case "Findings":
      if (item.text) { host.setMessage(`  ${style.dim(item.id ?? "")}  ${item.text}`); }
      break;
    case "Review Queue":
      if (item.text) { host.setMessage(`  ${style.dim(item.id ?? "")}  ${item.text}  ${style.dim("[ read-only ]")}`); }
      break;
    case "Skills":
      if (item.name) { host.setMessage(`  ${style.bold(item.name)}  ${style.dim(item.text ?? "")}`); }
      break;
    case "Hooks":
      if (item.name) { host.setMessage(`  ${item.text === "active" ? style.boldGreen("active") : style.dim("inactive")}  ${style.bold(item.name)}`); }
      break;
  }
}

// ── View-specific action keys ─────────────────────────────────────────────────

async function doViewAction(host: NavigationHost, key: string): Promise<void> {
  const cursor = host.currentCursor();
  const items = host.getListItems();
  const item = items[cursor];

  // `e` hands the file to the user's own editor, whatever that is.
  if (key === "e") {
    const target = editTargetFor(host, item);
    if (!target) { host.setMessage(`  ${style.dim("nothing to edit here")}`); return; }
    const handed = await host.suspend(() => {
      const result = openInEditor(target.path);
      host.setMessage(result.ok
        ? `  ${style.green("✓")} ${target.label}`
        : `  Editor "${result.command}" failed — ${result.error ?? "could not start"}. Set $EDITOR.`);
    });
    if (!handed) host.setMessage(`  ${style.dim("edit it at")} ${target.path}`);
    return;
  }
  const project = host.state.project;

  switch (host.state.view) {
    case "Findings":
      if (key === "a") { host.startInput("learn-add", ""); }
      else if ((key === "d" || key === "\x7f") && item?.text) {
        if (!project) { host.setMessage("Select a project first."); return; }
        host.confirmThen(`Delete finding ${style.dim(item.id ?? "")}?`, () => {
          removeWithUndo(host, project, { id: item.id ?? "", text: item.text!, stableId: item.stableId });
          host.setCursor(Math.max(0, cursor - 1));
        });
      }
      break;
    case "Review Queue":
      host.setMessage("  Review queue is read-only.");
      break;
    case "Skills":
      if ((key === "d" || key === "\x7f") && item?.name) {
        if (!project) { host.setMessage("Select a project first."); return; }
        const skillPath = item.path;
        if (!skillPath) { host.setMessage("  Could not resolve that skill's path."); return; }
        host.confirmThen(`Remove skill "${item.name}"?`, () => {
          try {
            removeSkillPath(skillPath);
            host.setMessage(`  Removed ${item.name}`);
            host.setCursor(Math.max(0, cursor - 1));
          } catch (err: unknown) {
            host.setMessage(`  Failed: ${errorMessage(err)}`);
          }
        });
      } else if (key === "t" && item?.name) {
        if (!project) { host.setMessage("Select a project first."); return; }
        const isEnabled = !item.text?.startsWith("disabled");
        // A global skill's enabled flag is recorded under the "global" scope;
        // passing the project wrote a key that nothing ever reads back.
        const scope = item.scopeType === "global" ? "global" : project;
        setSkillEnabledAndSync(item.storePath ?? host.phrenPath, scope, item.name, !isEnabled);
        host.setMessage(`  ${!isEnabled ? "Enabled" : "Disabled"} ${item.name}`);
      } else if (key === "a") {
        if (!project) { host.setMessage("Select a project first."); return; }
        host.startInput("skill-add", "");
      }
      break;
    case "Hooks":
      if (key === "a" || key === "d") {
        const enable = key === "a";
        writeInstallPreferences(host.phrenPath, { hooksEnabled: enable });
        host.setMessage(`  Hooks ${enable ? style.boldGreen("enabled") : style.dim("disabled")} — takes effect next session`);
      }
      break;
  }
}

// ── Cursor position display ───────────────────────────────────────────────────

function showCursorPosition(host: NavigationHost): void {
  const items = host.getListItems();
  const count = items.length; if (count === 0) return;
  const cursor = host.currentCursor();
  const item = items[cursor];
  const label = item?.name ?? item?.line ?? item?.text ?? "";
  const short = label.length > 50 ? label.slice(0, 48) + "…" : label;
  host.setMessage(`  ${style.dim(`${cursor + 1} / ${count}`)}${short ? `  ${style.dimItalic(short)}` : ""}`);
}

// ── View shortcut keys (shared between handleInput text mode and handleNavigateKey) ─

/**
 * Handle p/b/l/m/s/k/h shortcut keys that switch the active view.
 * Returns true if the key was handled.
 */
export function applyViewShortcut(host: NavigationHost, key: string): boolean {
  if (key === "p") { host.setView("Projects"); host.setMessage(`  ${TAB_ICONS.Projects} Projects`); return true; }
  if (key === "l") { if (!host.state.project) { host.setMessage(style.dim("  Select a project first (↵)")); return true; } host.setView("Findings"); host.setMessage(`  ${TAB_ICONS.Findings} Findings`); return true; }
  if (key === "m") { if (!host.state.project) { host.setMessage(style.dim("  Select a project first (↵)")); return true; } host.setView("Review Queue"); host.setMessage(`  ${TAB_ICONS["Review Queue"]} Review Queue`); return true; }
  if (key === "s") { if (!host.state.project) { host.setMessage(style.dim("  Select a project first (↵)")); return true; } host.setView("Skills"); host.setMessage(`  ${TAB_ICONS.Skills} Skills`); return true; }
  if (key === "k") { host.setView("Hooks"); host.setMessage(`  ${TAB_ICONS.Hooks} Hooks`); return true; }
  if (key === "h") { host.prevHealthView = host.state.view === "Health" ? host.prevHealthView : host.state.view; host.healthCache = undefined; host.setView("Health"); host.setMessage(`  ${TAB_ICONS.Health} Health  ${style.dim("(esc to return)")}`); return true; }
  // No message: the bottom bar already says this, and in the Graph view a
  // spare row is worth more than a reminder.
  if (key === "g") { host.setView("Graph"); host.setMessage(""); return true; }
  return false;
}

// ── Navigate-mode key handler ─────────────────────────────────────────────────

export async function handleNavigateKey(host: NavigationHost, rawKey: string): Promise<boolean> {
  // Terminals in application-cursor mode send SS3 (ESC O A) instead of CSI
  // (ESC [ A) for the arrow keys; normalise so both spellings navigate.
  const key = /^\x1bO[A-D]$/.test(rawKey) ? `\x1b[${rawKey[2]}` : rawKey;
  // The graph view owns arrows, Enter, /, Esc-layering and its own letters;
  // anything it declines (q, :, ?, view shortcuts, a final Esc) falls through.
  if (host.state.view === "Graph") {
    const handled = host.graph().handleKey(key, host);
    if (handled !== undefined) return handled;
  }
  if (key === "\x1b[A") { host.moveCursor(-1); showCursorPosition(host); return true; }
  if (key === "\x1b[B") { host.moveCursor(1); showCursorPosition(host); return true; }
  if (key === "\x1b[D") { if (host.state.view === "Projects") { host.setMessage(`  ${style.dim("Projects is the dashboard landing screen")}`); } else { prevTab(host); } return true; }
  if (key === "\x1b[C") { if (host.state.view === "Projects") { host.setMessage(`  ${style.dim("Press ↵ to enter the selected project's findings")}`); } else { nextTab(host); } return true; }
  if (key === "\x1b[5~") { host.moveCursor(-10); showCursorPosition(host); return true; }
  if (key === "\x1b[6~") { host.moveCursor(10); showCursorPosition(host); return true; }
  if (key === "\x1b[H" || key === "\x1b[1~") { host.setCursor(0); showCursorPosition(host); return true; }
  if (key === "\x1b[F" || key === "\x1b[4~") { host.setCursor(host.getListItems().length - 1); showCursorPosition(host); return true; }
  if (key === "\t") { nextTab(host); return true; }
  if (key === "\x1b[Z") { prevTab(host); return true; }
  if (key === "q" || key === "Q") return false;
  if (key === "\r" || key === "\n") { await activateSelected(host); return true; }
  if (key === "?") { host.showHelp = !host.showHelp; host.setMessage(host.showHelp ? "  Showing help — ↑↓ to scroll, any other key to dismiss" : `  ${style.boldCyan("←→")} ${style.dim("tabs")}  ${style.boldCyan("↑↓")} ${style.dim("move")}  ${style.boldCyan("↵")} ${style.dim("activate")}  ${style.boldCyan("?")} ${style.dim("help")}`); return true; }
  if (key === "/") { host.startInput("filter", host.filter || ""); return true; }
  if (key === ":") { host.startInput("command", ""); return true; }
  if (key === "\x1b") {
    if (host.filter) { host.setFilter(""); }
    else if (host.state.view === "Health") { const returnTo = host.prevHealthView ?? "Projects"; host.setView(returnTo); host.prevHealthView = undefined; host.setMessage(`  ${TAB_ICONS[returnTo] ?? TAB_ICONS.Projects} ${returnTo}`); }
    else if (host.state.view !== "Projects") { host.setView("Projects"); host.setMessage(`  ${TAB_ICONS.Projects} ${style.dim("dashboard")}`); }
    else { host.setMessage(`  ${style.dim("press")} ${style.boldCyan("q")} ${style.dim("to quit")}`); }
    return true;
  }
  if (applyViewShortcut(host, key)) return true;
  if (key === "i" && host.state.view === "Projects") {
    const next = host.state.introMode === "always" ? "once-per-version" : host.state.introMode === "off" ? "always" : "off";
    host.state.introMode = next;
    saveShellState(host.phrenPath, host.state);
    host.setMessage(`  Intro mode: ${style.boldCyan(next)}`);
    return true;
  }
  if (key === "E") {
    const items = host.getListItems();
    const item = items[host.currentCursor()];
    const target = editTargetFor(host, item);
    if (!target) { host.setMessage(`  ${style.dim("nothing to edit here")}`); return true; }
    const scope = target.kind === "skill" ? (item?.scopeType === "global" ? "global" : host.state.project) : undefined;
    if (host.openEditor(target.path, target.label, target.kind, scope, item?.storePath)) {
      host.setMessage(`  ${style.dim("i insert · :w write · :q quit")}`);
    }
    return true;
  }
  if (["a", "d", "e", "t", "\x7f"].includes(key)) { await doViewAction(host, key); return true; }
  return true;
}

// ── Tab switching ─────────────────────────────────────────────────────────────

function nextTab(host: NavigationHost): void {
  if (host.state.view === "Projects" || host.state.view === "Health" || host.state.view === "Graph") return;
  const views = enabledSubViews(host.phrenPath, host.profile);
  const idx = views.indexOf(host.state.view as typeof SUB_VIEWS[number]);
  const next = views[(idx + 1) % views.length];
  if (next) { host.setView(next); host.setMessage(`  ${TAB_ICONS[next]} ${next}`); }
}

function prevTab(host: NavigationHost): void {
  if (host.state.view === "Projects" || host.state.view === "Health" || host.state.view === "Graph") return;
  const views = enabledSubViews(host.phrenPath, host.profile);
  const idx = views.indexOf(host.state.view as typeof SUB_VIEWS[number]);
  const prev = views[(idx - 1 + views.length) % views.length];
  if (prev) { host.setView(prev); host.setMessage(`  ${TAB_ICONS[prev]} ${prev}`); }
}
