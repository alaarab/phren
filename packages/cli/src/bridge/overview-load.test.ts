import { expect, it, vi } from "vitest";
import { WorkspaceContextUsage } from "./context.js";
import { paneChatState, paneIdentity } from "./herdr.js";
import { repositoryBranch } from "./projects.js";
import { execProbe } from "./probe-processes.js";
import { workspacesReader } from "./server-routes.js";
import { objects } from "./protocol.js";

vi.mock("./herdr.js", async original => ({ ...await original<object>(),
  paneIdentity: vi.fn(async () => undefined),
  paneChatState: vi.fn(async () => ({})),
}));
vi.mock("./probe-processes.js", async original => ({ ...await original<object>(), execProbe: vi.fn(async () => ({ stdout: "main" })) }));

it("checks each foreground identity once for forty conversations", async () => {
  const panes = Array.from({ length: 40 }, (_, i) => ({ workspace_id: "w", tab_id: "t" + i, pane_id: "p" + i,
    terminal_id: "term" + i, agent: "codex", agent_status: "idle" }));
  const read = workspacesReader({
    modules: { has: () => false } as never, info: {} as never,
    agentHooks: { pendingPanes: () => new Set<string>() } as never,
    journal: { record: async () => {} } as never,
    tabActivity: { observe: async () => ({ generation: 0, stamps: new Map() }), recordStatus: async () => new Map() } as never,
    contextUsage: new WorkspaceContextUsage(),
  });
  const view = await read("default", { panes, tabs: panes, workspaces: [{ workspace_id: "w" }] }, false);
  expect(objects(objects(view.groups)[0].children)).toHaveLength(40);
  expect(paneChatState).toHaveBeenCalledTimes(40);
  expect(paneIdentity).not.toHaveBeenCalled();
});

it("shares a cold branch read across forty panes in one checkout", async () => {
  vi.mocked(execProbe).mockClear();
  expect(await Promise.all(Array.from({ length: 40 }, () => repositoryBranch("/synthetic/checkout")))).toEqual(Array(40).fill("main"));
  expect(execProbe).toHaveBeenCalledTimes(1);
});
