import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain browser module without types
import { placeKey, shownPlace } from "../ui/shell/place.js";
// @ts-expect-error plain browser module without types
import { releaseSource, repositoryOf, sameRepository } from "../ui/shell/repository.js";

describe("the place shown", () => {
  it("keeps an action and an answer with the computer, store and project they were made for", () => {
    const view = { computer: "Desk", store: "", project: "shop" };
    const place = shownPlace(() => view);
    const run = vi.fn();
    const press = place.action(run);
    const read = place.hold();
    press("x");
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ computer: "Desk", store: "", project: "shop" }), "x");
    for (const change of [{ computer: "Laptop" }, { computer: "Desk", store: "team" }, { store: "", project: "blog" }]) {
      Object.assign(view, change);
      press();
      expect(read.here()).toBe(false);
    }
    expect(run).toHaveBeenCalledTimes(1);
    // Back where it was: what was asked for it is still its own.
    Object.assign(view, { computer: "Desk", store: "", project: "shop" });
    expect(read.here()).toBe(true);
  });

  it("gives rows of two places two keys, and takes a missing store for the main one", () => {
    const keys = [{ computer: "Desk", project: "shop" }, { computer: "Laptop", project: "shop" }, { computer: "Desk", store: "team", project: "shop" }].map((at) => shownPlace(() => at).hold().row("pr 7").key);
    expect(new Set(keys).size).toBe(3);
    expect(placeKey({ computer: "Desk", project: "shop" })).toBe(placeKey({ computer: "Desk", store: "", project: "shop" }));
  });
});

describe("one repository", () => {
  const same = (a: string, b: string) => sameRepository(repositoryOf(a), repositoryOf(b));
  it("is known by its host, owner and name from any of its addresses", () => {
    expect(same("https://github.com/you/shop", "https://github.com/You/shop/pull/3")).toBe(true);
    expect(same("https://gitlab.test/group/sub/shop.git", "https://gitlab.test/group/sub/shop/-/merge_requests/8")).toBe(true);
    expect(same("https://gitboy.test:8443/you/shop/pulls/2", "gitboy.test:8443/you/shop")).toBe(true);
  });
  it("is the same with www in front", () => {
    expect(same("https://www.github.com/you/shop", "github.com/you/shop")).toBe(true);
  });
  it("requires a known host on both addresses", () => {
    expect(same("you/shop", "https://github.com/you/shop/")).toBe(false);
    expect(same("you/shop", "you/shop")).toBe(false);
  });
  it("is another one with another owner or host, and a bare name is none", () => {
    expect(same("https://github.com/you/shop", "https://github.com/other/shop")).toBe(false);
    expect(same("https://github.com/you/shop", "https://gitlab.com/you/shop")).toBe(false);
    expect(repositoryOf("shop")).toBeNull();
    expect(sameRepository(null, null)).toBe(false);
  });
});

it("freezes a release source and compares every part by value", () => {
  const at = { computer: "A", store: "team", project: "shop" };
  const git = { remote: "github.com/you/shop" };
  const source = releaseSource(at, git);
  expect(Object.isFrozen(source)).toBe(true);
  expect(releaseSource({ ...at }, { host: { webUrl: "https://github.com/You/shop.git" } }).key).toBe(source.key);
  for (const change of [{ computer: "B" }, { store: "" }, { project: "other" }]) {
    expect(releaseSource({ ...at, ...change }, git).key).not.toBe(source.key);
  }
  for (const remote of ["gitlab.com/you/shop", "github.com/other/shop", "github.com/you/tools"]) {
    expect(releaseSource(at, { remote }).key).not.toBe(source.key);
  }
  expect(releaseSource(at, { remote: "you/shop" })).toBeNull();
});
