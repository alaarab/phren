import { execFileSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

const gitOptions = { timeout: 30_000, stdio: "pipe" } as const;

export interface Checkpoint {
  ref: string;
  label: string;
  createdAt: string;
  /** Snapshot mechanism. Absent on legacy entries, which are stash refs. */
  kind?: "stash" | "commit";
}

export interface CheckpointStore {
  checkpoints: Checkpoint[];
}

function isGitRepo(cwd: string): boolean {
  try {
    return execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
      ...gitOptions,
      cwd,
      encoding: "utf-8",
    }).trim() === "true";
  } catch {
    return false;
  }
}

function repoRoot(cwd: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { ...gitOptions, cwd, encoding: "utf-8" }).trim() || cwd;
  } catch {
    return cwd;
  }
}

function repoKey(cwd: string): string {
  let root = repoRoot(cwd);
  try { root = fs.realpathSync(root); } catch { /* keep the path as given */ }
  return createHash("sha256").update(root).digest("hex").slice(0, 16);
}

function storeFile(cwd: string): string {
  const dir = path.join(os.homedir(), ".phren-agent", "checkpoints");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${repoKey(cwd)}.json`);
  const legacy = path.join(os.homedir(), ".phren-agent", "checkpoints.json");
  if (!fs.existsSync(file) && fs.existsSync(legacy) && isGitRepo(cwd)) {
    // The old store can span repositories. Copy only verifiable local objects
    // and leave the original available to other checkouts.
    try {
      const old: CheckpointStore = JSON.parse(fs.readFileSync(legacy, "utf8"));
      const checkpoints = old.checkpoints.filter(({ ref }) => {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(ref)) return false;
        try {
          execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], { ...gitOptions, cwd });
          return true;
        } catch { return false; }
      });
      if (checkpoints.length) fs.writeFileSync(file, JSON.stringify({ checkpoints }, null, 2) + "\n", { flag: "wx" });
    } catch { /* leave the legacy store intact */ }
  }
  return file;
}

function loadStore(cwd: string): CheckpointStore {
  const file = storeFile(cwd);
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch { /* ignore corrupt */ }
  }
  return { checkpoints: [] };
}

function saveStore(cwd: string, store: CheckpointStore): void {
  fs.writeFileSync(storeFile(cwd), JSON.stringify(store, null, 2) + "\n");
}

/**
 * Create a checkpoint of the working tree, untracked files included.
 *
 * `git stash create` ignores untracked files, so a file created by write_file
 * could not be captured or removed by /rewind. Instead, stage the tree into a
 * throwaway index (GIT_INDEX_FILE) seeded from HEAD, write it to a tree object,
 * wrap it in a commit, and pin it with an update-ref so `git gc` keeps it. The
 * store keeps the commit SHA; `kind: "commit"` marks the new scheme, while
 * entries written before this change have no `kind` and are restored as stash
 * refs. Returns the commit ref, or null when the snapshot could not be made.
 */
export function createCheckpoint(cwd: string, label?: string): string | null {
  if (!isGitRepo(cwd)) return null;

  const root = repoRoot(cwd);
  const indexFile = path.join(os.tmpdir(), `phren-agent-index-${randomUUID()}`);
  const env = {
    ...process.env,
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME ?? "phren-agent",
    GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL ?? "agent@phren.local",
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME ?? "phren-agent",
    GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL ?? "agent@phren.local",
  };

  try {
    const options = { ...gitOptions, cwd: root, env, encoding: "utf8" } as const;
    execFileSync("git", ["read-tree", "HEAD"], options);
    execFileSync("git", ["add", "-A"], options);
    const tree = execFileSync("git", ["write-tree"], options).trim();
    if (!tree) return null;

    const commit = execFileSync(
      "git",
      ["commit-tree", tree, "-p", "HEAD", "-m", label || "phren-checkpoint"],
      options,
    ).trim();
    if (!commit) return null;

    const refName = `refs/phren-agent/checkpoints/${repoKey(root)}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    execFileSync("git", ["update-ref", refName, commit], { ...gitOptions, cwd: root });

    const store = loadStore(root);
    store.checkpoints.push({
      ref: commit,
      label: label || `checkpoint-${store.checkpoints.length + 1}`,
      createdAt: new Date().toISOString(),
      kind: "commit",
    });
    saveStore(root, store);
    return commit;
  } catch {
    return null;
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

/** Stored checkpoints, newest first. */
export function listCheckpoints(): Checkpoint[] {
  if (!isGitRepo(process.cwd())) return [];
  return loadStore(process.cwd()).checkpoints.slice().reverse();
}

/** A file omitted by git add (for example an ignored draft) has no backup. */
function checkRestorePaths(root: string, safety: string, target?: string): void {
  const added = execFileSync("git", [
    "diff", "--no-renames", "--name-only", "--diff-filter=A", "-z",
    ...(target ? [safety, target] : ["--cached", safety]), "--",
  ], { ...gitOptions, cwd: root });
  const paths = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(added);
  for (const name of paths.split("\0")) {
    if (!name) continue;
    const parts = name.split("/");
    let p = root;
    for (const [i, part] of parts.entries()) {
      p = path.join(p, part);
      const entry = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!entry) break;
      if (i === parts.length - 1 || !entry.isDirectory()) {
        throw new Error(`Cannot overwrite ${p}. It is missing from the safety checkpoint.`);
      }
    }
  }
}

/**
 * Restore the working tree to a stored checkpoint. Takes a safety checkpoint
 * of the current state first. Use a private index for both kinds of restore
 * so staged content stays intact, even when it differs from both snapshots.
 */
export function restoreCheckpoint(cwd: string, ref: string): { ok: boolean; message: string } {
  if (!isGitRepo(cwd)) return { ok: false, message: "Not a git repository." };
  const root = repoRoot(cwd);
  const checkpoint = loadStore(root).checkpoints.find((c) => c.ref === ref || c.label === ref);
  if (!checkpoint) return { ok: false, message: `No checkpoint "${ref}".` };
  const indexFile = path.join(os.tmpdir(), `phren-agent-index-${randomUUID()}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  const git = (args: string[]) => execFileSync("git", args, { ...gitOptions, cwd: root, env });
  try {
    const safety = createCheckpoint(root, "pre-restore");
    if (!safety) return { ok: false, message: `Could not save a safety checkpoint. Files unchanged in ${root}.` };
    checkRestorePaths(root, safety, checkpoint.ref);
    if (checkpoint.kind === "commit") {
      // Only paths captured by the safety snapshot can be removed by restore.
      git(["read-tree", safety]);
      git(["restore", "--worktree", "--source", checkpoint.ref, "--", "."]);
    } else {
      checkRestorePaths(root, safety);
      const index = execFileSync("git", ["rev-parse", "--git-path", "index"], { ...gitOptions, cwd: root, encoding: "utf8" }).trim();
      fs.copyFileSync(path.resolve(root, index), indexFile);
      git(["checkout", "--", "."]);
      git(["stash", "apply", checkpoint.ref]);
    }
    return { ok: true, message: `Restored ${checkpoint.label} (${checkpoint.createdAt.slice(0, 19).replace("T", " ")}).` };
  } catch (err) {
    return { ok: false, message: `Restore failed in ${root}. ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    fs.rmSync(indexFile, { force: true });
  }
}

