import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { nonInteractiveGitEnv } from "../utils-helpers.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { homeDir } from "../home-paths.js";
import { copyFile, lstat, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { phrenStoreRoot } from "./transcripts.js";
import { locateProject } from "./locate.js";
import { BridgeError, type Json } from "./protocol.js";
import { LookupCache } from "./lookup-cache.js";
import { countGit } from "./metrics.js";
import { execProbe } from "./probe-processes.js";

const exec = promisify(execFile);
const GIT_READS = new Set(["cat-file", "check-ignore", "check-ref-format", "diff", "diff-tree", "for-each-ref",
  "log", "ls-files", "ls-tree", "rev-list", "rev-parse", "show", "show-ref", "status"]);
interface GitReadBudget { deadline: number; controller: AbortController; pending: Set<Promise<unknown>> }
const gitReadBudget = new AsyncLocalStorage<GitReadBudget>();
const GIT_READ_MS = 10_000;
const gitTimeout = () => new BridgeError(504, "Git did not finish within the request time limit. Retry when the repository is idle.", { code: "git-timeout" });

function remainingGitTime(budget: GitReadBudget): number {
  const remaining = budget.deadline - performance.now();
  if (budget.controller.signal.aborted || remaining <= 0) throw gitTimeout();
  return Math.max(1, Math.ceil(remaining));
}

/** Nested reads share one deadline. Abort and reap outstanding Git processes on
 * expiry or failure; never leave a timed-out request running its command chain. */
export async function withGitReadDeadline<T>(read: () => Promise<T>): Promise<T> {
  const inherited = gitReadBudget.getStore();
  if (inherited) { remainingGitTime(inherited); return read(); }
  const budget: GitReadBudget = { deadline: performance.now() + GIT_READ_MS, controller: new AbortController(), pending: new Set() };
  const timer = setTimeout(() => budget.controller.abort(), GIT_READ_MS);
  try {
    return await gitReadBudget.run(budget, async () => {
      const result = await read();
      remainingGitTime(budget);
      return result;
    });
  } finally {
    clearTimeout(timer);
    budget.controller.abort();
    await Promise.allSettled([...budget.pending]);
  }
}

/** Run provider work outside a completed route's local Git budget. Each local
 * Git call retains its own timeout, while forge requests use provider limits. */
export function withoutGitReadDeadline<T>(read: () => Promise<T>): Promise<T> {
  return gitReadBudget.exit(read);
}

/** A background lookup owns its deadline even after the requesting route ends. */
export function withIndependentGitReadDeadline<T>(read: () => Promise<T>): Promise<T> {
  return gitReadBudget.exit(() => withGitReadDeadline(read));
}

/** Bind Git to the selected checkout, even when Hook inherited another Git
 * process's repository/index environment. Keep user config (including excludes). */
export function checkoutGitEnv(): NodeJS.ProcessEnv {
  const env = nonInteractiveGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" });
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"]) delete env[key];
  return env;
}

/** Bind the staged paths, modes and full blob IDs to their branch and base
 * without writing tree objects into a possibly read-only repository. */
export async function stagedFingerprint(root: string): Promise<string> {
  const [head, branch, changes] = await Promise.all([
    gitHead(root), git(root, "branch", "--show-current"),
    git(root, "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--ignore-submodules=none", "-z"),
  ]);
  return createHash("sha256").update(JSON.stringify([head, branch, changes])).digest("hex");
}

// Git replaces its index by rename. Read one copy for the listing, counts,
// patches and fingerprint so later staging cannot change what the id covers.
const reviewIndex = new AsyncLocalStorage<string>();
export async function withReviewIndex<T>(root: string, read: () => Promise<T>): Promise<{ data: T; indexTree?: string }> {
  const source = (await git(root, "rev-parse", "--git-path", "index")).replace(/\r?\n$/, "");
  const dir = await mkdtemp(path.join(tmpdir(), "phren-review-"));
  const index = path.join(dir, "index");
  try {
    await copyFile(path.resolve(root, source), index).catch(error => {
      if (error.code !== "ENOENT") throw error; // An unborn branch may have no index.
    });
    return await reviewIndex.run(index, async () => {
      const indexTree = await stagedFingerprint(root).catch(() => undefined);
      const data = await read();
      return { data, indexTree };
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Git calls of one answer that run at the same time. */
const SIDE_BY_SIDE = 6;
/** `read` for every item, a few at a time, the answers in the order of the items. */
export async function readEach<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const answers = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(SIDE_BY_SIDE, items.length) }, async () => {
    while (next < items.length) { const at = next++; answers[at] = await read(items[at]); }
  }));
  return answers;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const budget = gitReadBudget.getStore();
  const timeout = budget ? remainingGitTime(budget) : 10_000;
  countGit("projects");
  let pending: Promise<{ stdout: string; stderr: string }> | undefined;
  try {
    const [command, verb] = args;
    const reading = GIT_READS.has(command) || (command === "branch" && verb === "--show-current")
      || (command === "config" && args.includes("--get")) || (command === "remote" && (args.length === 1 || (args.length === 2 && verb === "-v")))
      || (command === "hash-object" && !args.includes("-w"))
      || (command === "symbolic-ref" && !args.includes("--delete") && args.filter(arg => !arg.startsWith("-")).length === 2)
      || (command === "worktree" && verb === "list") || (command === "submodule" && verb === "status")
      || (command === "stash" && verb === "list");
    const env = checkoutGitEnv();
    const index = reviewIndex.getStore();
    if (index) env.GIT_INDEX_FILE = index;
    pending = (reading ? execProbe : exec)("git", ["-C", cwd, "--no-pager", ...args], {
      timeout, maxBuffer: 4_194_304, env,
      ...(budget ? { signal: budget.controller.signal, killSignal: "SIGKILL" as const } : {}),
    });
    budget?.pending.add(pending);
    const result = await pending;
    if (budget) remainingGitTime(budget);
    return result.stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean; signal?: string };
    if (budget && (budget.controller.signal.aborted || performance.now() >= budget.deadline)) throw gitTimeout();
    const stderr = String(failure.stderr ?? "");
    // No-index uses exit 1 for differences, even with conversion warnings.
    // Keep read errors and unknown diagnostics fatal, including partial output.
    const diagnostics = stderr.split(/\r?\n/).filter(line => line.trim() && !line.startsWith("warning:"));
    const options = args.slice(0, args.indexOf("--") < 0 ? args.length : args.indexOf("--"));
    if (args[0] === "diff" && options.includes("--no-index") && String(failure.code) === "1"
      && diagnostics.length === 0 && !failure.killed && !failure.signal && failure.errno === undefined
      && failure.syscall === undefined && failure.name !== "AbortError") return failure.stdout ?? "";
    const [status, code, message] = failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
      ? [413, "git-output-limit", "Git output exceeded the 4 MiB limit. Narrow the selection."] as const
      : failure.killed || failure.signal ? [504, "git-timeout", "Git did not finish within its time limit. Retry when the repository is idle."] as const
      : /index\.lock/.test(stderr) ? [409, "git-index-locked", "Git could not lock the index. Wait for the other Git operation to finish; the Hook has not removed the lock."] as const
      : /not a git repository/.test(stderr) ? [409, "git-not-repository", "This folder is not a Git repository."] as const
      : [503, "git-failed", `Git ${args[0]} failed: ${stderr.trim().slice(0, 1000) || "the command could not complete"}`] as const;
    throw new BridgeError(status, message, { code, ...(failure.code !== undefined ? { exitCode: String(failure.code) } : {}) });
  } finally { if (pending) budget?.pending.delete(pending); }
}
export async function gitRoot(dir: string): Promise<string | undefined> {
  try { return await realpath((await git(dir, "rev-parse", "--show-toplevel")).replace(/\r?\n$/, "")); }
  catch (error) {
    if (error instanceof BridgeError && error.details?.code === "git-not-repository") return undefined;
    throw error;
  }
}

/** An unborn HEAD is normal; process/configuration failures are not. */
export async function gitHead(root: string): Promise<string | undefined> {
  try { return (await git(root, "rev-parse", "--verify", "--quiet", "HEAD")).trim(); }
  catch (error) {
    if (error instanceof BridgeError && error.details?.exitCode === "1") return undefined;
    throw error;
  }
}

// Include inode and change time so atomic replacements and same-size saves
// invalidate a review without reading large files on every status poll.
export async function fingerprint(root: string, file: string): Promise<string> {
  const info = await lstat(path.join(root, file), { bigint: true }).catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  });
  return info ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("-") : "missing";
}

/** `git status` as the app lists it: one record per file, a staged and an
 * unstaged section where each has a patch. Limited to `pathspecs` when given. */
async function statusFiles(root: string, pathspecs: string[] = []): Promise<{ files: Json[]; totalFiles: number; truncated: boolean }> {
  const status = (await git(root, "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", ...pathspecs.map(spec => `:(literal)${spec}`))).split("\0");
  const records: Array<{ code: string; file: string; original?: string }> = [];
  for (let index = 0; index < status.length; index++) {
    const record = status[index]; if (!record) continue;
    const code = record.slice(0, 2);
    records.push({ code, file: record.slice(3), original: /[RC]/.test(code) ? status[++index] : undefined });
  }
  const files: Json[] = [], totalFiles = records.length, listed = records.slice(0, 500);
  let truncated = totalFiles > listed.length, remaining = 1_000_000;
  // A few files at a time: what is left of the answer's size is known before the next ones are read.
  for (let from = 0; from < listed.length; from += SIDE_BY_SIDE) {
    const full = remaining <= 0;
    const read = await readEach(listed.slice(from, from + SIDE_BY_SIDE), async ({ code, file, original }) => {
      // Capture before Git reads the patch so a later save cannot authorize discarding it.
      const stamp = code[1] !== " " && !file.endsWith("/") ? await fingerprint(root, file) : undefined;
      const patches: Array<{ kind: string; patch: string; failed?: unknown }> = [];
      for (const [kind, staged, column] of [["staged", true, 0], ["unstaged", false, 1]] as const) {
        if (code === "??" || code[column] === " ") continue;
        if (full) { patches.push({ kind, patch: "" }); continue; }
        // A failure counts only if the answer still has room when this file's turn comes, as if files were read one by one.
        patches.push(await git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-color", ...(staged ? ["--cached"] : []), "--",
          ...[file, ...(original ? [original] : [])].map(name => `:(literal)${name}`)).then(patch => ({ kind, patch }), failed => ({ kind, patch: "", failed })));
      }
      return { code, file, stamp, patches };
    });
    for (const { code, file, stamp, patches } of read) {
      const sections: Json[] = [];
      for (const { kind, patch, failed } of patches) {
        if (remaining <= 0) {
          sections.push({ id: `${kind}:${file}`, kind, loadState: "loaded", patch: "", truncated: true });
          truncated = true;
        } else if (failed) throw failed;
        else if (patch) {
          const limit = Math.min(200_000, remaining), clipped = patch.length > limit;
          sections.push({ id: `${kind}:${file}`, kind, binary: /^(?:Binary files |GIT binary patch)/m.test(patch), loadState: "loaded", patch: patch.slice(0, limit), truncated: clipped });
          remaining -= Math.min(patch.length, limit); truncated ||= clipped;
        }
      }
      files.push({ path: file, status: code, ...(stamp ? { fingerprint: stamp } : {}), ...(file.endsWith("/") ? { directory: true, countsComplete: false } : {}), sections });
    }
  }
  return { files, totalFiles, truncated };
}

/** The last commit that touched `pathspec` in the past half hour — what a
 * command changed when a hook (phren's own Stop hook, say) committed it before
 * anyone looked. */
async function committed(root: string, pathspec: string): Promise<Json | undefined> {
  if (!await gitHead(root)) return undefined;
  const log = await git(root, "log", "-1", "--since=30.minutes", "--format=%h%x1f%s%x1f%cr", "-p", "--no-ext-diff", "--no-textconv", "--no-color", "--", `:(literal)${pathspec}`);
  const newline = log.indexOf("\n"); if (newline < 0) return undefined;
  const [hash, subject, when] = log.slice(0, newline).split("\x1f");
  const patch = log.slice(newline + 1).replace(/^\n+/, "");
  if (!patch) return undefined;
  return { id: `committed:${pathspec}`, kind: "committed", binary: patch.includes("Binary files"), loadState: "loaded", patch: patch.slice(0, 200_000), truncated: patch.length > 200_000, note: `${hash} · ${subject.slice(0, 120)} · ${when}` };
}

/** A path a command named, made absolute and real — `~/` expanded, relative
 * ones taken from the pane. The caller checks conversation scope after
 * resolution. Missing files resolve through their nearest existing parent so
 * a deleted file still finds its repository. */
async function resolveTouched(raw: string, cwd: string): Promise<string | undefined> {
  if (typeof raw !== "string" || !raw || raw.length > 4096 || raw.includes("\0")) return undefined;
  const home = homeDir();
  const absolute = raw === "~" || raw.startsWith("~/") ? path.join(home, raw.slice(1)) : path.resolve(cwd, raw);
  let existing = absolute, rest: string[] = [];
  while (!(await stat(existing).catch(() => undefined))) {
    const parent = path.dirname(existing); if (parent === existing) return undefined;
    rest.unshift(path.basename(existing)); existing = parent;
  }
  const real = path.join(await realpath(existing), ...rest);
  return real;
}

/** The pane's working tree, plus anything the command named: files in the
 * same repository that a hook already committed, and files in other
 * repositories — the phren store, a sibling checkout — grouped by root. */
export function repositoryDiff(cwd: string, touched: unknown[] = [], allowedPaths: string[] = []): Promise<Json> {
  return withGitReadDeadline(() => readRepositoryDiff(cwd, touched, allowedPaths));
}

async function readRepositoryDiff(cwd: string, touched: unknown[], allowedPaths: string[]): Promise<Json> {
  const root = await gitRoot(cwd);
  if (!root) throw new BridgeError(409, "This pane is not in a Git repository.", { code: "git-not-repository" });
  const allowed = (await Promise.all([root, phrenStoreRoot(), ...allowedPaths].map(raw => resolveTouched(raw, cwd)))).filter((p): p is string => !!p);
  const requested: string[] = [];
  for (const raw of touched.slice(0, 24)) {
    const file = await resolveTouched(raw as string, cwd);
    if (!file || !allowed.some(base => file === base || file.startsWith(base + path.sep))) throw new BridgeError(403, "This path is outside the conversation's recorded changes and commands.");
    requested.push(file);
  }
  const branch = (await git(root, "branch", "--show-current")).trim();
  const { data: listing, indexTree } = await withReviewIndex(root, () => statusFiles(root));
  const byRoot = new Map<string, string[]>();
  for (const file of requested) {
    const owner = await gitRoot((await stat(file).catch(() => undefined))?.isDirectory() ? file : path.dirname(file)); if (!owner) continue;
    // git speaks forward slashes on every platform.
    const rel = (path.relative(owner, file) || ".").split(path.sep).join("/");
    if (rel.startsWith(":")) throw new BridgeError(400, "Invalid diff pathspec.");
    const list = byRoot.get(owner) ?? []; if (!list.includes(rel)) list.push(rel); byRoot.set(owner, list);
  }
  const related: Json[] = [];
  for (const [owner, specs] of byRoot) {
    if (related.length >= 8) break;
    const ownerListing = owner === root ? listing : await statusFiles(owner, specs);
    const listed = ownerListing.files;
    const seen = new Set(listed.map(file => (file as { path: string }).path));
    for (const spec of specs) {
      // Uncommitted changes under the path are already listed; otherwise show the commit.
      if ([...seen].some(file => file === spec || spec === "." || file.startsWith(spec + "/"))) continue;
      if (ownerListing.truncated) continue; // An omitted dirty row must not be replaced with a historical commit.
      const section = await committed(owner, spec);
      if (section) {
        ownerListing.totalFiles++;
        if (listed.length >= 500) { ownerListing.truncated = true; continue; }
        listed.push({ path: spec, status: "  ", sections: [section] }); seen.add(spec);
        ownerListing.truncated ||= section.truncated === true;
      }
    }
    if (owner !== root && listed.length) related.push({ root: owner, branch: (await git(owner, "branch", "--show-current")).trim(), ...ownerListing });
  }
  return { branch, root, repository: root, observedAt: new Date().toISOString(), launchPath: cwd, indexTree, ...listing, ...(related.length ? { related } : {}) };
}

/** The HEAD file of the repository holding `cwd` (`.git/HEAD`, or a linked
 * worktree's through its `.git` file), found without spawning git. */
export async function headFile(cwd: string): Promise<string | undefined> {
  let directory = cwd;
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = path.join(directory, ".git");
    const info = await stat(dotGit).catch(() => undefined);
    if (info?.isDirectory()) return path.join(dotGit, "HEAD");
    if (info?.isFile()) {
      const match = /^gitdir:\s*(.+)$/m.exec(await readFile(dotGit, "utf8").catch(() => ""));
      return match ? path.join(path.resolve(directory, match[1].trim()), "HEAD") : undefined;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
}
async function headState(cwd: string): Promise<string | undefined> {
  const file = await headFile(cwd);
  if (!file) return undefined;
  const text = await readFile(file, "utf8").catch(() => undefined);
  return text === undefined ? undefined : `${file}\n${text}`;
}

/** How long a branch is reused outright, and the longest it is kept while
 * the repository's HEAD file reads the same. */
const BRANCH_FRESH_MS = 10_000, BRANCH_MAX_MS = 300_000;
/** The pane's current branch for the chat header and the overview cards.
 * Cached per directory: the status stream asks every 1.5s, the overview every
 * 3s, and a branch rarely moves. Past ten seconds the cached branch is kept
 * while HEAD's file and contents are unchanged (a checkout rewrites it), so
 * `git branch` runs again only after a switch or after five minutes. */
const branches = new Map<string, { at: number; checked: number; head?: string; value?: string }>();
const branchReads = new Map<string, Promise<string | undefined>>();
export function repositoryBranch(cwd: string): Promise<string | undefined> {
  const pending = branchReads.get(cwd);
  if (pending) return pending;
  const reading = readBranch(cwd).finally(() => branchReads.delete(cwd));
  branchReads.set(cwd, reading);
  return reading;
}
async function readBranch(cwd: string): Promise<string | undefined> {
  const cached = branches.get(cwd);
  const now = Date.now();
  if (cached && now - cached.checked < BRANCH_FRESH_MS) return cached.value;
  const head = await headState(cwd);
  if (cached && head !== undefined && head === cached.head && now - cached.at < BRANCH_MAX_MS) {
    cached.checked = now;
    return cached.value;
  }
  let value: string | undefined;
  try {
    countGit("branch");
    const { stdout } = await execProbe("git", ["-C", cwd, "--no-pager", "branch", "--show-current"], {
      timeout: 5_000, maxBuffer: 65_536, env: nonInteractiveGitEnv({ ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" }),
    });
    value = stdout.trim().slice(0, 200) || undefined;
  } catch { value = undefined; }
  if (branches.size >= 64) branches.delete(branches.keys().next().value!);
  branches.set(cwd, { at: Date.now(), checked: Date.now(), head, value });
  return value;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Page titles arrive HTML-escaped ("Safety &amp; Quality"); show them as text. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[entity.toLowerCase()] ?? match;
  });
}

/** `unverified`: the owner could not be checked against the live socket table, so no session may be handed this server. */
export interface LocalServer { name: string; port: number; origin: string; process?: string; pid?: number; unverified?: true }
function probe(port: number, host: string): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: string | null) => { if (!settled) { settled = true; clearTimeout(deadline); resolve(value); } };
    const deadline = setTimeout(() => { finish(null); req.destroy(); }, 1200);
    const req = request({ hostname: host, port, path: "/", method: "GET", timeout: 1200, headers: { Host: `localhost:${port}` } }, res => {
      let body = "";
      res.on("data", data => { body += data.toString(); if (body.length > 32_768) res.destroy(); });
      const end = () => finish(decodeEntities(/<title[^>]*>([^<]{1,300})<\/title>/i.exec(body)?.[1] ?? "").trim() || `Web server on port ${port}`);
      res.on("end", end); res.on("close", end); res.on("error", () => finish(null));
    });
    req.on("error", () => finish(null)); req.on("timeout", () => { req.destroy(); finish(null); }); req.end();
  });
}
const LISTEN_HOST = /^(\*|127\.0\.0\.1|localhost|0\.0\.0\.0|\[::\]|\[::1\]|::|::1)$/;
/** Linux ephemeral range starts here; ports below it are far more likely to be a
 * dev server than a browser's devtools or IPC listener. */
const EPHEMERAL_PORT = 32_768;

function addListener(ports: Map<string, LocalServer>, address: string, port: number, processName?: string, pid?: number) {
  if (!LISTEN_HOST.test(address) || !Number.isInteger(port) || port <= 0) return;
  const host = address.includes(":") ? "[::1]" : "127.0.0.1";
  ports.set(`${host}:${port}`, { name: "", port, origin: `http://${host}:${port}`, process: processName, pid });
}

/** Listening TCP sockets owned by this user, via lsof (always present on macOS). */
async function listenersFromLsof(ports: Map<string, LocalServer>): Promise<void> {
  const result = await execProbe(process.platform === "darwin" ? "/usr/sbin/lsof" : "lsof",
    ["-nP", "-a", "-u", userInfo().username, "-iTCP", "-sTCP:LISTEN", "-Fpcn"], { timeout: 4000, maxBuffer: 1_048_576 });
  let pid: number | undefined, processName: string | undefined;
  for (const line of result.stdout.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    if (line.startsWith("c")) processName = line.slice(1);
    if (!line.startsWith("n")) continue;
    const split = line.lastIndexOf(":");
    if (split < 0) continue;
    addListener(ports, line.slice(1, split), Number(line.slice(split + 1)), processName, pid);
  }
}

/** Listening TCP sockets via iproute2's ss, which every Linux ships even when
 * lsof is absent (Arch/Omarchy, minimal containers). Lines look like
 * `LISTEN 0 512 *:3000 *:* users:(("bun",pid=123,fd=24))`. */
async function listenersFromSs(ports: Map<string, LocalServer>): Promise<void> {
  const result = await execProbe("ss", ["-ltnpH"], { timeout: 4000, maxBuffer: 1_048_576 });
  for (const line of result.stdout.split("\n")) {
    const columns = line.trim().split(/\s+/);
    if (columns.length < 4) continue;
    const local = columns[3];
    const split = local.lastIndexOf(":");
    if (split < 0) continue;
    const owner = /users:\(\("([^"]*)",pid=(\d+)/.exec(line);
    addListener(ports, local.slice(0, split), Number(local.slice(split + 1)), owner?.[1], owner ? Number(owner[2]) : undefined);
  }
}

const serversCache = new LookupCache<LocalServer[]>(10_000, 300_000, 1, () => true, 20_000);

/** When each cached listing's socket-table read began: the listing is only as fresh as that, however long probing took. */
const scanStarted = new WeakMap<LocalServer[], number>();
/** A cached listener is trusted this long after its scan; the socket table is read again after that. */
const LISTENER_TRUST_MS = 1_000;

/** The web servers listening here. A cached listener is checked against the live socket table
 * before it is returned: if the process that held its address and port no longer listens there
 * (it stopped, or closed the socket and kept running), the port may already belong to another
 * session's server, and attributing it to the old owner would open that session's preview on the
 * wrong app. Such a result drops the entry and refreshes the cache. */
export async function webServers(): Promise<LocalServer[]> {
  const servers = await serversCache.get("listeners", scanWebServers);
  if (!servers.some(server => server.pid !== undefined) || Date.now() - (scanStarted.get(servers) ?? 0) < LISTENER_TRUST_MS) return servers;
  const live = await sharedListeners();
  // The table could not be read (ss timed out, no lsof): ownership cannot be verified, so none is claimed.
  if (!live) return servers.map(({ pid: _pid, ...server }) => ({ ...server, unverified: true as const }));
  const kept = servers.filter(server => server.pid === undefined || live.get(listenerKey(server))?.pid === server.pid);
  if (kept.length !== servers.length) serversCache.invalidate(() => true);
  return kept;
}

/** Concurrent ownership checks share one socket-table read; a read is never reused once it has settled. */
let listenersInFlight: Promise<Map<string, LocalServer> | undefined> | undefined;
function sharedListeners(): Promise<Map<string, LocalServer> | undefined> {
  return listenersInFlight ??= readListeners().catch(() => undefined).finally(() => { listenersInFlight = undefined; });
}

/** The key `addListener` files a server under: its host with the port always spelled out (a URL's host drops the default one). */
export function listenerKey(server: Pick<LocalServer, "origin" | "port">): string {
  return `${server.origin.includes("[::1]") ? "[::1]" : "127.0.0.1"}:${server.port}`;
}

/** The listening sockets (address:port to owner), without probing any of them. */
async function readListeners(): Promise<Map<string, LocalServer>> {
  const ports = new Map<string, LocalServer>();
  // Prefer ss on Linux and lsof elsewhere; try the other if the first is missing.
  const readers = process.platform === "linux" ? [listenersFromSs, listenersFromLsof] : [listenersFromLsof, listenersFromSs];
  let lastError: unknown;
  for (const reader of readers) {
    try { await reader(ports); lastError = undefined; break; } catch (error) { lastError = error; }
  }
  if (lastError && ports.size === 0) throw new BridgeError(503, "No socket listing tool found: install lsof (or iproute2's ss on Linux).");
  return ports;
}

async function scanWebServers(): Promise<LocalServer[]> {
  const started = Date.now();
  const ports = await readListeners();
  // Probe well-known ports first so a browser's dozens of ephemeral listeners
  // cannot push a dev server on :3000 past the cap.
  const candidates = [...ports.values()]
    .sort((a, b) => Number(a.port >= EPHEMERAL_PORT) - Number(b.port >= EPHEMERAL_PORT) || a.port - b.port)
    .slice(0, 64);
  const found: LocalServer[] = [];
  // Every probe is bounded (1.2 s) and loopback-only, so they all run at once: in groups of eight
  // a handful of listeners that accept and never answer cost 1.2 s per group.
  await Promise.all(candidates.map(async server => {
    const name = await probe(server.port, server.origin.includes("[::1]") ? "::1" : "127.0.0.1");
    if (name !== null) found.push({ ...server, name });
  }));
  const listing = found.sort((a, b) => a.port - b.port);
  scanStarted.set(listing, started);
  return listing;
}

/** Launch only in real local directories under home or a locator candidate. */
export async function launchDirectory(raw: unknown, activity: Json[] = [], located: Iterable<string> = []): Promise<string> {
  if (typeof raw !== "string" || raw.length > 4096 || /[\x00-\x1f\x7f]/.test(raw)) throw new BridgeError(400, "Invalid workspace directory.");
  const homePath = homeDir();
  const expanded = raw === "~" || raw.startsWith("~/") ? homePath + raw.slice(1) : raw;
  if (!path.isAbsolute(expanded)) throw new BridgeError(400, "Invalid workspace directory.");
  let dir: string;
  try { dir = await realpath(expanded); if (!(await stat(dir)).isDirectory()) throw new Error(); }
  catch { throw new BridgeError(400, "Workspace directory does not exist."); }
  const home = await realpath(homePath);
  if (dir === home || dir.startsWith(home + path.sep)) return dir;
  for (const candidate of located) {
    const real = await realpath(candidate).catch(() => undefined);
    if (real && (dir === real || dir.startsWith(real + path.sep))) return dir;
  }
  const names = [...new Set(dir.split(path.sep).filter(name => /^[a-z0-9][a-z0-9-]{0,99}$/.test(name)))];
  for (const name of names) {
    for (const candidate of await locateProject(name, activity)) {
      if (dir === candidate.directory || dir.startsWith(candidate.directory + path.sep)) return dir;
    }
  }
  throw new BridgeError(403, "Workspace directory must be under home or a located project.");
}
