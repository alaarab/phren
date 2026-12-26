import { dump, load } from "js-yaml";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { approveQueueItem } from "@phren/cli/data/access";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Computer, HookRequest, HookResponse } from "./contract.js";
import { blobSha, createMemoryService, safeFolderName, safeStorePath } from "./memory.js";

const afterRead = vi.hoisted(() => vi.fn());
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readFileSync(...args: Parameters<typeof fs.readFileSync>) {
    const bytes = fs.readFileSync(...args);
    afterRead(args[0]);
    return bytes;
  } };
});

vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, copyFile: vi.fn(fs.copyFile), readFile: vi.fn(fs.readFile) };
});
vi.mock("@phren/cli/data/access", async original => {
  const access = await original<typeof import("@phren/cli/data/access")>();
  return { ...access, approveQueueItem: vi.fn(access.approveQueueItem) };
});

const B: Computer = { name: "B", local: false, address: "b", username: "me", port: 22, hostKey: "k", server: "default", keyFile: "/k" };

const REVIEW_TEXT = "# proj-a Review\n\n## Review\n\n- pending item\n";
const DAY = "proj-a/notes/2026-10-10.md";
const FIRST = "# proj-a Notes — 2026-10-10\n\n## 10:00 <!-- nid:abcdef12 -->\n\nFirst note\n";
const SECOND = "\n## 11:00 <!-- nid:12345678 -->\n\nSecond note\n";

function json(body: unknown): HookResponse {
  return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body)) };
}

interface FakeStore {
  request: HookRequest;
  posts: Array<{ path: string; content: string; sha: string | null }>;
  deletes: Array<{ path: string; sha: string }>;
  calls: { head: number; tree: number; blob: number; file: number; blobs: number };
  change(next: Record<string, string | null>): void;
}

/** A Hook serving head/tree/blob/file over a mutable in-memory store. */
function fakeStore(initial: Record<string, string | Buffer>, { batch = false, extraTree = [] as Array<Record<string, unknown>> } = {}): FakeStore {
  const files = new Map<string, Buffer>();
  for (const [p, text] of Object.entries(initial)) files.set(p, typeof text === "string" ? Buffer.from(text) : text);
  const posts: FakeStore["posts"] = [];
  const deletes: FakeStore["deletes"] = [];
  const calls = { head: 0, tree: 0, blob: 0, file: 0, blobs: 0 };
  let head = "1".repeat(40);
  const bump = (token: string) => { head = blobSha(Buffer.from(`${head}:${token}`)); };

  const request: HookRequest = async (_c, method, requestPath, body) => {
    const url = new URL(requestPath, "http://hook");
    if (method === "GET" && url.pathname === "/v1/store/head") {
      calls.head += 1;
      return json({ sha: head });
    }
    if (method === "GET" && url.pathname === "/v1/store/tree") {
      calls.tree += 1;
      const tree = [...files.entries()].map(([p, buf]) => ({ path: p, type: "blob", sha: blobSha(buf), size: buf.length } as Record<string, unknown>)).concat(extraTree);
      return json({ sha: head, truncated: false, tree });
    }
    if (method === "GET" && url.pathname === "/v1/store/blob") {
      calls.blob += 1;
      const sha = url.searchParams.get("sha") ?? "";
      const buf = [...files.values()].find((value) => blobSha(value) === sha);
      if (!buf) return { status: 404, headers: {}, body: Buffer.from("{}") };
      return json({ sha, encoding: "base64", content: buf.toString("base64") });
    }
    if (batch && method === "POST" && url.pathname === "/v1/store/blobs") {
      calls.blobs += 1;
      const shas = (body as { shas: string[] }).shas;
      return json({ blobs: shas.map((sha) => {
        const buf = [...files.values()].find((value) => blobSha(value) === sha);
        return buf ? { sha, encoding: "base64", content: buf.toString("base64") } : { sha, error: "unknown" };
      }) });
    }
    if (method === "POST" && url.pathname === "/v1/store/file") {
      calls.file += 1;
      const data = body as { path: string; content: string; sha: string | null };
      posts.push(data);
      const current = files.get(data.path);
      if ((current ? blobSha(current) : null) !== (data.sha ?? null)) {
        return { status: 409, headers: {}, body: Buffer.from(JSON.stringify({ error: "changed" })) };
      }
      const content = Buffer.from(data.content, "base64");
      files.set(data.path, content);
      bump(data.path);
      return json({ content: { sha: blobSha(content), path: data.path }, commit: { sha: blobSha(content) } });
    }
    if (method === "POST" && url.pathname === "/v1/store/delete") {
      const data = body as { path: string; sha: string };
      deletes.push(data);
      const current = files.get(data.path);
      if (!current || blobSha(current) !== data.sha) return { status: 409, headers: {}, body: Buffer.from(JSON.stringify({ error: "changed" })) };
      files.delete(data.path);
      bump(data.path);
      return json({ ok: true });
    }
    return { status: 404, headers: {}, body: Buffer.from("{}") };
  };

  return {
    request,
    posts,
    deletes,
    calls,
    change(next) {
      for (const [p, text] of Object.entries(next)) {
        if (text === null) files.delete(p);
        else files.set(p, Buffer.from(text));
        bump(p);
      }
    },
  };
}

let dir: string;
let home: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "desktop-memory-"));
  home = path.join(dir, "home");
  await rm(home, { recursive: true, force: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function service(store: FakeStore, cacheDir = path.join(dir, "cache")) {
  return createMemoryService({ hookRequest: store.request, computers: [B], cacheDir, home, syncMs: 0 });
}

describe("a store path from another computer", () => {
  it("is kept when it stays inside the store on every platform", () => {
    expect(safeStorePath("app/FINDINGS.md")).toBe("app/FINDINGS.md");
    expect(safeStorePath("app/./reference/a b.md")).toBe("app/reference/a b.md");
  });

  it.each([
    "../out/FINDINGS.md", "app/../../out/FINDINGS.md", "/etc/FINDINGS.md",
    // The same three, as Windows reads them.
    "..\\out\\FINDINGS.md", "app\\..\\..\\out/FINDINGS.md", "\\\\server\\share\\FINDINGS.md",
    "C:\\out\\FINDINGS.md", "C:/out/FINDINGS.md", "c:FINDINGS.md", "app/FINDINGS.md\0", "",
  ])("refuses %j", rel => {
    expect(() => safeStorePath(rel)).toThrow("Invalid store path.");
  });
});

describe("remote mirror", () => {
  it("stops a stale rejection at the queue before removing an approved finding", async () => {
    const store = fakeStore({ "proj-a/review.md": REVIEW_TEXT, "proj-a/FINDINGS.md": "# Findings\n\n## 2026-10-10\n\n- pending item\n" });
    const svc = createMemoryService({ computers: [B], hookRequest: store.request, home, cacheDir: path.join(dir, "cache"), now: () => 1000 });
    await svc.review(B, "proj-a");
    store.change({ "proj-a/review.md": "# proj-a Review\n\n## Review\n" });
    await expect(svc.reviewAction(B, { project: "proj-a", action: "reject", line: "- pending item" })).rejects.toMatchObject({ status: 409 });
    expect(store.posts.map(post => post.path)).toEqual(["proj-a/review.md"]);
    expect((await svc.findings(B, "proj-a")).items).toHaveLength(1);
  });

  it.each(["approve", "reject"])("keeps the finding if the second %s upload fails", async action => {
    const store = fakeStore({ "proj-a/review.md": REVIEW_TEXT, "proj-a/FINDINGS.md":
      action === "reject" ? "# Findings\n\n## 2026-10-10\n\n- pending item\n" : "# Findings\n" });
    const request = store.request;
    store.request = async (computer, method, route, body) => route === "/v1/store/file" && store.posts.length === 1
      ? { status: 503, headers: {}, body: Buffer.from("{}") } : request(computer, method, route, body);
    const svc = service(store);
    await expect(svc.reviewAction(B, { project: "proj-a", action, line: "- pending item" })).rejects.toThrow("503");
    expect(store.posts[0].path).toBe(action === "reject" ? "proj-a/review.md" : "proj-a/FINDINGS.md");
    expect((await svc.findings(B, "proj-a")).items).toHaveLength(1);
  });

  it("checks the reference behind an archive duplicate before dropping the source", async () => {
    const ref = "proj-a/reference/topics/general.md";
    const findings = "# Findings\n\n## 2020-01-01\n\n- The oldest bullet is still active\n";
    const store = fakeStore({ "proj-a/FINDINGS.md": findings, [ref]: "# Guide\n" });
    const svc = service(store);
    await svc.projects(B);
    await writeFile(path.join(dir, "cache", safeFolderName(B.name), ref), findings.replace("## 2020-01-01", "## Archived 2020-02-01"));
    vi.stubEnv("PHREN_FINDINGS_CAP", "1");
    try {
      await expect(svc.addFinding(B, { project: "proj-a", text: "Cache refreshes use the latest snapshot" })).rejects.toMatchObject({ status: 409 });
      expect(store.posts).toEqual([]);
      expect(await readFile(path.join(dir, "cache", safeFolderName(B.name), ref), "utf8")).toBe("# Guide\n");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([["FINDINGS.md", "2026-10-10"], ["reference/topics/general.md", "Archived 2026-10-10"]])("checks an apparent match in %s before dequeuing the only copy", async (file, heading) => {
    const match = "proj-a/" + file;
    const store = fakeStore({ "proj-a/review.md": REVIEW_TEXT, [match]: "# Empty\n" });
    const svc = service(store);
    await svc.review(B, "proj-a");
    await writeFile(path.join(dir, "cache", safeFolderName(B.name), match), `# Findings\n\n## ${heading}\n\n- pending item\n`);
    await expect(svc.reviewAction(B, { project: "proj-a", action: "approve", line: "- pending item" })).rejects.toMatchObject({ status: 409 });
    expect(store.posts).toEqual([]);
    expect((await svc.review(B, "proj-a")).items).toHaveLength(1);
  });

  it("rejects a deletion after the displayed note was revised under the same id", async () => {
    const store = fakeStore({ [DAY]: FIRST });
    const svc = service(store);
    const [note] = (await svc.notes(B, "proj-a")).items as Array<{ stableId: string; text: string }>;
    store.change({ [DAY]: FIRST.replace("First note", "Revised note") });
    await expect(svc.removeNote(B, { project: "proj-a", id: note.stableId, original: note.text })).rejects.toMatchObject({ status: 409 });
    expect(store.deletes).toEqual([]);
    expect((await svc.notes(B, "proj-a")).items).toMatchObject([{ text: "Revised note" }]);
  });

  it("deletes from exactly the verified schedule bytes if the mirror is replaced after validation", async () => {
    const first = { id: "a1b2c3d4", name: "Daily", enabled: true, computer: "Devbox", harness: "claude", every: "daily", at: "02:00",
      prompt: "Check files", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" };
    const second = { ...first, id: "e5f6a7b8", name: "Other" };
    const store = fakeStore({ "proj-a/schedules.yaml": dump({ version: 1, schedules: [first, second] }) });
    const svc = service(store);
    const file = path.join(dir, "cache", safeFolderName(B.name), "proj-a/schedules.yaml");
    let replaced = false;
    afterRead.mockImplementation(name => {
      if (name !== file || replaced) return;
      replaced = true;
      writeFileSync(file, dump({ version: 1, schedules: [first] }));
    });
    try {
      await svc.saveSchedule(B, { project: "proj-a", id: first.id, original: first, schedule: null });
      expect(replaced).toBe(true);
      expect(load(Buffer.from(store.posts[0].content, "base64").toString())).toEqual({ version: 1, schedules: [second] });
    } finally { afterRead.mockReset(); }
  });

  it.each(["short", "omitted"])("retries a %s first download without waiting for a head change", async failure => {
    const store = fakeStore({ [DAY]: FIRST, "proj-a/FINDINGS.md": "# Findings\n" }, { batch: true });
    const request = store.request;
    const id = blobSha(Buffer.from(FIRST));
    let first = true;
    store.request = async (computer, method, route, body) => {
      const res = await request(computer, method, route, body);
      if (!first || route !== "/v1/store/blobs") return res;
      first = false;
      const { blobs } = JSON.parse(res.body.toString()) as { blobs: Array<{ sha: string; content: string }> };
      const other = blobs.filter(blob => blob.sha !== id);
      if (failure === "short") other.push({ sha: id, content: Buffer.from("partial").toString("base64") });
      return json({ blobs: other });
    };
    const svc = service(store);
    expect((await svc.notes(B, "proj-a")).items).toEqual([]);
    expect((await svc.notes(B, "proj-a")).items).toHaveLength(1);
    expect(store.calls.blobs).toBe(2);
  });

  it("leaves explicitly oversized blobs out without retrying the same head", async () => {
    const store = fakeStore({ [DAY]: FIRST, "proj-a/FINDINGS.md": "# Findings\n" });
    const request = store.request;
    store.request = async (computer, method, route, body) => route === "/v1/store/blob?sha=" + blobSha(Buffer.from(FIRST))
      ? { status: 413, headers: {}, body: Buffer.from("{}") } : request(computer, method, route, body);
    const svc = service(store);
    expect((await svc.notes(B, "proj-a")).items).toEqual([]);
    await svc.projects(B);
    expect(store.calls.tree).toBe(1);
  });

  it.each([false, true])("never parses or rewrites a correctly hashed invalid UTF-8 day (cached: %s)", async cached => {
    const content = Buffer.concat([Buffer.from(FIRST + SECOND), Buffer.from([0xc3, 0x28])]);
    const store = fakeStore({ [DAY]: content, "proj-a/FINDINGS.md": "# Findings\n" });
    if (cached) {
      const blobs = path.join(dir, "cache", "blobs");
      await mkdir(blobs, { recursive: true });
      await writeFile(path.join(blobs, blobSha(content)), content);
    }
    const svc = service(store);
    expect((await svc.notes(B, "proj-a")).items).toEqual([]);
    await expect(svc.removeNote(B, { project: "proj-a", id: "abcdef12" })).rejects.toMatchObject({ status: 404 });
    expect(store.posts).toEqual([]);
    expect(store.deletes).toEqual([]);
  });

  it("does not read unrelated files or their cached blobs to remove a note and refresh", async () => {
    const refs = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`proj-a/reference/doc-${i}.md`, `Document ${i}`]));
    const store = fakeStore({ ...refs, [DAY]: FIRST + SECOND }, { batch: true });
    const svc = service(store);
    await svc.notes(B, "proj-a");
    const unrelated = new Set(Object.values(refs).map(text => blobSha(Buffer.from(text))));
    vi.mocked(readFile).mockClear();
    await svc.removeNote(B, { project: "proj-a", id: "nid:abcdef12" });
    expect((await svc.notes(B, "proj-a")).items).toHaveLength(1);
    const reads = vi.mocked(readFile).mock.calls.map(([file]) => path.basename(String(file)));
    expect(reads.filter(name => name.startsWith("doc-") || unrelated.has(name))).toEqual([]);
  });

  it("refuses to delete a day when a damaged mirror hides its second note", async () => {
    const store = fakeStore({ [DAY]: FIRST + SECOND });
    const svc = service(store);
    expect((await svc.notes(B, "proj-a")).items).toHaveLength(2);
    await writeFile(path.join(dir, "cache", safeFolderName(B.name), DAY), FIRST);
    await expect(svc.removeNote(B, { project: "proj-a", id: "abcdef12" })).rejects.toMatchObject({ status: 409 });
    expect(store.deletes).toEqual([]);
    expect(store.posts).toEqual([]);
    expect((await svc.notes(B, "proj-a")).items).toHaveLength(2);
  });

  it("keeps the original findings when the archive destination rejects the upload", async () => {
    const bullets = Array.from({ length: 20 }, (_, i) => `- Existing observation number ${i}`);
    const original = "# proj-a Findings\n\n## 2020-01-01\n\n" + bullets.join("\n") + "\n";
    const store = fakeStore({ "proj-a/FINDINGS.md": original });
    const request = store.request;
    const attempts: string[] = [];
    store.request = async (computer, method, route, body) => {
      if (route === "/v1/store/file") {
        const file = (body as { path: string }).path;
        attempts.push(file);
        if (file.includes("/reference/topics/")) return { status: 503, headers: {}, body: Buffer.from("{}") };
      }
      return request(computer, method, route, body);
    };
    vi.stubEnv("PHREN_FINDINGS_CAP", "20");
    try {
      const svc = service(store);
      await expect(svc.addFinding(B, { project: "proj-a", text: "The index refreshes after restoring a snapshot" })).rejects.toThrow("503");
      expect(attempts).toEqual([expect.stringContaining("/reference/topics/")]);
      expect(store.posts).toEqual([]);
      expect((await svc.findings(B, "proj-a")).items).toHaveLength(20);
    } finally { vi.unstubAllEnvs(); }
  });

  it("never resolves a stale or malformed note id through the text of a surviving note", async () => {
    const surviving = SECOND.replace("Second note", "See abcdef12 for details");
    const store = fakeStore({ [DAY]: FIRST + surviving });
    const svc = service(store);
    await svc.notes(B, "proj-a");
    store.change({ [DAY]: surviving });
    await expect(svc.removeNote(B, { project: "proj-a", id: "abcdef12" })).rejects.toMatchObject({ status: 404 });
    await expect(svc.removeNote(B, { project: "proj-a", id: "details" })).rejects.toMatchObject({ status: 400 });
    expect(store.posts).toEqual([]);
    expect(store.deletes).toEqual([]);
  });

  it("uploads only the review writer's bytes even when mirror files change during the save", async () => {
    const store = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", "proj-a/review.md": REVIEW_TEXT, "proj-a/truths.md": "- intact\n" });
    const folder = path.join(dir, "cache", safeFolderName(B.name), "proj-a");
    const access = await vi.importActual<typeof import("@phren/cli/data/access")>("@phren/cli/data/access");
    vi.mocked(approveQueueItem).mockImplementationOnce((...args) => {
      const result = access.approveQueueItem(...args);
      writeFileSync(path.join(folder, "truths.md"), "truncated");
      return result;
    });
    const request = store.request;
    store.request = async (computer, method, route, body) => {
      if (route === "/v1/store/file" && store.posts.length === 0) await writeFile(path.join(folder, "review.md"), "damaged");
      return request(computer, method, route, body);
    };
    await service(store).reviewAction(B, { project: "proj-a", action: "approve", line: "- pending item" });
    expect(store.posts.map(post => post.path)).toEqual(["proj-a/FINDINGS.md", "proj-a/review.md"]);
    expect(Buffer.from(store.posts[1].content, "base64").toString()).toContain("# proj-a Review");
  });

  it("only dequeues an already promoted finding even if its file changes during approval", async () => {
    const store = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n\n## 2026-10-10\n\n- pending item\n", "proj-a/review.md": REVIEW_TEXT });
    const access = await vi.importActual<typeof import("@phren/cli/data/access")>("@phren/cli/data/access");
    vi.mocked(approveQueueItem).mockImplementationOnce((...args) => {
      const result = access.approveQueueItem(...args);
      writeFileSync(path.join(args[0], args[1], "FINDINGS.md"), "unrelated");
      return result;
    });
    await service(store).reviewAction(B, { project: "proj-a", action: "approve", line: "- pending item" });
    expect(store.posts.map(post => post.path)).toEqual(["proj-a/review.md"]);
  });

  it("keeps Windows path aliases and missing mirror files out of an unrelated save", async () => {
    const store = fakeStore({
      "demo/FINDINGS.md": "# Findings\n",
      "demo/reference/a\\b.md": "literal backslash",
      "demo/reference/Guide.md": "first",
      "demo/reference/guide.md": "second",
      "demo/reference/Old.md": "renamed",
      "demo/reference/missing.md": "still on the computer",
      "demo/truths.md": "- intact\n",
    });
    const cache = path.join(dir, "cache");
    const reference = path.join(cache, safeFolderName(B.name), "demo/reference");
    let svc;
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try { svc = service(store, cache); } finally { vi.unstubAllGlobals(); }
    await svc.projects(B);
    store.change({ "demo/reference/Old.md": null, "demo/reference/old.md": "renamed" });
    await svc.projects(B);
    await rm(path.join(reference, "missing.md"));
    await writeFile(path.join(reference, "../truths.md"), "- unrelated mirror change\n");
    await svc.addFinding(B, { project: "demo", text: "The local index uses a separate cache for each project" });
    expect(store.deletes).toEqual([]);
    expect(store.posts.map(post => post.path)).toEqual(["demo/FINDINGS.md"]);
    expect(await readdir(reference)).toEqual(["old.md"]);
  });

  it("replaces a half-written cached blob before saving a different file", async () => {
    const content = Buffer.from("The entire reference must survive a restart.\n");
    const rel = "demo/reference/guide.md";
    const store = fakeStore({ [rel]: content.toString(), "demo/FINDINGS.md": "# Findings\n" });
    const cache = path.join(dir, "cache");
    const blob = path.join(cache, "blobs", blobSha(content));
    await mkdir(path.dirname(blob), { recursive: true });
    await writeFile(blob, content.subarray(0, content.length / 2));

    await service(store, cache).addFinding(B, { project: "demo", text: "A refresh fetches missing reference files" });

    expect(store.posts.map(post => post.path)).toEqual(["demo/FINDINGS.md"]);
    expect(await readFile(blob)).toEqual(content);
    expect(await readFile(path.join(cache, safeFolderName(B.name), rel))).toEqual(content);
  });

  it("lays out the memory files and counts the projects", async () => {
    const store = fakeStore({
      "proj-a/FINDINGS.md": "# Findings\n\n- alpha\n",
      "proj-a/review.md": REVIEW_TEXT,
      "proj-b/FINDINGS.md": "# Findings\n\n- beta\n",
      "proj-a/README.md": "not a memory file\n",
      "phren.root.yaml": "version: 1\ninstallMode: shared\n",
      "stores.yaml": "version: 1\n",
    });
    const cacheDir = path.join(dir, "cache");

    const { projects } = await service(store, cacheDir).projects(B);

    expect(projects.map((p) => p.name)).toEqual(["proj-a", "proj-b"]);
    expect(projects.find((p) => p.name === "proj-a")).toMatchObject({ findings: 1, review: 1 });
    expect(projects.find((p) => p.name === "proj-b")).toMatchObject({ findings: 1 });
    const mirror = path.join(cacheDir, safeFolderName("B"));
    expect(existsSync(path.join(mirror, "proj-a/FINDINGS.md"))).toBe(true);
    expect(existsSync(path.join(mirror, "proj-a/review.md"))).toBe(true);
    expect(existsSync(path.join(mirror, "stores.yaml"))).toBe(true);
    expect(existsSync(path.join(mirror, "proj-a/README.md"))).toBe(false);
    expect(existsSync(path.join(cacheDir, "blobs", blobSha(Buffer.from("# Findings\n\n- alpha\n"))))).toBe(true);
  });

  it("ignores blob ids that are not canonical shas and content that does not match its id", async () => {
    const evil = "../../../../escaped-by-blob-id";
    const store = fakeStore({ "app/FINDINGS.md": "# app\n" }, { extraTree: [{ path: "app/notes/x.md", type: "blob", sha: evil, size: 3 }] });
    const { projects } = await service(store).projects(B);
    expect(projects.map((p) => p.name)).toContain("app");
    expect(store.calls.blob).toBe(1); // only the real blob was requested
    expect(existsSync(path.join(dir, "cache", evil))).toBe(false);
    expect(existsSync(path.resolve(dir, "cache", "blobs", evil))).toBe(false);
  });

  it("keeps the store copy readable by this user only, and refuses a sha256 blob whose bytes do not match its id", async () => {
    const good = Buffer.from("# kept\n"), goodId = blobSha(good, "sha256"), forged = "f".repeat(64);
    const store = fakeStore({ "app/FINDINGS.md": "# app\n" }, { extraTree: [
      { path: "app/notes/good.md", type: "blob", sha: goodId, size: good.length },
      { path: "app/notes/forged.md", type: "blob", sha: forged, size: 8 },
    ] });
    const inner = store.request;
    store.request = async (c, method, requestPath, body) => {
      const sha = new URL(requestPath, "http://hook").searchParams.get("sha");
      if (sha === goodId) return json({ sha, encoding: "base64", content: good.toString("base64") });
      if (sha === forged) return json({ sha, encoding: "base64", content: Buffer.from("tampered").toString("base64") });
      return inner(c, method, requestPath, body);
    };
    const cacheDir = path.join(dir, "cache");
    await service(store, cacheDir).projects(B);
    expect(existsSync(path.join(cacheDir, "blobs", goodId))).toBe(true);
    expect(existsSync(path.join(cacheDir, "blobs", forged))).toBe(false);
    expect(existsSync(path.join(cacheDir, safeFolderName("B"), "app/notes/forged.md"))).toBe(false);
    if (process.platform !== "win32") {
      const mode = (p: string) => statSync(p).mode & 0o777;
      expect(mode(cacheDir)).toBe(0o700);
      expect(mode(path.join(cacheDir, "blobs"))).toBe(0o700);
      expect(mode(path.join(cacheDir, "blobs", goodId))).toBe(0o600);
      expect(mode(path.join(cacheDir, safeFolderName("B"), "app/FINDINGS.md"))).toBe(0o600);
    }
  });

  it("edits one schedule with the CLI's format, keeps list prompts intact, and refuses a stale edit", async () => {
    const sched = { id: "a1b2c3d4", name: "Nightly", enabled: true, computer: "Devbox", harness: "claude", every: "daily", at: "02:00",
      prompt: "Do this:\n- first\n- second", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" };
    const yamlText = dump({ version: 1, schedules: [sched, { ...sched, id: "e5f6a7b8", name: "Other" }] });
    const store = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", "proj-a/schedules.yaml": yamlText });
    const svc = service(store);
    const listed = { ...sched, project: "proj-a", nextRun: "2026-10-11T02:00:00.000Z", lastRun: null, lastRuns: [], running: false, owned: true };

    await svc.saveSchedule(B, { project: "proj-a", id: sched.id, original: listed, schedule: { ...listed, name: "Nightly audit" } });
    const post = store.posts.find((p) => p.path === "proj-a/schedules.yaml")!;
    expect(post.sha).toBe(blobSha(Buffer.from(yamlText)));
    const saved = load(Buffer.from(post.content, "base64").toString("utf8")) as { schedules: Array<Record<string, unknown>> };
    expect(saved.schedules.map((x) => x.name)).toEqual(["Nightly audit", "Other"]);
    expect(saved.schedules[0].prompt).toBe("Do this:\n- first\n- second");
    expect(saved.schedules[0]).not.toHaveProperty("nextRun");

    // The editor still holds the old copy: the file's entry changed, so the save is refused.
    await expect(svc.saveSchedule(B, { project: "proj-a", id: sched.id, original: listed, schedule: { ...listed, name: "Stale" } }))
      .rejects.toMatchObject({ status: 409 });
    const diagnosed = { ...listed, name: "Nightly audit", problems: ["Source directory unavailable"] };
    await svc.saveSchedule(B, { project: "proj-a", id: sched.id, original: diagnosed, schedule: null });
    expect(load(Buffer.from(store.posts[1].content, "base64").toString())).toMatchObject({ schedules: [{ name: "Other" }] });
  });

  it("fetches blobs in one batch when the Hook offers it", async () => {
    const hook = fakeStore({ "app/FINDINGS.md": "# app\n- a\n", "app/notes/2026-10-10.md": "note\n" }, { batch: true });
    const { projects } = await service(hook).projects(B);
    expect(projects.map((p) => p.name)).toContain("app");
    expect(hook.calls.blobs).toBe(1);
    expect(hook.calls.blob).toBe(0);
  });

  it("reuses cached blobs and drops files no longer in the tree", async () => {
    const store = fakeStore({ "proj-a/FINDINGS.md": "A", "proj-a/review.md": "R" });
    const cacheDir = path.join(dir, "cache");
    const svc = service(store, cacheDir);
    await svc.projects(B);
    const blobsAfterFirst = store.calls.blob;
    expect(blobsAfterFirst).toBe(2);

    store.change({ "proj-a/FINDINGS.md": "A2", "proj-a/review.md": null, "proj-c/truths.md": "T" });
    const { projects } = await svc.projects(B);

    expect(projects.map((p) => p.name)).toEqual(["proj-a", "proj-c"]);
    // Only the new or changed blobs download; the deleted file's blob never does.
    expect(store.calls.blob - blobsAfterFirst).toBe(2);
    const mirror = path.join(cacheDir, safeFolderName("B"));
    expect(existsSync(path.join(mirror, "proj-a/review.md"))).toBe(false);
    expect(existsSync(path.join(mirror, "proj-c/truths.md"))).toBe(true);
  });

  it("drops cached versions no mirror holds, keeping a computer that is off and anything recent", async () => {
    const cacheDir = path.join(dir, "cache"), blobs = path.join(cacheDir, "blobs");
    const id = (text: string) => blobSha(Buffer.from(text));
    const age = async (text: string, days: number) => { const at = new Date(Date.now() - days * 86_400_000); await utimes(path.join(blobs, id(text)), at, at); };
    const current = "# proj-a Findings\n\n- one\n", off = "- the laptop's\n", old = "- an old version\n", recent = "- just fetched\n";
    await mkdir(path.join(cacheDir, "Laptop", "proj-b"), { recursive: true });
    await writeFile(path.join(cacheDir, "Laptop", "proj-b", "truths.md"), off);
    await mkdir(blobs, { recursive: true });
    for (const text of [current, off, old, recent]) { await writeFile(path.join(blobs, id(text)), text); await age(text, text === recent ? 0 : 3); }
    const store = fakeStore({ "proj-a/FINDINGS.md": current });
    const memory = service(store);
    await memory.projects(B);
    await vi.waitFor(() => expect(existsSync(path.join(blobs, id(old)))).toBe(false));
    expect((await readdir(blobs)).sort()).toEqual([id(current), id(off), id(recent)].sort());
    expect(store.calls.blob).toBe(0);
    expect((await memory.findings(B, "proj-a")).items).toHaveLength(1);
  });

  it("keeps the stores of two computers whose names clean up to the same folder apart", async () => {
    const stores: Record<string, FakeStore> = {
      "WSL: Ubuntu": fakeStore({ "proj-a/FINDINGS.md": "# Findings\n\n- from the distribution\n" }),
      "WSL_Ubuntu": fakeStore({ "proj-a/FINDINGS.md": "# Findings\n\n- from the server\n" }),
    };
    const [one, two] = Object.keys(stores).map((name) => ({ ...B, name }));
    const svc = createMemoryService({ computers: [one, two], cacheDir: path.join(dir, "cache"), home, syncMs: 0,
      hookRequest: (computer, ...rest) => stores[computer.name].request(computer, ...rest) });
    await svc.findings(one, "proj-a");
    await svc.findings(two, "proj-a");
    await svc.addFinding(one, { project: "proj-a", text: "The relay must never share the daemon origin" });
    const sent = Buffer.from(stores["WSL: Ubuntu"].posts[0].content, "base64").toString("utf8");
    expect(sent).toContain("from the distribution");
    expect(sent).not.toContain("from the server");
  });

  it("approves a queue item and uploads each changed file with its old sha", async () => {
    const initial = { "proj-a/FINDINGS.md": "# Findings\n", "proj-a/review.md": REVIEW_TEXT };
    const store = fakeStore(initial);
    const svc = service(store);
    await svc.findings(B, "proj-a");

    const result = await svc.reviewAction(B, { project: "proj-a", action: "approve", line: "- pending item" });

    expect(result.ok).toBe(true);
    const reviewPost = store.posts.find((p) => p.path === "proj-a/review.md");
    const findingsPost = store.posts.find((p) => p.path === "proj-a/FINDINGS.md");
    expect(reviewPost).toBeDefined();
    expect(findingsPost).toBeDefined();
    expect(reviewPost!.sha).toBe(blobSha(Buffer.from(REVIEW_TEXT)));
    expect(Buffer.from(reviewPost!.content, "base64").toString("utf8")).not.toContain("pending item");
    expect(Buffer.from(findingsPost!.content, "base64").toString("utf8")).toContain("pending item");
  });

  it("adds a finding with the CLI's writer and uploads FINDINGS.md with its old sha", async () => {
    const initial = { "proj-a/FINDINGS.md": "# Findings\n" };
    const store = fakeStore(initial);
    const svc = service(store);
    await svc.findings(B, "proj-a");

    const result = await svc.addFinding(B, { project: "proj-a", text: "The relay must never share the daemon origin" });

    expect(result.ok).toBe(true);
    const post = store.posts.find((p) => p.path === "proj-a/FINDINGS.md");
    expect(post?.sha).toBe(blobSha(Buffer.from("# Findings\n")));
    expect(Buffer.from(post!.content, "base64").toString("utf8")).toContain("The relay must never share the daemon origin");
    await expect(svc.addFinding(B, { project: "proj-a", text: "  " })).rejects.toThrow();
  });
});

describe("store writes", () => {
  const LOCAL: Computer = { ...B, name: "here", local: true };
  const savedEnv = { path: process.env.PHREN_PATH, wait: process.env.PHREN_FILE_LOCK_MAX_WAIT_MS };
  let store: string;
  beforeEach(async () => {
    store = path.join(dir, "store");
    await mkdir(path.join(store, "proj-a"), { recursive: true });
    process.env.PHREN_PATH = store;
  });
  afterEach(() => {
    for (const [key, value] of [["PHREN_PATH", savedEnv.path], ["PHREN_FILE_LOCK_MAX_WAIT_MS", savedEnv.wait]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });

  it("keeps both of two schedules saved at once", async () => {
    const svc = service(fakeStore({}));
    const sched = (id: string) => ({ id, name: id, enabled: true, computer: "Devbox", harness: "claude", every: "daily", at: "02:00",
      prompt: "go", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" });
    await Promise.all(["a1b2c3d4", "e5f6a7b8"].map((id) => svc.saveSchedule(LOCAL, { project: "proj-a", id, schedule: sched(id) })));
    const saved = load(await readFile(path.join(store, "proj-a/schedules.yaml"), "utf8")) as { schedules: Array<{ id: string }> };
    expect(saved.schedules.map((x) => x.id).sort()).toEqual(["a1b2c3d4", "e5f6a7b8"]);
  });

  it("deletes a local file only while holding its writers' lock", async () => {
    const file = path.join(store, "proj-a/truths.md");
    await writeFile(file, "- truth\n");
    const sha = blobSha(Buffer.from("- truth\n"));
    // Another live process (our parent) is writing it.
    await writeFile(`${file}.lock`, `${process.ppid}\n${Date.now()}`);
    process.env.PHREN_FILE_LOCK_MAX_WAIT_MS = "200";
    const svc = service(fakeStore({}));
    await expect(svc.deleteStoreFile(LOCAL, "proj-a/truths.md", sha)).rejects.toThrow(/lock/);
    expect(existsSync(file)).toBe(true);
    await rm(`${file}.lock`);
    await svc.deleteStoreFile(LOCAL, "proj-a/truths.md", sha);
    expect(existsSync(file)).toBe(false);
  });

  it("deletes on the computer a file a remote mutation removed", async () => {
    const day = "# proj-a Notes — 2026-10-10\n\n## 10:00 <!-- nid:abcdef12 -->\n\nonly note\n";
    const remote = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", "proj-a/notes/2026-10-10.md": day });
    const svc = service(remote);
    await svc.notes(B, "proj-a");
    const result = await svc.removeNote(B, { project: "proj-a", id: "abcdef12" });
    expect(remote.deletes).toEqual([{ path: "proj-a/notes/2026-10-10.md", sha: blobSha(Buffer.from(day)) }]);
    expect(result.uploaded).toEqual(["proj-a/notes/2026-10-10.md"]);
    expect((await svc.notes(B, "proj-a")).items).toEqual([]);
  });

  it("does not send a failed delete along with the next save", async () => {
    const notePath = "proj-a/notes/2026-10-10.md";
    const remote = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", [notePath]: "# proj-a Notes — 2026-10-10\n\n## 10:00 <!-- nid:abcdef12 -->\n\nonly note\n" });
    let down = true;
    const svc = createMemoryService({ computers: [B], cacheDir: path.join(dir, "cache"), home, syncMs: 0,
      hookRequest: async (computer, method, requestPath, ...rest) => down && requestPath === "/v1/store/delete"
        ? { status: 503, headers: {}, body: Buffer.from("{}") } : remote.request(computer, method, requestPath, ...rest) });
    await expect(svc.removeNote(B, { project: "proj-a", id: "abcdef12" })).rejects.toThrow("503");
    down = false;
    const saved = await svc.addFinding(B, { project: "proj-a", text: "An unrelated finding saved right after" });
    expect(saved.uploaded).toEqual(["proj-a/FINDINGS.md"]);
    expect(remote.deletes).toEqual([]);
    expect((await svc.notes(B, "proj-a")).items).toHaveLength(1);
  });

  it("requires a successful refresh after EBUSY prevents rolling back a rejected save", async () => {
    const remote = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", "proj-b/FINDINGS.md": "# Findings\n" });
    const cache = path.join(dir, "cache");
    const file = path.join(cache, safeFolderName(B.name), "proj-a/FINDINGS.md");
    const busy = Object.assign(new Error("File is busy"), { code: "EBUSY" });
    let down = true;
    const svc = createMemoryService({ computers: [B], cacheDir: cache, home,
      hookRequest: async (computer, method, route, ...rest) => {
        if (down && route === "/v1/store/file") {
          vi.mocked(copyFile).mockRejectedValueOnce(busy);
          return { status: 503, headers: {}, body: Buffer.from("{}") };
        }
        return remote.request(computer, method, route, ...rest);
      } });
    const other = { project: "proj-b", text: "A different project uses a separate index" };
    try {
      await expect(svc.addFinding(B, { project: "proj-a", text: "The rejected change must stay local" })).rejects.toThrow("503");
      expect(await readFile(file, "utf8")).toContain("rejected change");
      down = false;
      vi.mocked(copyFile).mockRejectedValueOnce(busy);
      await expect(svc.addFinding(B, other)).rejects.toMatchObject({ code: "EBUSY" });
      expect(remote.posts).toEqual([]);
      await svc.addFinding(B, other);
      expect(remote.posts.map(post => post.path)).toEqual(["proj-b/FINDINGS.md"]);
      expect(await readFile(file, "utf8")).toBe("# Findings\n");
    } finally { vi.mocked(copyFile).mockClear(); }
  });

  it("keeps both findings when one of two saves at once fails", async () => {
    const remote = fakeStore({ "proj-a/FINDINGS.md": "# Findings\n", "proj-b/FINDINGS.md": "# Findings\n" });
    const svc = createMemoryService({ computers: [B], cacheDir: path.join(dir, "cache"), home, syncMs: 0,
      hookRequest: async (computer, method, requestPath, body, ...rest) => (body as { path?: string })?.path?.startsWith("proj-a/")
        ? { status: 503, headers: {}, body: Buffer.from("{}") } : remote.request(computer, method, requestPath, body, ...rest) });
    const [failed, saved] = await Promise.allSettled([
      svc.addFinding(B, { project: "proj-a", text: "This save does not reach the computer" }),
      svc.addFinding(B, { project: "proj-b", text: "This save reaches the computer" }),
    ]);
    expect(failed.status).toBe("rejected");
    expect(saved).toMatchObject({ status: "fulfilled", value: { uploaded: ["proj-b/FINDINGS.md"] } });
    expect((await svc.findings(B, "proj-b")).items).toHaveLength(1);
  });
});


it("adds the owning Hook's cached freshness to mirrored findings", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "desktop-freshness-"));
  const store = fakeStore({ "proj-a/FINDINGS.md": '# proj-a Findings\n\n## 2026-10-15\n\n- Cache key collides <!-- fid:12345678 -->\n  <!-- phren:cite {"created_at":"2026-10-15T00:00:00Z","file":"src/cache.ts","commit":"abcdef1"} -->\n' });
  const citationFreshness = { state: "changed", checkedAt: "2026-10-15T01:00:00Z", lastCommit: null };
  const hookRequest: HookRequest = async (computer, method, route, body) => route === "/v1/projects/proj-a/memory"
    ? json({ findings: [{ id: "fid:12345678", citationFreshness }] }) : store.request(computer, method, route, body);
  try {
    const service = createMemoryService({ home, cacheDir: path.join(home, "cache"), hookRequest });
    expect((await service.findings(B, "proj-a")).items).toMatchObject([{ stableId: "12345678", citationFreshness }]);
  } finally { await rm(home, { recursive: true, force: true }); }
});


it("returns findings after 1500 ms when the freshness Hook call hangs, and skips uncited files", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "desktop-freshness-timeout-"));
  const text = '# proj-a Findings\n\n## 2026-10-15\n\n- Cache key collides <!-- fid:12345678 -->\n';
  const store = fakeStore({ "proj-a/FINDINGS.md": text });
  const memoryRequest = vi.fn(async () => await new Promise<never>(() => {}));
  let requestSignal: AbortSignal | undefined;
  const hookRequest: HookRequest = async (computer, method, route, body, signal) => {
    if (route !== "/v1/projects/proj-a/memory") return store.request(computer, method, route, body);
    requestSignal = signal;
    return memoryRequest();
  };
  try {
    const service = createMemoryService({ home, cacheDir: path.join(home, "cache"), hookRequest, syncMs: 0 });
    expect((await service.findings(B, "proj-a")).items).toHaveLength(1);
    expect(memoryRequest).not.toHaveBeenCalled();
    store.change({ "proj-a/FINDINGS.md": `${text}  <!-- phren:cite {"created_at":"2026-10-15T00:00:00Z","file":"src/cache.ts","commit":"abcdef1"} -->\n` });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = service.findings(B, "proj-a");
    await vi.waitFor(() => expect(memoryRequest).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(1500);
    expect((await pending).items).toMatchObject([{ stableId: "12345678" }]);
    expect((await pending).items[0]).not.toHaveProperty("citationFreshness");
    expect(requestSignal?.aborted).toBe(true);
  } finally { vi.useRealTimers(); await rm(home, { recursive: true, force: true }); }
});


describe("citation freshness forwarding from an older or failing Hook", () => {
  const cited = '# proj-a Findings\n\n## 2026-10-15\n\n- Cache key collides <!-- fid:12345678 -->\n  <!-- phren:cite {"created_at":"2026-10-15T00:00:00Z","file":"src/cache.ts","commit":"abcdef1"} -->\n- Second finding <!-- fid:87654321 -->\n';
  const raw = (status: number, text: string): HookResponse => ({ status, headers: {}, body: Buffer.from(text) });

  it.each([
    ["a Hook without the memory route (404)", raw(404, '{"error":"not found"}')],
    ["a Hook error (500)", raw(500, '{"error":"boom"}')],
    ["a non-JSON body", raw(200, "<html>proxy</html>")],
    ["findings that are not a list", json({ findings: "nope" })],
    ["findings with non-object entries", json({ findings: [null, 7, "x", { id: 5 }] })],
    ["a rejected request", null],
  ])("still returns every mirrored finding, without freshness, for %s", async (_label, response) => {
    const home = await mkdtemp(path.join(tmpdir(), "desktop-freshness-old-"));
    const store = fakeStore({ "proj-a/FINDINGS.md": cited });
    const memoryCalls: string[] = [];
    const hookRequest: HookRequest = async (computer, method, route, body) => {
      if (!route.startsWith("/v1/projects/")) return store.request(computer, method, route, body);
      memoryCalls.push(`${method} ${route}`);
      if (!response) throw new Error("SSH channel closed");
      return response;
    };
    try {
      const service = createMemoryService({ home, cacheDir: path.join(home, "cache"), hookRequest });
      const items = (await service.findings(B, "proj-a")).items;
      expect(items.map((item) => item.stableId)).toEqual(["12345678", "87654321"]);
      for (const item of items) expect(item).not.toHaveProperty("citationFreshness");
      expect(memoryCalls).toEqual(["GET /v1/projects/proj-a/memory"]);
    } finally { await rm(home, { recursive: true, force: true }); }
  });

  it("attaches freshness only to the finding whose fid the Hook reports, never by position", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "desktop-freshness-match-"));
    const store = fakeStore({ "proj-a/FINDINGS.md": cited });
    const changed = { state: "changed", checkedAt: "2026-10-15T01:00:00Z" };
    const hookRequest: HookRequest = async (computer, method, route, body) => route === "/v1/projects/proj-a/memory"
      // Reported out of order, with an unknown fid and a bare stable id that must not match.
      ? json({ findings: [{ id: "fid:00000000", citationFreshness: changed }, { id: "87654321", citationFreshness: changed }, { id: "fid:12345678", citationFreshness: changed }] })
      : store.request(computer, method, route, body);
    try {
      const service = createMemoryService({ home, cacheDir: path.join(home, "cache"), hookRequest });
      const items = (await service.findings(B, "proj-a")).items;
      expect(items[0]).toMatchObject({ stableId: "12345678", citationFreshness: changed });
      expect(items[1]).not.toHaveProperty("citationFreshness");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});
