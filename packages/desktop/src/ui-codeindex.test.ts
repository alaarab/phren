import { afterEach, beforeEach, expect, it, vi } from "vitest";

const calls: string[] = [];
let registered: boolean, available: boolean, fail: boolean;
vi.mock("../ui/shell/store.js", () => ({ store: { capabilities: async () => ({ code: true }) } }));
vi.mock("../ui/api.js", () => ({
  hookPost: async (_c: string, route: string) => { calls.push(route); return { repository: "/work/app" }; },
  hookGet: async (_c: string, route: string) => {
    calls.push(route);
    await Promise.resolve();
    if (fail) throw new Error("offline");
    return route === "/v1/code/status" ? { available } : { repos: [{ name: "app", directory: "/work/app", registered }] };
  },
}));

beforeEach(() => { vi.resetModules(); vi.useFakeTimers(); calls.length = 0; registered = available = true; fail = false; });
afterEach(() => vi.useRealTimers());
const count = (route: string) => calls.filter((c) => c === route).length;
// @ts-expect-error plain browser module without types
const load = async () => (await import("../ui/codeindex.js")).resolveProject as (computer: string, target: object, repository?: string | null) => Promise<{ project: string | null; available: boolean }>;

it("shares one lookup between sessions of a repository, and reads git status only when nobody has", async () => {
  const resolve = await load();
  const answers = await Promise.all([resolve("Desk", { pane: "1" }, "/work/app"), resolve("Desk", { pane: "2" }, "/work/app"), resolve("Desk", { pane: "3" }, null)]);
  expect(answers).toEqual(Array(3).fill({ project: "app", available: true }));
  expect(count("/v1/projects/repos")).toBe(1);
  expect(count("/v1/git/status")).toBe(1);
  vi.advanceTimersByTime(3_600_000);
  await resolve("Desk", { pane: "1" }, "/work/app");
  expect(count("/v1/projects/repos")).toBe(1);
});

it("reads a computer's repositories once for all of them, and a retry reads them anew", async () => {
  const resolve = await load();
  await resolve("Desk", {}, "/work/app");
  expect((await resolve("Desk", {}, "/work/other")).project).toBeNull();
  expect(count("/v1/projects/repos")).toBe(1);
  vi.advanceTimersByTime(61_000);
  await resolve("Desk", {}, "/work/other");
  expect(count("/v1/projects/repos")).toBe(2);
});

it("asks again after a while when there was no project or no index", async () => {
  registered = false;
  const resolve = await load();
  expect(await resolve("Desk", {}, "/work/app")).toEqual({ project: null, available: false });
  registered = true; available = false;
  expect((await resolve("Desk", {}, "/work/app")).project).toBeNull();
  vi.advanceTimersByTime(61_000);
  expect(await resolve("Desk", {}, "/work/app")).toEqual({ project: "app", available: false });
  available = true;
  vi.advanceTimersByTime(61_000);
  expect(await resolve("Desk", {}, "/work/app")).toEqual({ project: "app", available: true });
});

it("does not remember a failed lookup", async () => {
  fail = true;
  const resolve = await load();
  expect((await resolve("Desk", {}, "/work/app")).project).toBeNull();
  fail = false;
  expect((await resolve("Desk", {}, "/work/app")).project).toBe("app");
});

it("bounds retained project lookups and file results, including positive hits", async () => {
  // @ts-expect-error plain browser module without types
  const { makeIndex, resolveProject } = await import("../ui/codeindex.js");
  const index = makeIndex("Desk", "app");
  for (let i = 0; i < 256; i++) {
    await resolveProject("Desk" + i, {}, "/work/app");
    await index.fileReferences(i + ".ts");
  }
  await resolveProject("Desk255", {}, "/work/app");
  await index.fileReferences("255.ts");
  expect(count("/v1/code/status")).toBe(256);
  expect(count("/v1/code/file-references")).toBe(256);
  await resolveProject("Desk0", {}, "/work/app");
  await index.fileReferences("0.ts");
  expect(count("/v1/code/status")).toBe(257);
  expect(count("/v1/code/file-references")).toBe(257);
  vi.advanceTimersByTime(31_000);
  await index.fileReferences("255.ts");
  expect(count("/v1/code/file-references")).toBe(258);
});
