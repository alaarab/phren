import * as fs from "fs";
import * as path from "path";
import { debugLog } from "../shared.js";
import { errorMessage } from "../utils.js";
import { logger } from "../logger.js";

/** Another process kept the lock for the whole wait. */
export class FileLockBusyError extends Error {}

// Acquire the file lock, returning true on success or throwing on timeout.
function acquireFileLock(lockPath: string): void {
  const maxWait = Number.parseInt(process.env.PHREN_FILE_LOCK_MAX_WAIT_MS || "5000", 10) || 5000;
  const pollInterval = Number.parseInt((process.env.PHREN_FILE_LOCK_POLL_MS) || "100", 10) || 100;
  const staleThreshold = Number.parseInt((process.env.PHREN_FILE_LOCK_STALE_MS) || "30000", 10) || 30000;
  const waiter = new Int32Array(new SharedArrayBuffer(4));
  const sleep = (ms: number) => Atomics.wait(waiter, 0, 0, ms);

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let waited = 0;
  let hasLock = false;
  let held = false;
  while (waited < maxWait) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}`, { flag: "wx" });
      hasLock = true;
      break;
    } catch (err: unknown) {
      held = (err as NodeJS.ErrnoException).code === "EEXIST";
      logger.debug("acquireFileLock", `lockWrite: ${errorMessage(err)}`);
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleThreshold) {
          // Lock mtime exceeds stale threshold — but only delete if the
          // owning process is dead.  Legitimate long operations (e.g. index
          // rebuilds) can hold locks beyond the threshold.
          let ownerAlive = false;
          try {
            const content = fs.readFileSync(lockPath, "utf-8");
            const pid = Number.parseInt(content.split("\n")[0], 10);
            if (pid > 0 && Number.isFinite(pid)) {
              try {
                process.kill(pid, 0); // signal 0: liveness check, no actual signal sent
                ownerAlive = true;
              } catch (killErr: unknown) {
                // ESRCH: no such process → owner is dead. EPERM: another user's live process.
                ownerAlive = (killErr as NodeJS.ErrnoException).code !== "ESRCH";
              }
            }
            // pid <= 0 or NaN → treat as stale (unparseable / corrupt lock)
          } catch {
            // Can't read lock file (deleted between stat and read) → retry
          }
          if (!ownerAlive) {
            try { fs.unlinkSync(lockPath); continue; } catch (unlinkErr: unknown) {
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
}

function releaseFileLock(lockPath: string): void {
  try { fs.unlinkSync(lockPath); } catch (err: unknown) {
    logger.debug("releaseFileLock", `${errorMessage(err)}`);
  }
}

/** A non-blocking lock for background work. Uses the same files as withFileLock. */
export function tryFileLock(filePath: string): (() => void) | null {
  const lockPath = filePath + ".lock";
  const owner = `${process.pid}\n${Date.now()}\n${Math.random()}`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let refusedWithoutFile = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, owner, { flag: "wx", mode: 0o600 });
      return () => {
        try {
          if (fs.readFileSync(lockPath, "utf8") === owner) fs.unlinkSync(lockPath);
        } catch { /* already released */ }
      };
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
        const pid = Number.parseInt(contents.split("\n")[0], 10);
        if (pid > 0) {
          try { process.kill(pid, 0); return null; }
          catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") return null;
          }
        } else if (Date.now() - fs.statSync(lockPath).mtimeMs < 30_000) {
          return null;
        }
        if (fs.readFileSync(lockPath, "utf8") === contents) fs.unlinkSync(lockPath);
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
  acquireFileLock(lockPath);
  let result: T;
  try {
    result = fn();
  } catch (err) {
    releaseFileLock(lockPath);
    throw err;
  }

  // If the callback returned a Promise, hold the lock until it settles.
  if (result instanceof Promise) {
    return result.then(
      (value) => { releaseFileLock(lockPath); return value; },
      (err)   => { releaseFileLock(lockPath); throw err; },
    ) as T extends Promise<infer U> ? Promise<U> : T;
  }

  releaseFileLock(lockPath);
  return result as T extends Promise<infer U> ? Promise<U> : T;
}

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function hasValidSchemaVersion(data: Record<string, unknown>): boolean {
  return !("schemaVersion" in data) || typeof data.schemaVersion === "number";
}
