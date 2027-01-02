import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { paneAccountKey, recordPaneAccount } from "./pane-accounts.js";
import { AgentHooks } from "./agent-hooks.js";
import { rpc, validateTarget } from "./herdr.js";
import { assertComposerReady, codexModelStatus, MODEL_BUSY, ModelSwitcher, refuseWorkingSlash, SLASH_BUSY } from "./model-switch.js";
import { codexModels, ModelCatalog } from "./models.js";
import type { Target } from "./protocol.js";
import { codexServers, type CodexServerEntry } from "./codex-servers.js";

vi.mock("./herdr.js", async original => ({ ...await original<typeof import("./herdr.js")>(), rpc: vi.fn(), validateTarget: vi.fn() }));
const target: Target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex", session: "fixture-session" };
const astra = { id: "gpt-6-astra", name: "GPT-6-Astra", defaultReasoningEffort: "medium", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] };

describe("model switch route transaction", () => {
  let switcher: ModelSwitcher, hooks: AgentHooks, stage: string, highlight: number;
  let missing: boolean, stuck: boolean, status: string, wrongFooter: boolean, draft: boolean, quick: boolean, missingEffort: boolean;
  let effortReply: string | undefined;
  // A whole pane screen for a Claude case, in place of the staged ones below.
  let screen: (() => string) | undefined;
  const sent = () => vi.mocked(rpc).mock.calls.filter(call => call[1] !== "agent.read").map(call => [call[1], call[2]]);
  beforeEach(() => {
    hooks = new AgentHooks();
    switcher = new ModelSwitcher(hooks, new ModelCatalog(async () => [astra], async () => [{ id: "claude-opus-5-5", name: "Opus 5.5" }]), 20);
    stage = "idle"; highlight = 0; missing = false; stuck = false; wrongFooter = false; draft = false; status = "idle"; quick = false; missingEffort = false;
    effortReply = undefined; screen = undefined;
    vi.mocked(validateTarget).mockReset().mockImplementation(async () => ({ terminal_id: "t1", agent_status: status }));
    vi.mocked(rpc).mockReset().mockImplementation(async (_server, method, params) => {
      if (method === "agent.prompt") {
        const text = String(params?.text);
        stage = text.startsWith("/effort") ? "claude-effort" : text.includes("opus") ? "claude" : quick ? "quick" : "model";
        return {};
      }
      if (method === "agent.send_keys") {
        for (const key of params?.keys as string[]) {
          if (key === "escape") stage = stage === "effort" ? "model" : "idle";
          if (key === "enter") { stage = stage === "quick" ? "model" : stage === "model" ? "effort" : "done"; highlight = 0; }
          if (!stuck && key === "down") highlight++;
          if (!stuck && key === "up") highlight--;
        }
        return {};
      }
      if (method === "agent.read") {
        if (screen) return { read: { text: screen() } };
        const labels = stage === "quick" ? ["Auto", "All models"] : stage === "model" ? ["GPT-5.6-Sol", missing ? "GPT-Other" : "GPT-6-Astra (current)"] : ["Low", missingEffort ? "Minimal" : "Medium (default)", "High", "Extra high"];
        const text = ["quick", "model", "effort"].includes(stage)
          ? `${stage === "effort" ? "Select Reasoning Level for GPT-6-Astra" : "Select Model"}\n\n${labels.map((label, i) => `${i === highlight ? "›" : " "} ${i + 1}. ${label}  Description`).join("\n")}\nPress enter to confirm or esc to go back`
          // An older effort reply sits above this switch's model line.
          : stage === "claude" ? "  ⎿  Set effort level to low (this session only): Quick\n> /model opus\n  ⎿  Set model to Opus 5.5\n❯\n"
          : stage === "claude-effort" ? `  ⎿  Set effort level to low (this session only): Quick\n> /model opus\n  ⎿  Set model to Opus 5.5\n> /effort\n${effortReply === undefined ? "" : `  ⎿  ${effortReply}\n`}❯\n`
          : `›${draft ? " unfinished draft" : ""}\n${stage === "done" && !wrongFooter ? "gpt-6-astra" : "gpt-5.6-sol"} medium · 100% left`;
        return { read: { text } };
      }
      throw Error(`Unexpected ${method}`);
    });
  });

  it("holds a Hook-run Codex pane's model and effort for its next turn, typing nothing, even while it works", async () => {
    status = "working";
    const entry = { id: "0123456789ab" } as CodexServerEntry;
    const forTarget = vi.spyOn(codexServers, "forTarget").mockReturnValue(entry);
    const setNextTurn = vi.spyOn(codexServers, "setNextTurn").mockImplementation(() => {});
    try {
      expect(await switcher.switch(target, { model: astra.id, effort: "high" }))
        .toEqual({ ok: true, model: astra.id, name: astra.name, effort: "high", applies: "next-turn" });
      expect(setNextTurn).toHaveBeenCalledWith(entry, astra.id, "high");
      expect(sent()).toEqual([]);
      await expect(switcher.switch(target, { model: astra.id, effort: "max" })).rejects.toThrow("reasoning effort");
    } finally { forTarget.mockRestore(); setNextTurn.mockRestore(); }
  });

  it.each([undefined, "xhigh"])("walks both menus and verifies the status line with effort %s", async effort => {
    expect(await switcher.switch(target, { model: astra.id, effort })).toEqual({ ok: true, model: astra.id, name: astra.name, effort: effort ?? "medium" });
    expect(sent()).toEqual([
      ["agent.prompt", { target: target.pane, text: "/model" }],
      ["agent.send_keys", { target: target.pane, keys: ["down"] }],
      ["agent.send_keys", { target: target.pane, keys: ["enter"] }],
      ["agent.send_keys", { target: target.pane, keys: Array(effort ? 3 : 1).fill("down") }],
      ["agent.send_keys", { target: target.pane, keys: ["enter"] }],
    ]);
    expect(hooks.menuOpen(target)).toBe(false);
  });
  it("refuses a working pane without typing anything", async () => {
    status = "working";
    await expect(switcher.switch(target, { model: astra.id })).rejects.toMatchObject({ status: 409, message: MODEL_BUSY });
    expect(sent()).toEqual([]);
  });
  it("does not offer an automatic retry if work starts after opening the menu", async () => {
    const original = vi.mocked(rpc).getMockImplementation()!;
    vi.mocked(rpc).mockImplementation(async (...args) => {
      const value = await original(...args);
      if (args[1] === "agent.prompt") status = "working";
      return value;
    });
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("result is unconfirmed");
    expect(sent()).toEqual([["agent.prompt", { target: target.pane, text: "/model" }]]);
  });
  it.each([["/model gpt-6-astra", MODEL_BUSY], [" /model", MODEL_BUSY], ["\n/permissions", SLASH_BUSY], ["/compact", SLASH_BUSY],
    ["/yolo", SLASH_BUSY], ["/models", SLASH_BUSY]])("rejects busy slash input %j before delivery", (text, message) => {
    expect(() => refuseWorkingSlash({ agent_status: "working" }, text)).toThrow(message);
    expect(() => refuseWorkingSlash({ agent_status: "idle" }, text)).not.toThrow();
    expect(() => refuseWorkingSlash({ agent_status: "working" }, "Continue with the tests")).not.toThrow();
  });
  it("escapes a missing model row without confirming it", async () => {
    missing = true;
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("row is missing");
    expect(sent().map(call => call[1])).toEqual([{ target: target.pane, text: "/model" }, { target: target.pane, keys: ["escape"] }]);
    expect(stage).toBe("idle");
  });
  it("escapes when cursor movement cannot be verified", async () => {
    stuck = true;
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("verify the terminal selection");
    expect(sent().some(call => JSON.stringify(call).includes('"enter"'))).toBe(false);
    expect(stage).toBe("idle");
  });
  it("walks the quick menu's All models row before the chosen display name", async () => {
    quick = true;
    await expect(switcher.switch(target, { model: astra.id })).resolves.toMatchObject({ ok: true, model: astra.id });
    expect(sent().filter(call => JSON.stringify(call).includes('"enter"'))).toHaveLength(3);
  });
  it("escapes both nested menus if the effort row is missing", async () => {
    missingEffort = true;
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("effort row");
    expect(sent().filter(call => JSON.stringify(call).includes('"escape"'))).toHaveLength(2);
    expect(stage).toBe("idle");
  });
  it("does not claim success from an unchanged footer", async () => {
    wrongFooter = true;
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("status line");
  });
  it("preserves an existing draft", async () => {
    draft = true;
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("unsent text");
    expect(sent()).toEqual([]);
  });
  it("checks the validated Claude pane's own model catalogue", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "phren-model-switch-"));
    try {
      vi.stubEnv("HOME", home); vi.stubEnv("CLAUDE_CONFIG_DIR", ""); vi.stubEnv("PHREN_BRIDGE_HOME", path.join(home, "bridge"));
      const dir = path.join(home, ".claude-work");
      await mkdir(dir);
      await writeFile(path.join(dir, ".claude.json"), "{}");
      const work = { ...target, pane: "w1:p2", source: "claude" as const };
      recordPaneAccount(paneAccountKey(work.server, work.pane), "work", "t1");
      const catalog = new ModelCatalog(undefined, async config => config === dir
        ? [{ id: "claude-opus-5-5", name: "Opus 5.5" }] : [{ id: "claude-sonnet-5", name: "Sonnet 5" }]);
      const transaction = new ModelSwitcher(hooks, catalog, 20);
      const request = { model: "claude-opus-5-5" };
      await expect(transaction.switch({ ...target, source: "claude" }, request)).rejects.toMatchObject({ status: 422 });
      expect(sent()).toEqual([]);
      await expect(transaction.switch(work, request)).resolves.toMatchObject({ ok: true, model: request.model });
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("sends Claude's alias once and verifies its confirmation", async () => {
    expect(await switcher.switch({ ...target, source: "claude" }, { model: "opus" })).toEqual({ ok: true, model: "claude-opus-5-5", name: "Opus 5.5" });
    expect(sent()).toEqual([["agent.prompt", { target: target.pane, text: "/model opus" }]]);
  });
  // Claude Code 2.1.326's screens, as read from a live pane.
  const rule = "──────────", composer = `${rule}\n❯\n${rule}\n  ⏵⏵ auto mode on (shift+tab to cycle)`;
  const question = ["▔▔▔▔▔▔▔▔▔▔", "   Switch model?", "   Your next response will be slower and use more tokens",
    "   This conversation is cached for the current model. Switching to Opus 5.5 means the full history gets", "   re-read.",
    "   ❯ 1. Yes, switch to Opus 5.5", "     2. No, go back", "   Enter to confirm · Esc to cancel"].join("\n");
  const claude = { ...target, source: "claude" as const };
  it("answers Claude's question about the conversation cache, then verifies the switch", async () => {
    // An earlier switch to the same model is still on screen while Claude asks.
    const earlier = "● ok\n❯ /model opus\n  ⎿  Set model to Opus 5.5\n❯ /model fable\n  ⎿  Set model to Fable 5.2";
    screen = () => stage === "idle" ? `${earlier}\n${composer}`
      : stage === "claude" ? `${earlier.slice(5)}\n${question}`
      : `${earlier.slice(5)}\n❯ /model opus\n  ⎿  Set model to Opus 5.5 and saved as your default for new sessions\n${composer}`;
    expect(await switcher.switch(claude, { model: "opus" })).toEqual({ ok: true, model: "claude-opus-5-5", name: "Opus 5.5" });
    expect(sent()).toEqual([["agent.prompt", { target: target.pane, text: "/model opus" }], ["agent.send_keys", { target: target.pane, keys: ["enter"] }]]);
  });
  it("says so when Claude keeps its model", async () => {
    const kept = "❯ /model opus\n  ⎿  Kept model as Fable 5.2";
    screen = () => stage === "claude" ? `${kept}\n${kept}\n${composer}` : `● ok\n${kept}\n${composer}`;
    await expect(switcher.switch(claude, { model: "opus" })).rejects.toThrow("Claude kept Fable 5.2");
  });
  it("removes its own command when Claude never took it, and reads no earlier reply as the answer", async () => {
    const kept = "❯ /model opus\n  ⎿  Kept model as Fable 5.2";
    // The typed command stays in the composer; its completion menu scrolls the screen.
    screen = () => sent().length ? `${kept}\n${rule}\n❯ /model opus\n${rule}\n  /model  Set the AI model` : `● ok\n${kept}\n${composer}`;
    await expect(switcher.switch(claude, { model: "opus" })).rejects.toThrow("Could not verify Claude's model confirmation");
    expect(sent().slice(1).map(call => (call[1] as { keys: string[] }).keys)).toEqual([["escape"], ["ctrl+u"]]);
  });
  it("sets Claude's effort with /effort after the model and ignores an older reply", async () => {
    effortReply = "Set effort level to high (saved as your default for new sessions): Comprehensive implementation";
    expect(await switcher.switch({ ...target, source: "claude" }, { model: "opus", effort: "high" }))
      .toEqual({ ok: true, model: "claude-opus-5-5", name: "Opus 5.5", effort: "high" });
    expect(sent()).toEqual([
      ["agent.prompt", { target: target.pane, text: "/model opus" }],
      ["agent.prompt", { target: target.pane, text: "/effort high" }],
    ]);
  });
  it("reports the level Claude's effort cap chose", async () => {
    effortReply = "Effort 'max' exceeds the cap for claude-opus-5-5 set by your settings or organization; set to 'high' instead (this session only): Comprehensive";
    await expect(switcher.switch({ ...target, source: "claude" }, { model: "opus", effort: "max" })).resolves.toMatchObject({ effort: "high" });
  });
  it.each([
    ["CLAUDE_CODE_EFFORT_LEVEL=low overrides this session, clear it and high takes over", "overrides"],
    ["Invalid argument: high. Valid options are: low, medium, auto", "did not set the effort"],
  ])("fails when Claude answers %s", async (reply, message) => {
    effortReply = reply;
    await expect(switcher.switch({ ...target, source: "claude" }, { model: "opus", effort: "high" })).rejects.toThrow(message);
  });
  it("does not confirm Claude's effort without a reply", async () => {
    await expect(switcher.switch({ ...target, source: "claude" }, { model: "opus", effort: "high" })).rejects.toThrow("effort confirmation");
  });
  it("refuses a Claude effort the catalogue does not list before typing", async () => {
    switcher = new ModelSwitcher(hooks, new ModelCatalog(async () => [astra],
      async () => [{ id: "claude-opus-5-5", name: "Opus 5.5", supportedReasoningEfforts: ["low", "medium", "high"] }]), 20);
    await expect(switcher.switch({ ...target, source: "claude" }, { model: "opus", effort: "max" })).rejects.toMatchObject({ status: 422 });
    expect(sent()).toEqual([]);
  });
  it("refuses OpenCode clearly without typing a fake command", async () => {
    await expect(switcher.switch({ ...target, source: "opencode" }, { model: "opencode/model" })).rejects.toThrow("/models picker");
    expect(sent()).toEqual([]);
  });
  it("keeps another request out of a model transaction", async () => {
    const first = switcher.switch(target, { model: astra.id });
    await expect(switcher.switch(target, { model: astra.id })).rejects.toThrow("already in progress");
    expect(() => switcher.assertAvailable(target)).toThrow("already in progress");
    await first;
  });
});

it("retains the app-server's default and supported reasoning efforts", () => {
  expect(codexModels({ data: [{ id: astra.id, displayName: astra.name, defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "xhigh" }] }] })[0])
    .toMatchObject({ defaultReasoningEffort: "medium", supportedReasoningEfforts: ["medium", "xhigh"] });
  expect(codexModels({ data: [{ id: "a", supportedReasoningEfforts: [] }, { id: "b" }] }))
    .toEqual([{ id: "a", name: "a", supportedReasoningEfforts: [] }, { id: "b", name: "b" }]);
});
it("does not mistake history, a prefix model, or a draft for the Codex status line", () => {
  for (const text of ["gpt-6-astra\n›\ngpt-5.6-sol", "›\ngpt-6-astra-other medium", "› gpt-6-astra", "Changed to gpt-6-astra"]) expect(codexModelStatus(text, astra)).toBe(false);
});
it("distinguishes a dim placeholder from a colored draft", () => {
  expect(codexModelStatus("› \x1b[2mAsk Codex to do anything\x1b[0m\ngpt-6-astra medium", astra)).toBe(true);
  expect(codexModelStatus("› \x1b[38;2;80;80;80mA person's draft\x1b[0m\ngpt-6-astra medium", astra)).toBe(false);
});

describe("assertComposerReady", () => {
  const code = (screen: string) => {
    try { assertComposerReady(screen, "switch models"); return "ready"; }
    catch (error) { return (error as { details?: { code?: string } }).details?.code; }
  };
  it("names why the terminal blocks a slash command, so the phone can say it", () => {
    // Codex 0.160's empty composer: the placeholder is dim.
    expect(code("history\n\x1b[1m›\x1b[0m \x1b[2mAsk Codex to do anything\x1b[0m\n  ? for shortcuts")).toBe("ready");
    expect(code("history\n\x1b[1m›\x1b[0m fix the build please\n  ? for shortcuts")).toBe("terminal-draft");
    expect(code("history with no prompt line")).toBe("terminal-unreadable");
  });
});
