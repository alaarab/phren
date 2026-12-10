import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fanoutRoutes, peersThroughHook, readPeers } from "./peer-fanout.js";
import { refreshPeerReads } from "./peer-reads.js";
import { BridgeError, type Json } from "./protocol.js";

// A fake `ssh` that records each login and, for an "off" peer, fails as an unreachable host does.
const FAKE_SSH = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const root = path.dirname(__dirname);
fs.appendFileSync(path.join(root, "logins"), "x");
process.stderr.write("ssh: connect to host peer port 22: Operation timed out\\n"); process.exit(255);
`;

let root: string;
const logins = async () => (await readFile(path.join(root, "logins"), "utf8").catch(() => "")).length;
const closedPort = () => new Promise<number>(resolve => {
  const server = createServer().listen(0, "127.0.0.1", () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "phren-peer-fanout-"));
  await mkdir(path.join(root, "bin"));
  await writeFile(path.join(root, "bin", "ssh"), FAKE_SSH); await chmod(path.join(root, "bin", "ssh"), 0o700);
  await writeFile(path.join(root, "id_ed25519_dispatch"), "fixture", { mode: 0o600 });
  await writeFile(path.join(root, "hooks.yaml"), `version: 1\ncomputers:\n  - name: Asleep\n    address: 127.0.0.1\n    port: ${await closedPort()}\n    username: owner\n    hostKey: ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEp8VWGvSO7U7OMdQo3CQgkVv41Gw2cztUk5uiefMuhg\n`, { mode: 0o600 });
  vi.stubEnv("PHREN_BRIDGE_HOME", root); vi.stubEnv("PATH", `${path.join(root, "bin")}:${process.env.PATH}`);
});
afterEach(async () => { vi.unstubAllEnvs(); refreshPeerReads(); await rm(root, { recursive: true, force: true }); });

const skipOnWindows = it.skipIf(process.platform === "win32");

skipOnWindows("the Hook dials an offline peer once and answers the next read from memory", async () => {
  const routes = fanoutRoutes(["/v1/workspaces", "/v1/health"]);
  const first = await readPeers(routes) as { peers: { answers: { code?: string }[] }[] };
  expect(first.peers[0].answers.map(answer => answer.code)).toEqual(["peer-offline", "peer-offline"]);
  const dialed = await logins();
  expect(dialed).toBeGreaterThan(0);
  const second = await readPeers(routes) as { peers: { answers: { code?: string }[] }[] };
  expect(second.peers[0].answers.map(answer => answer.code)).toEqual(["peer-offline", "peer-offline"]);
  expect(await logins()).toBe(dialed);
});

skipOnWindows("a caller reads peers from the Hook's answer without a login of its own, and dials itself only when the Hook is older", async () => {
  const hook = async (route: string): Promise<Json> => {
    expect(route).toBe("/v1/peers/read?route=%2Fv1%2Fworkspaces");
    return { peers: [{ peer: { name: "Asleep", address: "127.0.0.1", username: "owner", port: 22, hostKey: "k", server: "default" },
      answers: [{ route: "/v1/workspaces", error: "The remote Hook is offline.", status: 503, code: "peer-offline" }] }] };
  };
  const through = await peersThroughHook(["/v1/workspaces"], hook);
  expect(through.peers.map(peer => peer.name)).toEqual(["Asleep"]);
  const failed = await through.ask(through.peers[0], "/v1/workspaces").catch((error: BridgeError) => error);
  expect(failed).toMatchObject({ status: 503, details: { code: "peer-offline" } });
  expect(await logins()).toBe(0);

  const older = await peersThroughHook(["/v1/workspaces"], async () => { throw new BridgeError(404, "Unknown route."); });
  expect(older.peers.map(peer => peer.name)).toEqual(["Asleep"]);
  await older.ask(older.peers[0], "/v1/workspaces").catch(() => undefined);
  expect(await logins()).toBe(1);
});

it("reads only the routes it fans out", () => {
  expect(() => fanoutRoutes(["/v1/dispatch"])).toThrow(/not a route/);
  expect(() => fanoutRoutes([])).toThrow(/1 to 4/);
  expect(fanoutRoutes(["/v1/usage?sources=claude&accounts=all"])).toEqual(["/v1/usage?sources=claude&accounts=all"]);
});
