import { pollStore, type PullResult } from "./pull.js";

/** One running pull and one pending wakeup per store; also respects sibling-process locks. */
export class ImmediatePulls {
  private readonly states = new Map<string, { team?: boolean; pending: boolean; running: boolean; last: number; retries: number; timer?: ReturnType<typeof setTimeout> }>();
  private stopped = false;

  constructor(private readonly pull: (store: string, team?: boolean) => Promise<PullResult> = (store, team) => pollStore(store, 0, undefined, Date.now(), true, team),
    private readonly intervalMs = 10_000) {}

  /** `team` marks a shared store, whose local writes are committed by team path only. */
  request(store: string, team?: boolean): void {
    if (this.stopped) return;
    let state = this.states.get(store);
    if (!state) { state = { pending: false, running: false, last: -Infinity, retries: 0 }; this.states.set(store, state); }
    state.pending = true;
    state.team = team;
    state.retries = 0;
    if (state.running || state.timer) return;
    const run = async () => {
      state.timer = undefined;
      if (this.stopped) return;
      state.pending = false; state.running = true; state.last = Date.now();
      try {
        const result = await (state.team === undefined ? this.pull(store) : this.pull(store, state.team));
        // A sibling process may own either coordination lock. Keep one wakeup until it releases.
        if (result.status === "deferred" && (result.detail === "Coordinated pull is running."
          || result.detail === "Periodic pull deferred: another Phren Git operation is running."
          || result.detail === "Periodic pull deferred: a Git operation is in progress.")) {
          if (state.retries < 2) { state.retries++; state.pending = true; }
        } else state.retries = 0;
      } catch { /* The next nudge or fallback poll retries failures. */ }
      finally {
        state.running = false;
        if (state.pending && !this.stopped) schedule();
      }
    };
    const schedule = () => {
      const delay = Math.max(0, state.last + this.intervalMs * Math.max(1, state.retries) - Date.now());
      state.timer = setTimeout(() => { void run(); }, delay);
      state.timer.unref();
    };
    schedule();
  }

  stop(): void {
    this.stopped = true;
    for (const state of this.states.values()) clearTimeout(state.timer);
  }
}
