import { afterEach, beforeEach, expect, it, vi } from "vitest";
let installSections: typeof import("../ui/shell/sections.js").installSections;
let registerSection: typeof import("../ui/shell/sections.js").registerSection;
let showPillAt: typeof import("../ui/shell/sections.js").showPillAt;
let showSection: typeof import("../ui/shell/sections.js").showSection;
let setSectionBadge: typeof import("../ui/shell/sections.js").setSectionBadge;
let setSectionNote: typeof import("../ui/shell/sections.js").setSectionNote;

beforeEach(async () => {
  vi.resetModules();
  ({ installSections, registerSection, showPillAt, showSection, setSectionBadge, setSectionNote } = await import("../ui/shell/sections.js"));
  for (const [id, label, place] of [["home", "Home"], ["agents", "Agents", "agents"], ["projects", "Projects"], ["code", "Code", "more"], ["settings", "Settings", "foot"], ["review", "Finished work", "none"]]) {
    registerSection(id, { label, icon: "<svg></svg>", badge: id === "home", ...(place ? { place } : {}), ...(place === "none" ? { parent: "home" } : {}), mount() {} });
  }
});

import { renderComputerCount } from "../ui/shell/titlebar.js";

class Node {
  className = "";
  textContent = "";
  innerHTML = "";
  title = "";
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: Node[] = [];
  parentElement: Node | null = null;
  style = { setProperty() {} };
  removeAttribute(key: string) { delete this.attributes[key]; }
  querySelectorAll: () => Node[] = () => [];
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  append(...nodes: Node[]) { for (const n of nodes) n.parentElement = this; this.children.push(...nodes); }
  replaceChildren(...nodes: Node[]) { this.children = []; this.append(...nodes); }
  addEventListener() {}
  hidden = false;
  classList = { toggle() {}, add() {}, remove() {} };
  querySelector: (selector: string) => Node | null = () => null;
}

/** The list's places, filled, and what is marked as open in them. */
function list() {
  const more = new Node();
  const nav = new Node();
  more.querySelector = (selector: string) => (selector === "nav" ? nav : null);
  const places = { list: new Node(), more, agents: new Node(), foot: new Node() };
  const named = (node: Node) => { node.querySelectorAll = () => node.children; };
  for (const node of [places.list, places.agents, places.foot]) named(node);
  more.querySelectorAll = () => nav.children;
  const events: Record<string, () => void> = {};
  const location = { hash: "" };
  vi.stubGlobal("document", { createElement: () => new Node() });
  vi.stubGlobal("window", { addEventListener: (name: string, fn: () => void) => { events[name] = fn; } });
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { replaceState: (_state: unknown, _title: string, hash: string) => { location.hash = hash; } });
  installSections(places, new Node());
  const row = (id: string) => [...places.list.children, ...places.agents.children, ...nav.children, ...places.foot.children].find((n) => n.dataset.section === id);
  const open = () => ["home", "agents", "projects", "code", "settings"].filter((id) => row(id)!.attributes["aria-current"] === "page");
  return { places, nav, events, location, row, open };
}

afterEach(() => vi.unstubAllGlobals());

it("names every row, and its shortcut, in the order of the list", () => {
  const { places, nav, row } = list();
  expect(places.list.children.map((n) => n.dataset.section)).toEqual(["home", "projects"]);
  expect(nav.children.map((n) => n.dataset.section)).toEqual(["code"]);
  expect(row("review")).toBeUndefined();
  for (const [i, [id, label]] of [["home", "Home"], ["agents", "Agents"], ["projects", "Projects"], ["code", "Code"], ["settings", "Settings"]].entries()) {
    const button = row(id)!;
    expect(button.attributes["aria-label"]).toBe(label);
    expect(button.title).toContain(label);
    expect(button.attributes["aria-keyshortcuts"]).toContain(String(i + 1));
    expect(button.children[0].attributes["aria-hidden"]).toBe("true");
  }
});

it("marks the open page's row: by shortcut, by address, folded under More, and the parent of a page without a row", () => {
  const { places, events, location, open } = list();
  expect(showPillAt(1)).toBe(true);
  expect(open()).toEqual(["agents"]);
  location.hash = "#/code";
  events.hashchange();
  expect(open()).toEqual(["code"]);
  expect((places.more as unknown as { open: boolean }).open).toBe(true);
  showSection("review");
  expect(open()).toEqual(["home"]);
  expect(showPillAt(5)).toBe(false); // five rows: the page without one has no shortcut
});

it("shows a count and a quiet note on a row, and takes them away again", () => {
  const { row } = list();
  const part = (name: string) => row("home")!.children.find((n) => n.className === name)!;
  for (const n of [row("home")!]) n.querySelector = (selector: string) => part(selector.slice(1)) ?? null;
  setSectionBadge("home", 3);
  setSectionNote("home", "2 jobs out");
  expect([part("section-badge").textContent, part("section-badge").hidden]).toEqual(["3", false]);
  expect(part("section-note").textContent).toBe("2 jobs out");
  setSectionBadge("home", 0);
  expect(part("section-badge").hidden).toBe(true);
});

it("gives the compact computers fraction readable text without naming a generic span", () => {
  vi.stubGlobal("document", { createElement: () => new Node() });
  const count = new Node();
  renderComputerCount(count, [{ computer: "Desk", state: "online" }, { computer: "Laptop", state: "offline" }]);
  const readable = count.children.filter(n => n.attributes["aria-hidden"] !== "true").map(n => n.textContent).join("");
  expect(readable).toBe("1/2 computers online");
  expect(count.attributes["aria-label"]).toBeUndefined();
  expect(count.title).toBe("Desk: online\nLaptop: offline");
});
