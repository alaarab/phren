import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pane = vi.hoisted(() => ({ cwd: "", foreground_cwd: "", terminal_id: "t1" }));
vi.mock("./herdr.js", async original => ({ ...await original<object>(), validateTarget: async () => pane }));
import { paneRoute, type PaneRouteContext } from "./server-pane-routes.js";

const target = { server: "one", workspace: "w1", tab: "w1:t1", pane: "p1", source: "claude", session: "019a0000-0000-7000-8000-000000000001" };
let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "phren-watch-route-")));
  await promisify(execFile)("git", ["init", "-q", "-b", "main", root]);
  pane.cwd = pane.foreground_cwd = root;
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const set = vi.fn(async () => ({ on: true, wakes: 0, limit: 3, mine: true }));
const call = (body: object, { watches = true, headers = {} as Record<string, string> } = {}) => paneRoute({ ...(watches ? { pullWatches: { set } } : {}) } as unknown as PaneRouteContext,
  new URL("http://localhost/v1/git/pr/watch"), { target, number: 82, on: true, expectedRemote: "gitlab.example/sam/shop", expectedRepository: root, ...body }, {} as ServerResponse, headers);

it("switches Watch for the agent and the folder of the pane that asks", async () => {
  await expect(call({})).resolves.toEqual({ ok: true, watch: { on: true, wakes: 0, limit: 3, mine: true } });
  expect(set).toHaveBeenCalledWith(root, expect.objectContaining(target), "t1", { number: 82, on: true, remote: "gitlab.example/sam/shop" });
});

it("refuses a linked computer, another checkout, half a request and a Hook without Watch", async () => {
  set.mockClear();
  await expect(call({}, { headers: { "x-phren-origin": "peer" } })).rejects.toMatchObject({ status: 403 });
  await expect(call({ expectedRepository: "/elsewhere" })).rejects.toMatchObject({ status: 409 });
  await expect(call({ expectedRemote: undefined })).rejects.toThrow();
  await expect(call({ number: "82" })).rejects.toThrow();
  await expect(call({}, { watches: false })).rejects.toMatchObject({ status: 404 });
  expect(set).not.toHaveBeenCalled();
});
