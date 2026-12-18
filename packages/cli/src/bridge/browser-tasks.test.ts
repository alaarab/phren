import { describe, expect, it } from "vitest";
import { browserConfigSchema } from "./browser-host-protocol.js";
import { createBrowserTask, listBrowserTasks } from "./browser-tasks.js";

describe("browser tasks", () => {
  it("dispatches a local worker with the browser brief, on the configured or chosen harness", async () => {
    const sent: Record<string, unknown>[] = [];
    const deps = { config: () => browserConfigSchema.parse({ taskProject: "errands", taskHarness: "codex" }),
      dispatch: async (input: Record<string, unknown>) => { sent.push(input); return { id: "d1", state: "accepted" }; } };
    expect(await createBrowserTask(deps, { task: "Is my library book due this week?" })).toEqual({ ok: true, task: { id: "d1", label: "browser: Is my library book due this week?", harness: "codex", state: "accepted" } });
    await createBrowserTask(deps, { task: "Check the gas bill", harness: "opencode" });
    expect(sent[0]).toMatchObject({ computer: "local", project: "errands", harness: "codex", label: "browser: Is my library book due this week?", notify: false });
    expect(sent[0].prompt).toContain("Task from the owner:\nIs my library book due this week?");
    expect(sent[0].prompt).toContain("phren browser do");
    expect(sent[1]).toMatchObject({ harness: "opencode" });
  });

  it("says what to enable when dispatch is off", async () => {
    await expect(createBrowserTask({ config: () => browserConfigSchema.parse({}) }, { task: "x" })).rejects.toMatchObject({ status: 503, details: { code: "browser-tasks-need-dispatch" } });
  });

  it("lists only browser tasks, newest first, with their answers", () => {
    const receipts = [
      { id: "a", label: "browser: Check the gas bill", harness: "claude", createdAt: "2026-12-01T08:00:00.000Z", state: "accepted",
        returned: { state: "done", at: "2026-12-01T08:03:00.000Z", reply: "The bill is 41.20, due on the 15th." } },
      { id: "b", label: "fix the build", createdAt: "2026-12-01T09:00:00.000Z", state: "accepted" },
      { id: "c", label: "browser: Renew my book", harness: "codex", createdAt: "2026-12-01T10:00:00.000Z", state: "accepted",
        returned: { state: "needs-you", at: "2026-12-01T10:02:00.000Z", question: "The site wants a code sent to your phone." } },
    ];
    expect(listBrowserTasks(receipts, (receipt: { returned?: { state: string } }) => receipt.returned?.state === "done" ? "done" : "needs-owner")).toEqual({ tasks: [
      { id: "c", task: "Renew my book", harness: "codex", createdAt: "2026-12-01T10:00:00.000Z", phase: "needs-owner",
        result: { state: "needs-you", at: "2026-12-01T10:02:00.000Z", question: "The site wants a code sent to your phone." } },
      { id: "a", task: "Check the gas bill", harness: "claude", createdAt: "2026-12-01T08:00:00.000Z", phase: "done",
        result: { state: "done", at: "2026-12-01T08:03:00.000Z", answer: "The bill is 41.20, due on the 15th." } },
    ] });
  });
});
