/**
 * Runs the server's writes one after another. A caller hears "timed out" after `timeoutMs`, but the queue
 * waits for the write itself: the next one never starts beside a write that is still running.
 */
export class WriteTimeoutError extends Error {}

export function createWriteQueue(options: { timeoutMs: number; onError: (error: unknown) => void }) {
  let tail: Promise<unknown> = Promise.resolve();
  let depth = 0;
  const enqueue = <T>(fn: () => Promise<T>, onError = options.onError): { started: Promise<unknown>; result: Promise<T> } => {
    const started = tail;
    const result = started.then(fn);
    tail = result.catch(onError);
    return { started, result };
  };
  return {
    /** Writes waiting or running. */
    depth: () => depth,
    /** Runs `fn` after everything queued before it, however long it takes. */
    exclusive: <T>(fn: () => Promise<T>, onError?: (error: unknown) => void): Promise<T> => enqueue(fn, onError).result,
    /** Like `exclusive`, but rejects with WriteTimeoutError once the write has run for `timeoutMs`. */
    write<T>(fn: () => Promise<T>): Promise<T> {
      depth++;
      const { started, result } = enqueue(async () => {
        try { return await fn(); } finally { depth--; }
      });
      return new Promise<T>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        void started.then(() => {
          timer = setTimeout(() => reject(new WriteTimeoutError(
            `Write timeout after ${Math.round(options.timeoutMs / 1000)}s. It is still running and may yet be saved, so check before sending it again.`,
          )), options.timeoutMs);
        });
        result.then(resolve, reject).finally(() => clearTimeout(timer));
      });
    },
    /** Settles once everything queued so far has finished. */
    idle: (): Promise<unknown> => tail,
  };
}
