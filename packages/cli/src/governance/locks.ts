import * as fs from "fs";
import { hostname } from "node:os";
import * as path from "path";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { logger } from "../logger.js";

/** Another process kept the lock for the whole wait. */
export class FileLockBusyError extends Error {}

// Only one contender may compare and unlink a stale owner. A later contender
// must check the file again after the previous one has dropped the guard.
export function reclaimFileLock(lockPath: string, observed: string, staleBefore?: number): boolean {
  // A process can die here too. Use the same recoverable, nonblocking lock
  // for the guard, so a crash cannot leave a permanent obstruction.
  const release = tryFileLock(lockPath + ".reclaim");
  if (!release) return false;
  try {
    if (fs.readFileSync(lockPath, "utf8") !== observed) return false;
    if (staleBefore !== undefined && fs.statSync(lockPath).mtimeMs > staleBefore) return false;
    fs.unlinkSync(lockPath);
    return true;
  } finally { release(); }
}

// Keep PID and time first for older readers. A PID is meaningful only on
// its own host and platform (and within the same WSL distribution).
function environment(): string {
  return `env=${process.platform}:${hostname()}:${process.env.WSL_DISTRO_NAME ?? ""}`;
}

function lockOwner(): string {
  return `${process.pid}\n${Date.now()}\n${Math.random()}\n${environment()}`;
}

/** An untagged legacy lock retains its previous local PID check. */
export function lockOwnerAlive(contents: string): boolean {
  const [first, , , owner] = contents.split("\n");
  if (owner?.startsWith("env=") && owner !== environment()) return true;
  const pid = Number.parseInt(first, 10);
  if (!(pid > 0)) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

function acquireFileLock(lockPath: string): string {
  const owner = lockOwner();
  const maxWait = Number.parseInt(process.env.PHREN_FILE_LOCK_MAX_WAIT_MS || "5000", 10) || 5000;
  const pollInterval = Number.parseInt((process.env.PHREN_FILE_LOCK_POLL_MS) || "100", 10) || 100;
  const staleThreshold = Number.parseInt((process.env.PHREN_FILE_LOCK_STALE_MS) || "30000", 10) || 30000;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const sleep = (ms: number) => Atomics.wait(waiter, 0, 0, ms);

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let waited = 0;
  let hasLock = false;
  let held = false;
  const deadline = Date.now() + maxWait;
  while (waited < maxWait && Date.now() < deadline) {
    try {
      fs.writeFileSync(lockPath, owner, { flag: "wx" });
      hasLock = true;
      break;
    } catch (err: unknown) {
      held = (err as NodeJS.ErrnoException).code === "EEXIST";
      logger.debug("acquireFileLock", `lockWrite: ${errorMessage(err)}`);
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleThreshold) {
          const contents = fs.readFileSync(lockPath, "utf8");
          if (!lockOwnerAlive(contents)) {
            try { if (reclaimFileLock(lockPath, contents, Date.now() - staleThreshold)) continue; } catch (unlinkErr: unknown) {
              if ((unlinkErr as NodeJS.ErrnoException).code === "ENOENT") continue;
            }
          }
          // Owner is alive and legitimately holding a long lock, or the stale
          // file cannot be deleted: back off like every other retry path, or
          // this loop spins at 100% CPU and `maxWait` never fires.
          sleep(pollInterval);
          waited += pollInterval;
          continue;
        }
      } catch (statErr: unknown) {
        logger.debug("acquireFileLock", `staleStat: ${statErr instanceof Error ? statErr.message : String(statErr)}`);
        sleep(pollInterval);
        waited += pollInterval;
        continue;
      }
      sleep(pollInterval);
      waited += pollInterval;
    }
  }

  if (!hasLock) {
    const msg = `withFileLock: could not acquire lock for "${path.basename(lockPath)}" within ${maxWait}ms`;
    debugLog(msg);
    throw held ? new FileLockBusyError(msg) : new Error(msg);
  }
  return owner;
}

function releaseFileLock(lockPath: string, owner: string): void {
  try {
    if (fs.readFileSync(lockPath, "utf8") === owner) fs.rmSync(lockPath, { force: true });
  } catch (err: unknown) {
    logger.debug("releaseFileLock", `${errorMessage(err)}`);
  }
}

const INCOMPLETE_LOCK_MS = 30_000;

/** A non-blocking lock for background work. Uses the same files as withFileLock. */
export function tryFileLock(filePath: string): (() => void) | null {
  const lockPath = filePath + ".lock";
  const owner = lockOwner();
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let refusedWithoutFile = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, owner, { flag: "wx", mode: 0o600 });
      return () => releaseFileLock(lockPath, owner);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows refuses to create a lock another process is deleting (still
      // open somewhere) with EPERM, EACCES or EBUSY: it is held, not broken.
      // With no lock file there, the delete may have finished since the
      // create, and another process may lock and release again before the
      // next create: try a few times without spending an attempt. Refused
      // every time with no file, the error is a real permission problem.
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        let present = true;
        try { fs.statSync(lockPath); } catch (statErr: unknown) { present = (statErr as NodeJS.ErrnoException).code !== "ENOENT"; }
        if (present) return null;
        if (++refusedWithoutFile < 5) { attempt--; continue; }
        throw err;
      }
      if (code !== "EEXIST") throw err;
      try {
        const contents = fs.readFileSync(lockPath, "utf8");
        const pid = Number.parseInt(contents, 10);
        if (!(pid > 0 && /^\d+\n\d+/.test(contents)) && Date.now() - fs.statSync(lockPath).mtimeMs < INCOMPLETE_LOCK_MS) {
          return null;
        }
        if (lockOwnerAlive(contents)) return null;
        if (!reclaimFileLock(lockPath, contents, pid > 0 ? undefined : Date.now() - 30_000)) return null;
      } catch { return null; }
    }
  }
  return null;
}

/** Synchronous prompt bookkeeping must never wait on a writer or interrupt recall. */
export function withBestEffortFileLock(file: string, write: () => void): void {
  try {
    const release = tryFileLock(file);
    if (!release) return;
    try { write(); } finally { release(); }
  } catch (err: unknown) {
    logger.debug("prompt bookkeeping", errorMessage(err));
  }
}

// Q10: withFileLock now accepts both sync and async callbacks.
// When the callback returns a Promise, the lock file is held until the
// Promise settles — preventing concurrent processes from seeing partial state.
export function withFileLock<T>(filePath: string, fn: () => T): T extends Promise<infer U> ? Promise<U> : T {
  const lockPath = filePath + ".lock";
  const owner = acquireFileLock(lockPath);
  const release = () => releaseFileLock(lockPath, owner);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    release();
    throw err;
  }

  // If the callback returned a Promise, hold the lock until it settles.
  if (result instanceof Promise) {
    return result.then(
      (value) => { release(); return value; },
      (err)   => { release(); throw err; },
    ) as T extends Promise<infer U> ? Promise<U> : T;
  }

  release();
  return result as T extends Promise<infer U> ? Promise<U> : T;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function hasValidSchemaVersion(data: Record<string, unknown>): boolean {
  return !("schemaVersion" in data) || typeof data.schemaVersion === "number";
}
