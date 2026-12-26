import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runOwnerInbox } from "./dispatch-command.js";
import { acceptAdd } from "./owner-inbox-add.js";

const send = vi.hoisted(() => vi.fn(async (_path: string, _body: Record<string, unknown>) => ({ ok: true })));
vi.mock("./client.js", async original => ({ ...await original<object>(), hookRequest: send }));

describe("an item from the command line", () => {
  beforeEach(() => { for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "CODEX_SESSION_ID"]) vi.stubEnv(name, undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });
  const add = (extra: Record<string, unknown>) => acceptAdd({ action: "add", title: "Web server is down", ...extra });

  it("is taken with a title alone, and the sender is warned", () => {
    const { input, warnings } = add({ blocks: true, key: "watch:web" });
    expect(input).toEqual({ action: "add", title: "Web server is down", blocks: true, key: "watch:web" });
    expect(warnings).toEqual([expect.stringMatching(/incomplete.*--recommend.*--action/)]);
  });

  it("says nothing about a complete one", () => {
    const extra = { recommendation: "Look at it.", suggest: { kind: "open", label: "Open", url: "https://example.com/" } };
    expect(add(extra)).toEqual({ input: { action: "add", title: "Web server is down", ...extra }, warnings: [] });
  });

  it("loses only what is unusable", () => {
    const button = (suggest: object, extra: object = {}) => add({ recommendation: "Look.", suggest, ...extra });
    for (const [suggest, extra, why] of [
      [{ kind: "run", label: "Restart" }, {}, /--command/],
      [{ kind: "reply", label: "Yes", text: "Yes." }, {}, /--session/],
      [{ kind: "reply", label: "Yes", text: "Yes.", session: "session-1234" }, { computer: "other" }, /computer/],
      [{ kind: "open", label: "Open", url: "http://example.com" }, {}, /https/],
      [{ kind: "open", label: "A label that is far too long", url: "https://example.com" }, {}, /label/],
    ] as const) {
      const { input, warnings } = button(suggest, extra);
      expect(input).toMatchObject({ title: "Web server is down", recommendation: "Look." });
      expect(input).not.toHaveProperty("suggest"); expect(warnings[0]).toMatch(why);
    }
    const { input, warnings } = add({ title: `Down\n${"x".repeat(600)}`, recommendation: `Two\nlines ${"y".repeat(300)}`, pr: "none", issue: "none", key: "not a key", id: "7", project: "p".repeat(201), command: "ls \u202etxt" });
    expect(input).toEqual({ action: "add", title: expect.stringMatching(/^Down x+$/), recommendation: expect.stringMatching(/^Two lines y+$/) });
    expect(warnings).toHaveLength(9);
    expect(add({ title: "x".repeat(500), issue: "github.com/example/widgets#12" }).input).toMatchObject({ issue: "github.com/example/widgets#12" });
  });

  it("reaches the Hook from a script that gives a title alone", async () => {
    const warned = vi.spyOn(console, "error").mockImplementation(() => {}), printed = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(await runOwnerInbox(["add", "Web server is down", "--blocks"])).toBe(0);
      expect(send).toHaveBeenCalledWith(expect.stringMatching(/^\/v1\/owner-inbox\?/), { action: "add", title: "Web server is down", blocks: true });
      expect(warned.mock.calls.flat().join()).toMatch(/^Warning: .*incomplete/);
    } finally { warned.mockRestore(); printed.mockRestore(); }
  });

  it("still needs a title", () => { expect(() => add({ title: " \n" })).toThrow(); });
});
