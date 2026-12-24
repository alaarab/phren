import { execFileSync } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { announcedNextStep, awaitedInReply, checkoutRoot, recentUncommitted, sharedCheckout, uncommittedFiles, unfinishedTurn, waitingOn, UNKNOWN } from "./worker-unfinished.js";

describe("a turn that ended mid-task", () => {
  it("reads a closing sentence that announces a next step", () => {
    for (const reply of ["The worktree lacks node_modules. Let me install dependencies.", "I'll run the suite next.", "Now let me check the tests:",
      "Okay, now I need to rebuild.", "Found it.\n\n**Now running the bridge suite.**", "- Next, I'm going to open the PR.", "Let's fix the lint errors."]) {
      expect(announcedNextStep(reply), reply).toBeTruthy();
    }
    for (const reply of ["PR #12 is open. Tests pass.", "Let me know if you want changes.", "Done. I fixed the lint errors.",
      "Now the tests pass.", "Summary:\n- Let me install dependencies was the old step\n- Tests pass.", "", undefined]) {
      expect(announcedNextStep(reply), String(reply)).toBeUndefined();
    }
    expect(announcedNextStep("The worktree lacks node_modules. Let me install dependencies.")).toBe("Let me install dependencies.");
  });

  // Review of #283: each of these finished replies read as "Stopped mid-task",
  // so the pane stayed open and the dispatcher was told the worker needs it.
  it.each([
    "All done. PR #12 is open.\n\nI'll leave the merge to you.",
    "Done. I'll wait for your review.",
    "I'll stop here.",
    "I'll be around if anything else comes up.",
    "Now passing: 42 tests.",
    "Now everything passes.",
    "Now nothing is left.",
    "I\u2019ll hand it back to you.",
    "Here is the change:\n```\nlet me = 1;\n```",
  ])("reads a finished reply as finished: %s", reply => {
    expect(announcedNextStep(reply)).toBeUndefined();
  });

  // ios-fast-voice2 (2026-10-01): a reply waiting on its own job read as done.
  it.each([
    ["There's one conflict. I'll push once it passes. Thanks.", "I'll push once it passes."],
    ["Two commits are ready. Now waiting on the MacBook rerun.", "Now waiting on the MacBook rerun."],
    ["Now I wait for CI.", "Now I wait for CI."],
    ["Pushed the branch. I will check back once the build finishes.", "I will check back once the build finishes."],
    ["Tests pass. Let's merge once CI is green.", "Let's merge once CI is green."],
    ["- Waiting for the simulator run", "Waiting for the simulator run"],
    ["The branch is pushed. I'm now awaiting the build slot.", "I'm now awaiting the build slot."],
    // phren-perf-loop-2 (2026-12-10): returned done with a CI watch running.
    ["The brief says to stop on this, so I'll merge #1048 and #1050 once their CI is green, reinstall the Mini, and write the round 3 note. Then I'll stop the loop.",
      "The brief says to stop on this, so I'll merge #1048 and #1050 once their CI is green, reinstall the Mini, and write the round 3 note."],
    ["I'll tag the release after these checks finish.", "I'll tag the release after these checks finish."],
  ])("reads a reply that waits on work still to finish: %s", (reply, sentence) => {
    expect(awaitedInReply(reply)).toBe(sentence);
  });

  it.each([
    "Done. I'll wait for your review.",
    "I'll be around if anything else comes up.",
    "Nothing left to wait for.",
    "While waiting for the build I fixed the lint errors.",
    "After the rebase, all tests pass.",
    "PR #4 is open, now awaiting review.",
    "The handler awaits the flush before it answers.",
    "Let me know once you've tried it.",
    "Waiting on CI earlier.\n\nAll green now. PR #4 is open.",
  ])("reads a finished reply as no wait: %s", reply => {
    expect(awaitedInReply(reply)).toBeUndefined();
  });

  it("reads a next step anywhere in the closing paragraph's prose", () => {
    expect(announcedNextStep("There's one conflict. I'll resolve it on the follow-up branch. Now waiting on the rerun.")).toBe("I'll resolve it on the follow-up branch.");
    expect(announcedNextStep("I'll fix the parser next.\n\nPR #3 is open.")).toBeUndefined();
  });

  it.each([
    ["The worktree lacks node_modules. Let me install dependencies.", "Let me install dependencies."],
    ["Let me run the suite.", "Let me run the suite."],
    ["Let me run:\n```\npnpm install\n```", "Let me run:"],
    ["Let me run:\n\n```sh\npnpm install\npnpm test\n```\n", "Let me run:"],
    ["Now running the bridge suite.", "Now running the bridge suite."],
    ["I\u2019ll fix the failing test next.", "I'll fix the failing test next."],
    ["I need to rebuild first.", "I need to rebuild first."],
  ])("reads a reply that announces a next step: %s", (reply, step) => {
    expect(announcedNextStep(reply)).toBe(step);
  });

  it("names a waiting reply as a wait, never an unfinished turn", async () => {
    expect(await unfinishedTurn({ reply: "PR #9 is up. Waiting on CI." })).toEqual({ waiting: "Waiting on CI." });
    expect(await unfinishedTurn({ reply: "Waiting on CI for #940." })).toEqual({ waiting: "Waiting on CI for #940." });
    expect(await unfinishedTurn({ reply: "There's one conflict. I'll push once it passes." })).toEqual({ waiting: "I'll push once it passes." });
    // A turn that stopped mid-task is still unfinished, wait or no wait.
    expect(await unfinishedTurn({ reply: "The worktree lacks node_modules. Let me install dependencies." })).toEqual({ unfinished: "Stopped mid-task: Let me install dependencies." });
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, async () => 4)).toEqual({ unfinished: "Stopped with 4 uncommitted files and no PR." });
  });

  it.each([
    ["The build is queued. I'm now waiting for the build slot.", "I'm now waiting for the build slot."],
    ["Pushed. I am now awaiting for the second run.", "I am now awaiting for the second run."],
    ["The second agent will message me when it is done. Then I'll test.", "The second agent will message me when it is done."],
    ["R2 will message me when it is done. Then I'll test.", "R2 will message me when it is done."],
  ])("reads a wait, not a step it stopped before: %s", async (reply, waiting) => {
    expect(await unfinishedTurn({ reply })).toEqual({ waiting });
  });

  it.each([
    ["The build is done. Then I'll test.", "Then I'll test."],
    ["R2 will message me when it is done. I'll test the parser.", "I'll test the parser."],
    ["R2 will message me when it is done. Then I'll test. Let me install dependencies.", "Let me install dependencies."],
    ["I'm now rebuilding the index.", "I'm now rebuilding the index."],
  ])("still reads a worker that stopped mid-task: %s", async (reply, step) => {
    expect(await unfinishedTurn({ reply })).toEqual({ unfinished: `Stopped mid-task: ${step}` });
  });

  it.each([
    ["Now waiting on CI.", "ci"],
    ["Waiting on CI for #940.", "ci"],
    ["Let's merge once CI is green.", "ci"],
    ["Waiting for the pipeline to finish.", "ci"],
    ["I'll push once PR #12's checks finish.", "ci"],
    ["I'll merge #1048 and #1050 once their CI is green.", "ci"],
    ["Now waiting on the MacBook rerun.", "other"],
    ["I'll push once it passes.", "other"],
    ["Waiting on the queue.", "queue"],
    ["Waiting for my turn on the slot.", "queue"],
    ["Waiting on another agent to free up.", "queue"],
    ["Waiting for the lock.", "queue"],
    ["Waiting on a background task.", "background"],
    ["Waiting on the dev server to come up.", "background"],
    ["Downloading the SDK; waiting on that.", "background"],
    ["Waiting on the subagent.", "background"],
    ["I'll wait for the results to arrive.", "other"],
  ])("reads %s as waiting on %s", (sentence, kind) => {
    expect(waitingOn(sentence)).toBe(kind);
  });
  it("reads the category once, CI before queue before background", () => {
    // One word: both a CI run and a queue named, CI wins.
    expect(waitingOn("Waiting on CI so the queue frees up.")).toBe("ci");
    expect(waitingOn("Waiting for the slot while the background task holds it.")).toBe("queue");
  });

  it("counts uncommitted work only when no PR was reported or named", async () => {
    const uncommitted = async () => 3;
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, uncommitted)).toEqual({ unfinished: "Stopped with 3 uncommitted files and no PR." });
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w", prs: [{ url: "https://github.com/o/r/pull/1" }] }, uncommitted)).toEqual({});
    expect(await unfinishedTurn({ reply: "Opened https://github.com/o/r/pull/7.", directory: "/w" }, uncommitted)).toEqual({});
    expect(await unfinishedTurn({ reply: "PR #7 is up.", directory: "/w" }, uncommitted)).toEqual({});
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, async () => 0)).toEqual({});
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, async () => undefined)).toEqual({});
    expect(await unfinishedTurn({ reply: "Done." }, uncommitted)).toEqual({});
  });

  // A git status that timed out on a loaded Mini read as clean, so the turn was
  // done and its pane closed with the work uncommitted.
  it("reports a checkout git could not read as unchecked, never as clean", async () => {
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, async () => UNKNOWN)).toEqual({ unchecked: true });
    expect(await unfinishedTurn({ reply: "Done.", directory: "/w" }, async () => { throw new Error("slow disk"); })).toEqual({ unchecked: true });
    // An announced step still wins.
    expect(await unfinishedTurn({ reply: "Let me commit.", directory: "/w" }, async () => UNKNOWN)).toEqual({ unfinished: "Stopped mid-task: Let me commit." });
  });

  it("keeps a checkout read for a minute, but never an unknown one", async () => {
    const read = vi.fn(async (_directory: string) => 2 as number | typeof UNKNOWN);
    expect(await recentUncommitted("/cache/a", 0, read)).toBe(2);
    expect(await recentUncommitted("/cache/a", 59_999, read)).toBe(2);
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue(UNKNOWN);
    expect(await recentUncommitted("/cache/a", 60_000, read)).toBe(UNKNOWN);
    // The unknown read is dropped: the next poll asks git again.
    read.mockResolvedValue(5);
    expect(await recentUncommitted("/cache/a", 60_001, read)).toBe(5);
    expect(read).toHaveBeenCalledTimes(3);
    read.mockRejectedValueOnce(new Error("spawn failed"));
    expect(await recentUncommitted("/cache/b", 0, read)).toBe(UNKNOWN);
  });

  describe("in a real checkout", () => {
    let repo: string | undefined;
    afterEach(async () => { if (repo) await rm(repo, { recursive: true, force: true }); repo = undefined; });
    it("ignores a moved submodule pointer but counts edits inside it", async () => {
      repo = await mkdtemp(path.join(tmpdir(), "phren-pointer-"));
      const git = (...args: string[]) => execFileSync("git", ["-C", repo!, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
      git("init", "-q");
      git("init", "-q", "vendor");
      const file = path.join(repo, "vendor/a");
      await writeFile(file, "initial");
      git("-C", "vendor", "add", ".");
      git("-C", "vendor", "commit", "-qm", "initial");
      git("add", "vendor");
      git("commit", "-qm", "pin");
      git("-C", "vendor", "commit", "--allow-empty", "-qm", "move");
      expect(await uncommittedFiles(repo)).toBe(0);
      await writeFile(file, "edited");
      expect(await uncommittedFiles(repo)).toBe(1);
    });

    it("counts tracked changes, staged or not, and leaves untracked files out", async () => {
      repo = await mkdtemp(path.join(tmpdir(), "phren-unfinished-"));
      const git = (...args: string[]) => execFileSync("git", ["-C", repo!, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
      git("init", "-q");
      await writeFile(path.join(repo, "a.txt"), "a"); await writeFile(path.join(repo, "b.txt"), "b");
      git("add", "."); git("commit", "-qm", "init");
      expect(await uncommittedFiles(repo)).toBe(0);
      await writeFile(path.join(repo, "a.txt"), "changed"); await writeFile(path.join(repo, "scratch.txt"), "owner's");
      git("mv", "b.txt", "c.txt");
      expect(await uncommittedFiles(repo)).toBe(2);
      await utimes(path.join(repo, "a.txt"), 1, 1);
      expect(await uncommittedFiles(repo, 3000, 2000)).toBe(1);
      await writeFile(path.join(repo, "a.txt"), "worker edit");
      expect(await uncommittedFiles(repo, 3000, 2000)).toBe(2);
      expect(await uncommittedFiles(path.join(repo, "missing"))).toBeUndefined();
      expect(await uncommittedFiles("relative")).toBeUndefined();
      // Git that does not answer in time is unknown, not clean. A shim that
      // sleeps stands in for slow git: a 1 ms timeout lost the race on Linux.
      // Not on Windows: execFile runs only a real git.exe there, so a script
      // can't stand in, and the timeout path is the same on every platform.
      if (process.platform !== "win32") {
        const shim = await mkdtemp(path.join(tmpdir(), "phren-slow-git-"));
        const pathBefore = process.env.PATH;
        try {
          await writeFile(path.join(shim, "git"), "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 });
          process.env.PATH = `${shim}${path.delimiter}${pathBefore ?? ""}`;
          expect(await uncommittedFiles(repo, 200)).toBe(UNKNOWN);
        } finally { process.env.PATH = pathBefore; await rm(shim, { recursive: true, force: true }); }
      }
      const outside = await mkdtemp(path.join(tmpdir(), "phren-not-repo-"));
      try { expect(await uncommittedFiles(outside)).toBeUndefined(); } finally { await rm(outside, { recursive: true, force: true }); }
    });

    it("tells a checkout another pane works in from the worker's own worktree", async () => {
      repo = await mkdtemp(path.join(tmpdir(), "phren-shared-"));
      const git = (...args: string[]) => execFileSync("git", ["-C", repo!, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore" });
      git("init", "-q"); await writeFile(path.join(repo, "a.txt"), "a"); git("add", "."); git("commit", "-qm", "init");
      const worktree = path.join(repo, ".worktrees", "w1");
      git("worktree", "add", "-q", worktree);
      expect(await checkoutRoot(path.join(repo, "src"))).toBe(repo);
      expect(await checkoutRoot(worktree)).toBe(worktree);
      // The owner's pane in the main checkout shares it; the worker's worktree is its own.
      expect(await sharedCheckout(repo, [path.join(repo, "packages")])).toBe(true);
      expect(await sharedCheckout(worktree, [repo, "/elsewhere", undefined, "relative"])).toBe(false);
      expect(await sharedCheckout(repo, [worktree])).toBe(false);
    });
  });
});
