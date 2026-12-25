import { readlink } from "node:fs/promises";
import { snapshotForeground } from "./pane-foreground.js";
import { execProbe } from "./probe-processes.js";
import { bridgeRoot, type Json } from "./protocol.js";
import { terminalProvider } from "./terminal.js";
import type { TurnRecord } from "./turn-records.js";

/**
 * Which of the background commands a Claude Stop listed still live. Claude
 * runs each as a child of its own process with stdout on `tasks/<id>.output`,
 * so the open files of the pane's agent and its direct children name them. A
 * command that died without a closing line in the transcript (a killed shell,
 * a machine that slept) is otherwise believed for two hours.
 */
const OUTPUT_FILE = /\/tasks\/([A-Za-z0-9._-]{1,128})\.output$/;

/** The parent of every process, read once for all panes asked about together. */
let table: { at: number; parents: Promise<Map<number, number>> } | undefined;
function parents(): Promise<Map<number, number>> {
  if (table && Date.now() - table.at < 1_000) return table.parents;
  const read = execProbe("ps", ["-axo", "pid=,ppid="], { timeout: 2_000, maxBuffer: 4 << 20 }).then(({ stdout }) =>
    new Map(stdout.split("\n").map(line => line.trim().split(/\s+/).map(Number)).filter(([pid, parent]) => pid > 0 && parent >= 0) as [number, number][]));
  table = { at: Date.now(), parents: read };
  return read;
}

async function outputs(pids: number[]): Promise<Set<string>> {
  let files: string[];
  if (process.platform === "linux") {
    // stdout or stderr: a command may redirect one of them itself.
    files = await Promise.all(pids.flatMap(pid => [1, 2].map(fd => readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))));
  } else {
    // lsof exits 1 when a listed PID is gone and still prints the others.
    const { stdout } = await execProbe("/usr/sbin/lsof", ["-a", "-p", pids.join(","), "-d", "1,2", "-Fn"], { timeout: 2_000, maxBuffer: 1 << 20 })
      .catch((error: { code?: unknown; stdout?: unknown }) => {
        if (error?.code === 1 && typeof error.stdout === "string") return { stdout: error.stdout };
        throw error;
      });
    files = stdout.split("\n").filter(line => line.startsWith("n")).map(line => line.slice(1));
  }
  return new Set(files.flatMap(file => OUTPUT_FILE.exec(file)?.[1] ?? []));
}

/** The task ids whose output file `agent` (the pane's processes) or a direct child holds open. */
export async function openTaskOutputs(agent: readonly number[]): Promise<Set<string>> {
  const own = new Set(agent), children = [...await parents()].filter(([, parent]) => own.has(parent)).map(([pid]) => pid);
  return children.length ? outputs(children.slice(0, 256)) : new Set();
}

const CACHE_MS = 5_000;
const cache = new Map<string, { at: number; pending: boolean; result: Promise<number | undefined> }>();

/** How many of the recorded Stop's commands have a process now; undefined when
 * the Stop named none by kind (an older Claude Code) or the look failed, so an
 * unanswered question never counts as "none". */
export function liveCommands(server: string, pane: Json, record: TurnRecord | undefined): Promise<number | undefined> {
  const listed = record?.source === "claude" ? record.stop?.tasks?.commands : undefined;
  if (record?.source === "claude" && record.stop?.background === 0) return Promise.resolve(0);
  if (!listed) return Promise.resolve(undefined);
  if (!listed.length) return Promise.resolve(0);
  const key = JSON.stringify([bridgeRoot(), server, pane.pane_id, record!.terminal, record!.session, record!.stop!.seq]), now = Date.now(), cached = cache.get(key);
  if (cached && (cached.pending || now - cached.at < CACHE_MS)) return cached.result;
  const result = (async () => {
    const pids = snapshotForeground(pane) ?? (await terminalProvider().processes(server, String(pane.pane_id))).foregroundPids;
    if (!pids.length) return undefined;
    const open = await openTaskOutputs(pids);
    return listed.filter(id => open.has(id)).length;
  })().catch(() => undefined);
  const entry = { at: now, pending: true, result };
  void result.then(() => { entry.at = Date.now(); entry.pending = false; });
  cache.set(key, entry);
  while (cache.size > 128) cache.delete(cache.keys().next().value!);
  return result;
}
