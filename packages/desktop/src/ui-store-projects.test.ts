import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM without declarations
import { joinStores, mainStores, projectCopies, projectKeyOf, projectNames } from "../ui/shell/store-projects.js";
// @ts-expect-error plain ESM without declarations
import { mainCopy, mergeProjects } from "../ui/sections/projects/data.js";

type Row = { computer: string; child: { id: string; cwd: string; lastChangedAt: string } };
const store = (name: string, projects: string[], more: object = {}) => ({ id: null, name, role: "primary", primary: true, available: true, projects, ...more });
const repo = (directory: string, more: object = {}) => ({ name: directory.split("/").pop()!.toLowerCase(), directory, registered: true, ...more });
const inside = (cwd: string, folder: string) => cwd === folder || cwd.startsWith(`${folder}/`);

function list(computers: Record<string, { stores?: object[]; repos?: object[] }>, rows: Row[] = []) {
  const copies = Object.entries(computers).flatMap(([computer, one]) => projectCopies(computer, { directory: one.stores ? { stores: one.stores } : null, repos: one.repos ?? [] }));
  const stores = joinStores(copies).stores;
  const sessions = new Map<string, Row[]>();
  for (const row of rows) {
    const key = projectKeyOf(copies, row.computer, { cwd: row.child.cwd, project: row.child.cwd.split("/").pop(), inside });
    if (key) sessions.set(key, [...(sessions.get(key) ?? []), row]);
  }
  return { copies, stores, projects: mergeProjects(copies, sessions) };
}
const shape = (projects: Array<{ name: string; store: string; computers: string[] }>) => projects.map((one) => [one.name, one.store, one.computers]);

describe("projects of the stores", () => {
  it("is one row for one store on six computers, on those only where its code is", () => {
    const six = Object.fromEntries(["a", "b", "c", "d", "e", "f"].map((name) => [name, { stores: [store("personal", ["shop"], { id: "aaaa1111" })], repos: name === "b" ? [repo("/code/shop")] : [] }]));
    const { projects, stores } = list(six);
    expect(shape(projects)).toEqual([["shop", "personal", ["b"]]]);
    expect(stores).toBe(1);
  });

  it("knows one store by its id or by its remote, and joins computers that each know only one of them", () => {
    const remote = { host: "gitboy.test", repository: "me/my-phren" };
    const { projects, stores } = list({
      a: { stores: [store("personal", ["shop"], { id: "aaaa1111" })] },
      b: { stores: [store("main", ["shop"], { remote })] },
      c: { stores: [store("primary", ["shop"], { id: "aaaa1111", remote: { host: "GITBOY.test", repository: "Me/my-phren" } })] },
    });
    expect(shape(projects)).toEqual([["shop", "gitboy \u00b7 my-phren", []]]);
    expect(stores).toBe(1);
  });

  it("keeps the same name in two stores apart, also on one computer, and counts that computer once", () => {
    const team = { ...store("team", ["shop", "docs"], { id: "bbbb2222" }), role: "team", primary: false };
    const { copies, projects, stores } = list({
      a: { stores: [team, store("personal", ["shop"], { id: "aaaa1111" })], repos: [repo("/code/shop")] },
      b: { stores: [store("team", ["shop", "docs"], { id: "bbbb2222" })], repos: [repo("/work/shop")] },
    });
    expect(stores).toBe(2);
    expect(shape(projects)).toEqual([["shop", "personal", ["a"]], ["shop", "team", ["b"]], ["docs", "team", []]]);
    // On a the Hook takes "shop" for the main store's: the other one is asked for by its store.
    expect(copies.filter((copy: { computer: string; name: string }) => copy.computer === "a" && copy.name === "shop").map((copy: { ref: string; storeId: string; shadowed: boolean }) => [copy.ref, copy.storeId, copy.shadowed]))
      .toEqual([["shop", "aaaa1111", false], ["bbbb2222/shop", "bbbb2222", true]]);
  });

  it("makes no second row of a folder's case, its separators, a worktree or a second clone", () => {
    const { copies, projects } = list({ a: { stores: [store("personal", ["my-shop"], { id: "aaaa1111" })], repos: [
      repo("/trees/my-shop", { name: "my-shop", worktree: true, lastSeen: "2026-02-02" }), repo("/code/My Shop", { name: "my-shop" }), repo("/code/myshop"),
      repo("/trees/fix-login", { registered: false }), repo("/code/shop-old", { name: "shop-old", project: "my-shop" })] } });
    expect(shape(projects)).toEqual([["my-shop", "personal", ["a"]]]);
    expect(copies[0].directory).toBe("/code/My Shop");
    expect(copies[0].folders).toHaveLength(4);
    expect(projects[0]).toMatchObject({ last: "2026-02-02" });
  });

  it("gives an agent to the project whose folder it is in, else by name to the store its computer puts first", () => {
    const at = (computer: string, id: string, cwd: string): Row => ({ computer, child: { id, cwd, lastChangedAt: `2026-01-0${id}` } });
    const { projects } = list({
      a: { stores: [store("personal", ["shop"], { id: "aaaa1111" })], repos: [repo("/code/shop")] },
      b: { stores: [store("team", ["shop"], { id: "bbbb2222" })] },
      c: {},
    }, [at("a", "1", "/code/shop/src"), at("b", "2", "/tmp/Shop"), at("c", "3", "/home/shop"), at("c", "4", "/home/other")]);
    expect(projects.map((one: { store: string; sessions: Row[]; computers: string[] }) => [one.store, one.sessions.map((row) => row.child.id), one.computers])).toEqual([["personal", ["1", "3"], ["a", "c"]], ["team", ["2"], ["b"]]]);
    // The newest agent is on c, which has no folder of it: the page opens where Shell and New agent have one.
    expect(mainCopy(projects[0]).computer).toBe("a");
  });

  it("takes an older Hook's projects for the store the others have", () => {
    const { projects, stores } = list({ a: { stores: [store("personal", ["shop"], { id: "aaaa1111" })] }, old: { repos: [repo("/code/shop"), repo("/code/blog"), repo("/code/x", { registered: false })] } });
    expect(shape(projects)).toEqual([["shop", "personal", ["old"]], ["blog", "personal", ["old"]]]);
    expect(stores).toBe(1);
  });

  it("names each project once for New agent", () => {
    expect(projectNames([{ name: "shop" }, { name: "Blog" }, { name: "Shop" }])).toEqual(["Blog", "shop"]);
  });
});

it("offers Memory one entry per store, read from the first computer that holds it", () => {
  const directories: Record<string, unknown> = {
    a: { stores: [store("personal", [], { id: "aaaa1111", remote: { host: "gitboy.test", repository: "me/notes" } })] },
    b: { stores: [store("personal", [], { id: "aaaa1111" })] }, c: { stores: [store("work", [], { id: "cccc3333" })] }, old: null,
  };
  expect(mainStores(Object.keys(directories), (name: string) => directories[name]).map((one: { label: string; computer: string; computers: string[] }) => [one.label, one.computer, one.computers]))
    .toEqual([["gitboy \u00b7 notes", "a", ["a", "b", "old"]], ["work", "c", ["c"]]]);
});
