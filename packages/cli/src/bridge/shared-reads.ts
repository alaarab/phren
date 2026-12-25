/** Joins callers of one read whose answer serves them all (`ps -A`, every
 * fan-out manifest): 40 panes asking at once run it twice, not 40 times. A
 * call never joins a read already under way, which could show the state from
 * before it asked; it waits for the next one, shared by everyone who came
 * meanwhile. Nothing is kept once the callers have their answer. */
export function sharedReads<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const running = new Map<string, Promise<void>>(), queued = new Map<string, Promise<T>>();
  const start = (key: string): Promise<T> => {
    const result = read(key);
    const settled: Promise<void> = result.then(() => {}, () => {}).then(() => { if (running.get(key) === settled) running.delete(key); });
    running.set(key, settled);
    return result;
  };
  return key => {
    const current = running.get(key);
    if (!current) return start(key);
    let next = queued.get(key);
    if (!next) {
      next = current.then(() => { queued.delete(key); return start(key); });
      queued.set(key, next);
    }
    return next;
  };
}
