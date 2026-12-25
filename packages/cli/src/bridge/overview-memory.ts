import { snapshot } from "./herdr.js";
import { intervalFromEnv } from "./limits.js";
import type { Json } from "./protocol.js";
import type { WorkspacesReader } from "./server-routes.js";
import { sharedReads } from "./shared-reads.js";

/**
 * The last overview built for each terminal server, so the list of sessions
 * is on the phone at once whatever the computer is doing. Building one asks
 * the terminal server several times in a row (it sleeps between questions, up
 * to a quarter of a second each) and on a Mac starts processes to see which
 * conversation a pane holds: 0.4 s on a calm Mac, over 4 s on one at load 30.
 *
 * A request still builds a new one. When that takes longer than
 * OVERVIEW_PATIENCE_MS it answers with the held one, and the new one is there
 * for the next request; a stream sends the held one first and the new one
 * when it is ready. For half a day after someone last looked, a build every
 * OVERVIEW_WARM_MS keeps the held one recent.
 */
export const OVERVIEW_PATIENCE_MS = intervalFromEnv("PHREN_OVERVIEW_PATIENCE_MS", 40, 0, 60_000);
export const OVERVIEW_WARM_MS = 30_000;
/** Older than this, a held overview says too little about now. */
export const OVERVIEW_HELD_MS = 90_000;
const INTEREST_MS = 12 * 60 * 60_000;

export class OverviewMemory {
  private readonly held = new Map<string, { at: number; value: Json }>();
  private readonly asked = new Map<string, number>();
  private readonly warming = new Set<string>();
  private changedAt = -Infinity;
  private readonly builds: Record<"plain" | "approvals", (server: string) => Promise<Json>>;

  constructor(private readonly reader: WorkspacesReader, private readonly takeSnapshot: (server: string) => Promise<Json> = snapshot,
    private readonly patienceMs = OVERVIEW_PATIENCE_MS, private readonly now: () => number = Date.now) {
    // Requests that arrive while one is being built share the next one.
    const build = (approvals: boolean) => sharedReads(async (server: string) => this.read(server, await this.takeSnapshot(server), approvals));
    this.builds = { plain: build(false), approvals: build(true) };
  }

  /** The workspaces reader, its answer remembered. */
  readonly read: WorkspacesReader = async (server, s, watchApprovals, live, dialogs) => {
    const at = this.now();
    const value = await this.reader(server, s, watchApprovals, live, dialogs);
    const previous = this.held.get(server);
    if (!previous || previous.at <= at) this.held.set(server, { at, value });
    while (this.held.size > 64) this.held.delete(this.held.keys().next().value!);
    return value;
  };

  /** A pane was opened, closed, moved or renamed: what was read before says too little, so the next request waits. */
  changed(): void { this.changedAt = this.now(); }

  /** The held overview, while it is recent enough to show. */
  recent(server: string): Json | undefined {
    this.asked.set(server, this.now());
    const held = this.held.get(server);
    return held && held.at > this.changedAt && this.now() - held.at < OVERVIEW_HELD_MS ? held.value : undefined;
  }

  /** A new overview, or the held one when that is not ready in time. */
  async get(server: string, watchApprovals: boolean): Promise<Json> {
    const held = this.recent(server), next = this.builds[watchApprovals ? "approvals" : "plain"](server);
    if (!held) return next;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<Json>(resolve => { timer = setTimeout(() => resolve(held), this.patienceMs); });
    try { return await Promise.race([next, late]); } finally { clearTimeout(timer); next.catch(() => {}); }
  }

  /** Rebuilds what someone looked at lately and has grown old. Called every few seconds. */
  keepWarm(): void {
    const now = this.now();
    for (const [server, at] of this.asked) {
      if (now - at > INTEREST_MS) { this.asked.delete(server); this.held.delete(server); continue; }
      if (this.warming.has(server) || now - (this.held.get(server)?.at ?? 0) < OVERVIEW_WARM_MS) continue;
      this.warming.add(server);
      void this.takeSnapshot(server).then(s => this.read(server, s, false, undefined, "cached")).catch(() => {}).finally(() => this.warming.delete(server));
    }
  }
}
