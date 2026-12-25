import { readdir } from "node:fs/promises";
import { briefArrival, briefLabel, briefRoot } from "./launch-brief.js";
import { lastCustomTitle, tail } from "./transcript-title.js";
import { transcriptPath } from "./transcripts.js";

/**
 * The dispatch label of a conversation, found by the conversation itself. A
 * pane's turn record names its dispatch only in the terminal the dispatch was
 * launched in: a worker taken up again elsewhere (`claude --resume` after a
 * restart) has none, and showed the harness's own title, "Bridge brief". The
 * brief's arrival record keeps which conversation took it.
 */
const FRESH_MS = 10_000;
let table: { root: string; at: number; ids: Promise<Map<string, string>> } | undefined;

async function read(root: string): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  await Promise.all((await readdir(root).catch(() => [] as string[])).map(async id => {
    const arrival = await briefArrival(id).catch(() => undefined), target = (arrival?.accepted ?? arrival?.started)?.target;
    if (target) ids.set(`${target.source}:${target.session}`, id);
  }));
  return ids;
}

/** One read of the folder for every row asked about together. */
function dispatches(): Promise<Map<string, string>> {
  const root = briefRoot();
  if (!table || table.root !== root || Date.now() - table.at >= FRESH_MS) table = { root, at: Date.now(), ids: read(root) };
  return table.ids;
}

/** The name to show for a conversation a dispatch started, wherever it runs
 * now: the name a person gave it since with `/rename`, else the dispatch's
 * label. Undefined for any other conversation. */
export async function dispatchedName(source: string, session: string): Promise<string | undefined> {
  const id = (await dispatches()).get(`${source}:${session}`);
  if (!id) return undefined;
  // Claude repeats its title rows as it goes, so the last one is near the end.
  const text = source === "claude" ? await transcriptPath("claude", session).then(tail).catch(() => undefined) : undefined;
  return (text === undefined ? undefined : lastCustomTitle(text)) ?? await briefLabel(id);
}

/** For tests. */
export function forgetDispatchedNames(): void { table = undefined; }
