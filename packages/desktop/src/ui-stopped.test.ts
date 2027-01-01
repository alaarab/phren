import { describe, expect, it } from "vitest";
import { markStopped, stopLine, stopWords } from "../ui/shell/stopped.js";

const now = new Date(2027, 0, 1, 14, 0).getTime();
const limit = (...until: [number, number, number, number, number]) => ({ stopped: { reason: "usage-limit", until: new Date(...until).toISOString() } });

describe("an agent that stopped", () => {
  it("turns a finished row with a reason into a stopped one, never one that works or waits", () => {
    const child = (agentStatus: string, stopped?: object) => ({ id: agentStatus, agentStatus, stopped });
    const why = { reason: "server", at: "2027-01-01T08:28:36.825Z" };
    const merged = { computers: [{ overview: { groups: [{ children: [child("idle", why), child("done", why), child("working", why), child("waiting", why), child("idle")] }] } }, {}] };
    markStopped(merged);
    expect(merged.computers[0]!.overview!.groups[0]!.children.map((row) => row.agentStatus)).toEqual(["error", "error", "working", "waiting", "idle"]);
  });

  it("says why in fixed words, with the time a limit ends", () => {
    expect(stopWords({ stopped: { reason: "server" } }, now)).toBe("stopped: server fault");
    expect(stopLine({ stopped: { reason: "sign-in" } })).toBe("Stopped: signed out");
    for (const child of [{}, { stopped: { reason: "other" } }, { stopped: { reason: "a new word" } }]) expect(stopWords(child, now)).toBe("stopped with an error");
    expect(stopWords(limit(2027, 0, 1, 17, 10), now)).toMatch(/^stopped: usage limit, back \d+:10/);
    expect(stopWords(limit(2027, 0, 4, 12, 0), now)).toMatch(/^stopped: usage limit, back \D{2,5} \d+:00/);
    expect(stopWords(limit(2027, 0, 20, 12, 0), now)).toMatch(/^stopped: usage limit, back \D*20\D*$/);
    expect(stopWords(limit(2027, 0, 1, 13, 0), now)).toBe("stopped: usage limit");
  });
});
