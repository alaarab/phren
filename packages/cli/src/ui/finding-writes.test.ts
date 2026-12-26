import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { grantAdmin, makeTempDir } from "../test-helpers.js";
import { writeStoreRegistry } from "../store-registry.js";
import type { GraphNode } from "./data.js";
import { createWebUiHttpServer } from "./server.js";

const SHARED_START = "The release check compares every published package against the lock file and then ".padEnd(220, "x");
const SAME = "Both stores keep this finding word for word";

describe("web graph finding writes", () => {
  let server: http.Server;
  let tmp: { path: string; cleanup: () => void };
  let base: string;
  let primary: string;
  let team: string;
  const read = (store: string) => fs.readFileSync(path.join(store, "app", "FINDINGS.md"), "utf8");

  beforeEach(async () => {
    tmp = makeTempDir("web-finding-writes-");
    primary = path.join(tmp.path, "primary");
    team = path.join(tmp.path, "team");
    for (const [store, extra] of [[primary, `- ${SHARED_START} first <!-- fid:aaaa1111 -->\n- ${SHARED_START} second <!-- fid:bbbb2222 -->\n`], [team, ""]]) {
      fs.mkdirSync(path.join(store, "app"), { recursive: true });
      fs.writeFileSync(path.join(store, "app", "FINDINGS.md"), `# app Findings\n\n## 2026-03-01\n\n- ${SAME} <!-- fid:cccc3333 -->\n${extra}`);
      grantAdmin(store);
    }
    writeStoreRegistry(primary, { version: 1, stores: [
      { id: "aaa11111", name: "personal", path: primary, role: "primary", sync: "managed-git" },
      { id: "bbb22222", name: "work", path: team, role: "team", sync: "managed-git" },
    ] });
    server = createWebUiHttpServer(primary, () => "page");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    delete process.env.PHREN_ACTOR;
    tmp.cleanup();
  });

  async function node(match: (node: GraphNode) => boolean): Promise<GraphNode> {
    const graph = await (await fetch(`${base}/api/graph`)).json() as { nodes: GraphNode[] };
    const found = graph.nodes.find(match);
    if (!found) throw new Error("node not in graph");
    return found;
  }
  async function send(method: string, fields: Record<string, string>): Promise<{ ok: boolean; undo?: string; error?: string }> {
    return await (await fetch(`${base}/api/findings/app`, { method, body: new URLSearchParams(fields) })).json() as { ok: boolean };
  }
  const fields = (n: GraphNode) => ({ store: n.store ?? "", fid: n.stableId ?? "", score_key: n.scoreKey ?? "" });

  it("rejects a second edit of the same version and keeps the first edit", async () => {
    const target = await node((n) => n.store === "primary" && n.fullLabel === SAME);
    const edit = { ...fields(target), old_text: SAME, version: target.version! };
    expect((await send("PUT", { ...edit, new_text: "First replacement" })).ok).toBe(true);
    expect(await send("PUT", { ...edit, new_text: "Second replacement" })).toMatchObject({
      ok: false, error: expect.stringMatching(/changed/i),
    });
    expect(read(primary)).toContain("First replacement");
    expect(read(primary)).not.toContain("Second replacement");
    expect(read(team)).toContain(SAME);
  });

  it("detects a changed record even when the displayed text is unchanged", async () => {
    const target = await node((n) => n.store === "primary" && n.fullLabel === SAME);
    const changed = read(primary).replace("<!-- fid:cccc3333 -->", "<!-- fid:cccc3333 --> <!-- scope:local -->");
    fs.writeFileSync(path.join(primary, "app", "FINDINGS.md"), changed);
    const result = await send("PUT", { ...fields(target), old_text: SAME, version: target.version!, new_text: "Stale edit" });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/changed/i) });
    expect(read(primary)).toBe(changed);
  });

  it("also checks the original text for clients without a version", async () => {
    const result = await send("PUT", {
      store: "primary", fid: "cccc3333", old_text: SAME.toUpperCase(), new_text: "Stale edit",
    });
    expect(result.ok).toBe(false);
    expect(read(primary)).toContain(SAME);
  });

  it("only edits the queue when a longer finding remains", async () => {
    const line = "- [2026-12-01] Use WAL for writes";
    const queue = path.join(primary, "app", "review.md");
    fs.writeFileSync(queue, `## Review\n\n${line}\n`);
    const live = "- Use WAL for writes on replicas <!-- fid:dddd4444 -->\n";
    fs.writeFileSync(path.join(primary, "app", "FINDINGS.md"), live);
    const response = await fetch(`${base}/api/edit`, {
      method: "POST", signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({ project: "app", line, new_text: "Updated queue entry" }),
    });
    expect(await response.json()).toMatchObject({ ok: true, message: expect.stringMatching(/finding not found/i) });
    expect(fs.readFileSync(queue, "utf8")).toContain("Updated queue entry");
    expect(read(primary)).toBe(live);
  });

  it("deletes the team store's finding, not the same one in the primary store, and restores it exactly", async () => {
    const before = [read(primary), read(team)];
    const target = await node((n) => n.store === "work" && n.fullLabel === SAME);
    const removed = await send("DELETE", { ...fields(target), text: target.fullLabel });
    expect(removed.ok).toBe(true);
    expect(read(primary)).toBe(before[0]);
    expect(read(team)).not.toContain(SAME);
    expect((await send("POST", { action: "undo", store: "work", undo: removed.undo! })).ok).toBe(true);
    expect(read(team)).toBe(before[1]);
  });

  it("edits the second of two findings that start with the same 200 characters", async () => {
    const target = await node((n) => n.fullLabel.endsWith("second"));
    expect((await send("PUT", { ...fields(target), old_text: target.fullLabel, new_text: "Only the second one changed" })).ok).toBe(true);
    expect(read(primary)).toContain(`- ${SHARED_START} first <!-- fid:aaaa1111 -->`);
    expect(read(primary)).toContain("- Only the second one changed <!-- fid:bbbb2222 -->");
  });
});
