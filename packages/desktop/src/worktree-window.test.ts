import { describe, expect, it } from "vitest";
import { removeCheckout, unsaved, whyItStays } from "../ui/changes/worktree-window.js";

const preview = (over = {}) => ({ token: "t", repository: "/repo/wt", path: "wt", branch: "fix/tides", dirty: [] as string[], untracked: 0, submodules: [] as { path: string; unpushedCommits: number }[], sessions: [] as { pane: string; title: string }[], removable: true, ...over });
const busy = (over = {}) => preview({ sessions: [{ pane: "%4", title: "Tides" }], removable: false, reason: "sessions-open", ...over });
const agentOf = (pane: string) => (pane === "%4" ? { target: { session: "s4", pane } } : undefined);

function hook(looks: object[]) {
  const calls: string[] = [], sent: object[] = [];
  return { calls, sent, post: async (route: string, data: object) => {
    calls.push(route.split("/").at(-1)!); sent.push(data);
    return route.endsWith("/preview") ? (looks.length > 1 ? looks.shift()! : looks[0]!) : route.endsWith("/remove") ? { removed: true } : { ok: true };
  } };
}
const run = (shown: object, api: ReturnType<typeof hook>) => removeCheckout({ shown: shown as never, body: { worktree: "w" }, agentOf: agentOf as never, post: api.post as never, wait: async () => {} });

describe("removing a checkout", () => {
  it("says what would be lost, and keeps the checkout for it", () => {
    expect(unsaved(preview({ dirty: ["a"], untracked: 2, submodules: [{ path: "s", unpushedCommits: 1 }] }))).toBe("3 unsaved files and 1 commit in a submodule not pushed");
    expect(whyItStays(busy({ after: "locked" }))).toBe("It is locked in Git.");
    expect(whyItStays(busy())).toBe("");
    expect(whyItStays(preview({ removable: false, reason: "something new" }))).not.toBe("");
  });

  it("ends what runs inside, waits until it is gone, then removes with the newest token", async () => {
    const api = hook([busy(), busy(), preview({ token: "last" })]);
    await run(busy(), api);
    expect(api.calls).toEqual(["preview", "stop", "preview", "preview", "remove"]);
    expect(api.sent[1]).toEqual({ session: "s4" });
    expect(api.sent.at(-1)).toEqual({ worktree: "w", token: "last", expectedRepository: "/repo/wt" });
  });

  it.each([
    ["unsaved work", busy({ dirty: ["a"] }), "1 unsaved file"],
    ["a lock the agent hides", busy({ after: "locked" }), "locked"],
    ["another agent than the one named", busy({ sessions: [{ pane: "%4", title: "Tides" }, { pane: "%5", title: "New" }] }), "changed meanwhile"],
    ["another branch", busy({ branch: "main" }), "changed meanwhile"],
  ])("ends nothing and removes nothing with %s", async (_name, now, reason) => {
    const api = hook([now]);
    await expect(run(busy(), api)).rejects.toThrow(reason);
    expect(api.calls).toEqual(["preview"]);
  });

  it("leaves a terminal that is no agent alone", async () => {
    const shell = busy({ sessions: [{ pane: "%4", title: "Tides" }, { pane: "%9", title: "" }] }), api = hook([shell]);
    await expect(run(shell, api)).rejects.toThrow("A terminal is open in it");
    expect(api.calls).toEqual(["preview"]);
  });

  it("keeps the checkout when the agent saved a file while it ended, or does not end", async () => {
    const late = hook([busy(), preview({ untracked: 1 })]);
    await expect(run(busy(), late)).rejects.toThrow("The agent has ended, the checkout stays.");
    const stuck = hook([busy()]);
    await expect(run(busy(), stuck)).rejects.toThrow("not ended yet");
    for (const api of [late, stuck]) expect(api.calls).not.toContain("remove");
  });
});
