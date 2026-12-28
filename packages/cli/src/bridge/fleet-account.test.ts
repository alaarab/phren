import { expect, it, vi } from "vitest";
import { fleetOverview } from "./fleet.js";
import { workspaceSnapshot } from "./herdr.js";
import { routedTerminal } from "./terminal.js";
import { objects } from "./protocol.js";

vi.mock("./process-tree.js", () => ({ processTable: async () => new Map() }));
vi.mock("./claude-live.js", () => ({ liveClaude: async () => [
  { pid: 41, tab: { agent: "claude", account: { id: "work" } } },
  { pid: 42, tab: { agent: "claude", account: { id: "default" } } },
] }));
vi.mock("./herdr.js", async original => ({ ...await original<object>(), paneChatState: async () => ({}) }));

it("keeps each split pane's own Claude account in the fleet", async () => {
  const panes = ["41", "42"].map(pane_id => ({ workspace_id: "w", tab_id: "t", pane_id, agent: "claude" }));
  const processes = vi.spyOn(routedTerminal, "processes").mockImplementation(async (_, pane) => ({ foregroundPids: [Number(pane)] }));
  try {
    const view = await fleetOverview(async (_, s) => workspaceSnapshot(s), ["default"], async () =>
      ({ workspaces: [{ workspace_id: "w" }], tabs: [panes[0]], panes }));
    expect(objects(objects(view.groups)[0].children).map(tab => tab.account)).toEqual([{ id: "work" }, { id: "default" }]);
  } finally { processes.mockRestore(); }
});
