import { describe, expect, it, vi } from "vitest";
import { createRun, runAll, runPlan } from "../ui/changes/run-all.js";
import { commitFiles, commitMoves, commitPicks, stagedMatches } from "../ui/changes/git-card.js";

const github = { kind: "github", name: "GitHub" };
const pull = (extra = {}) => ({ number: 7, head: "topic", state: "OPEN", headSha: "abc", checks: "pending", ...extra });
function setup({ status = {}, current = [null, pull()] as (object | null)[], may = true, head = "abc", onPost = (_: string) => {} } = {}) {
  const calls: [string, Record<string, unknown>][] = [];
  let looks = 0;
  const post = async (route: string, body: Record<string, unknown>) => {
    calls.push([route, body]); onPost(route);
    if (route.endsWith("/status")) return { repository: "/w", branch: "topic", defaultBranch: "main", upstream: null, ahead: 1, ...status };
    if (route.endsWith("/log")) return { commits: [{ sha: head }] };
    if (route.endsWith("/pulls")) return { available: true, repository: "/w", remote: "r", host: github, current: current[Math.min(looks++, current.length - 1)] };
    return { ok: true, url: "https://github.com/x/y/pull/7" };
  };
  const arm = vi.fn(), commit = vi.fn(async () => ({ ok: true, short: "b4f28d1", sha: "abc" }));
  const run = createRun({ commit: true, host: github });
  const go = ({ run: other, ...extra }: Record<string, unknown> = {}) => runAll((other ?? run) as typeof run, { post, commit, repository: "/w", branch: "topic", head: "abc", mayMerge: async () => may, arm, stopped: () => false, changed: () => {}, wait: async () => {}, ...extra });
  const routes = () => calls.map(([route]) => route.replace("/v1/git/", "")).filter(route => route !== "log");
  const states = () => run.steps.map(s => s.state);
  return { run, go, routes, states, arm, commit, calls };
}

describe("all steps in one go", () => {
  it("commits, pushes, opens and leaves the merge to the checks", async () => {
    const t = setup();
    await t.go();
    expect(t.routes()).toEqual(["status", "push", "pulls", "pr", "pulls"]);
    expect(t.states()).toEqual(["done", "done", "done", "waiting"]);
    expect(t.arm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pull: expect.objectContaining({ headSha: "abc" }) }));
    expect(t.calls.filter(([r]) => r.endsWith("/push") || r.endsWith("/pr")).every(([, b]) => b.expectedRepository === "/w" && b.expectedBranch === "topic" && b.expectedHead === "abc")).toBe(true);
  });
  it("never merges without the project's yes", async () => {
    const t = setup({ may: false, current: [pull({ checks: "passing", mergeState: "CLEAN" })] });
    await t.go();
    expect(t.arm).not.toHaveBeenCalled();
    expect(t.states()[3]).toBe("skipped");
    expect(t.run.note).toContain("Merging stays with you");
  });
  it("waits for the host to show the pushed commit, and never merges another", async () => {
    const before = pull({ headSha: "old", checks: "passing", mergeState: "CLEAN" });
    const late = setup({ current: [before, before, pull()] });
    await late.go();
    expect(late.arm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pull: expect.objectContaining({ headSha: "abc" }) }));
    const never = setup({ current: [before] });
    await never.go();
    expect(never.arm).not.toHaveBeenCalled();
    expect(never.run.note).toContain("does not show this commit yet");
  });
  it("publishes nothing when the agent committed in between", async () => {
    const t = setup({ head: "agents" });
    await t.go();
    expect(t.routes()).toEqual(["status"]);
    expect(t.run).toMatchObject({ ended: "failed", note: expect.stringContaining("Another commit was added") });
    const plain = setup({ head: "agents" });
    await plain.go({ commit: null });
    expect(plain.routes()).toEqual(["status"]);
  });
  it("does not call a step undone when its answer was lost", async () => {
    const t = setup({ onPost: route => { if (route.endsWith("/push")) throw new TypeError("fetch failed"); } });
    await t.go();
    expect(t.run.steps[1]).toMatchObject({ state: "failed", text: "No answer" });
    expect(t.run.note).toContain("may have happened");
  });
  it("does not take missing checks for green", async () => {
    const t = setup({ current: [pull({ checks: "", mergeState: "CLEAN" })] });
    await t.go();
    expect(t.arm).not.toHaveBeenCalled();
    expect(t.run.note).toContain("No checks have run");
  });
  it.each([["failing", { checks: "failing" }], ["a draft", { draft: true }], ["conflicts", { mergeState: "DIRTY", checks: "passing" }]])("refuses to merge: %s", async (_, extra) => {
    const t = setup({ current: [pull(extra)] });
    await t.go();
    expect(t.arm).not.toHaveBeenCalled();
    expect(t.run.ended).toBe("failed");
  });
  it.each([["commit", "commit", []], ["push", "push", ["status", "push"]], ["open", "pr", ["status", "push", "pulls", "pr"]]])("a stop during %s finishes it and goes no further", async (_, at, routes) => {
    let halt = () => {};
    const t = setup({ onPost: route => { if (route.endsWith("/" + at)) halt(); } });
    halt = () => { t.run.stop = true; };
    if (at === "commit") t.commit.mockImplementation(async () => { halt(); return { ok: true, short: "b4f28d1", sha: "abc" }; });
    await t.go();
    expect(t.routes()).toEqual(routes);
    expect(t.run.ended).toBe("stopped");
    expect(t.states().filter(s => s === "done").length).toBe(at === "commit" ? 1 : at === "push" ? 2 : 3);
    expect(t.states()).not.toContain("busy");
  });
  it("says what it will do and where it goes before it starts", () => {
    const plan = { commit: true, branch: "topic", target: "main", host: github };
    expect(runPlan({ ...plan, may: true })).toEqual([["Commit", "on topic"], ["Push", "topic"], ["Open pull request", "into main"], ["Merge", "into main, when checks pass"]]);
    expect(runPlan({ ...plan, commit: false, may: false }).map(row => row[1])).toEqual(["topic", "into main", "stays with you"]);
  });
  it("says why it stopped and goes on without repeating the commit", async () => {
    const t = setup();
    t.run.stop = true;
    await t.go();
    expect(t.run).toMatchObject({ ended: "stopped", more: true, note: "You stopped it here. The commit is on this computer; nothing was pushed." });
    const again = setup();
    const rest = createRun({ commit: false, host: github, done: t.run.steps.filter(s => s.state === "done") });
    await again.go({ run: rest, commit: null });
    expect(again.commit).not.toHaveBeenCalled();
    expect(rest.steps.map(s => s.state)).toEqual(["done", "done", "done", "waiting"]);
    const gone = setup();
    await gone.go({ stopped: () => true });
    expect(gone.run.note).toContain("this panel was closed or switched");
  });
  it.each(["status", "log"])("a stop while the %s is read pushes nothing, and the run can go on", async (at) => {
    let halt = () => {};
    const t = setup({ onPost: route => { if (route.endsWith("/" + at)) halt(); } });
    halt = () => { t.run.stop = true; };
    await t.go({ head: "before the commit" });
    expect(t.routes()).toEqual(["status"]);
    expect(t.run).toMatchObject({ ended: "stopped", more: true, head: "abc", note: "You stopped it here. Nothing was pushed." });
  });
  it("remembers the commit it made when stopped right after it", async () => {
    const t = setup();
    t.run.stop = true;
    await t.go({ head: "before the commit" });
    expect(t.run.head).toBe("abc");
  });
  it("leaves a request into another branch alone", async () => {
    const t = setup({ current: [pull({ base: "release", checks: "passing", mergeState: "CLEAN" })] });
    await t.go({ target: "main" });
    expect(t.arm).not.toHaveBeenCalled();
    expect(t.run.note).toContain("goes into release, not main");
  });
  it("stops when the checkout moved, and before the main branch", async () => {
    const moved = setup({ status: { branch: "other" } });
    await moved.go();
    expect(moved.routes()).toEqual(["status"]);
    const main = setup({ status: { branch: "main" } });
    await main.go({ branch: "main" });
    expect(main.routes()).toEqual(["status"]);
    expect(main.run.note).toContain("Push it yourself");
  });
  it("keeps what is done when a step fails", async () => {
    const t = setup({ onPost: route => { if (route.endsWith("/push")) throw Object.assign(new Error("The remote refused it"), { status: 409 }); } });
    await t.go();
    expect(t.states()).toEqual(["done", "failed", "", ""]);
    expect(t.run).toMatchObject({ ended: "failed", note: "The remote refused it" });
  });
  it("uses the request that is already open", async () => {
    const t = setup({ status: { upstream: "origin/topic", ahead: 0 }, current: [pull()] });
    await t.go();
    expect(t.routes()).toEqual(["status", "pulls"]);
  });
});

describe("what a commit holds", () => {
  const file = (path: string, staged = false) => ({ path, staged, status: "M" });
  it("takes the staged files, or all when nothing is staged", () => {
    expect(commitPicks({ files: [file("a"), file("b")] })).toEqual(["a", "b"]);
    expect(commitPicks({ files: [file("a", true), file("a"), file("b")] })).toEqual(["a"]);
  });
  it("moves only what differs and keeps a chosen part", () => {
    const status = { files: [file("a", true), file("a"), file("b"), file("c", true)] };
    expect(commitFiles(status).map(row => row.part)).toEqual([true, false, false]);
    expect(commitMoves(status, ["a", "b"])).toEqual({ stage: [file("b")], unstage: ["c"] });
  });
  it("notices a file that was not ticked", () => {
    expect(stagedMatches({ files: [file("new/x", true)] }, ["new/"])).toBe(true);
    expect(stagedMatches({ files: [file("new.txt", true)] }, ["new/"])).toBe(false);
  });
});
