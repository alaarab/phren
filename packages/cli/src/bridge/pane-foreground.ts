import type { Json } from "./protocol.js";

/** The foreground PIDs a terminal snapshot already read for its panes, keyed
 * by the snapshot's own pane object so they live exactly as long as it does.
 * Kept out of the pane's fields: PIDs change with every tool an agent runs,
 * and the snapshot is compared as JSON to decide whether anything changed. */
const foreground = new WeakMap<Json, number[]>();

export function noteForeground(pane: Json, pids: number[]): void { foreground.set(pane, pids); }

/** The pane's foreground PIDs as of its snapshot, or undefined when its
 * terminal does not read them with the snapshot (Herdr), it saw none, or `pane`
 * is a copy. */
export function snapshotForeground(pane: Json): number[] | undefined {
  const pids = foreground.get(pane);
  return pids?.length ? pids.slice() : undefined;
}
