import { afterEach, beforeEach, expect, it, vi } from "vitest";
let installSections: typeof import("../ui/shell/sections.js").installSections;
let registerSection: typeof import("../ui/shell/sections.js").registerSection;
let showPillAt: typeof import("../ui/shell/sections.js").showPillAt;
let showSection: typeof import("../ui/shell/sections.js").showSection;

beforeEach(async () => {
  vi.resetModules();
  ({ installSections, registerSection, showPillAt, showSection } = await import("../ui/shell/sections.js"));
  for (const [id, label, group] of [["home", "Home"], ["agents", "Agents"], ["review", "Review"], ["projects", "Projects", "work"], ["conductor", "Fleet", "fleet"]]) {
    registerSection(id, { label, group, mount() {} });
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
  scrollWidth = 0;
  clientWidth = 0;
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  append(...nodes: Node[]) { for (const n of nodes) n.parentElement = this; this.children.push(...nodes); }
  replaceChildren(...nodes: Node[]) { this.children = []; this.append(...nodes); }
  addEventListener() {}
  hidden = false;
  classes = new Set<string>();
  classList = {
    toggle: vi.fn(),
    add: (...names: string[]) => { for (const n of names) this.classes.add(n); },
    remove: (...names: string[]) => { for (const n of names) this.classes.delete(n); },
  };
  scrollIntoView = vi.fn();
  closest(selector: string): Node | null {
    return selector === `.${this.className}` ? this : this.parentElement?.closest(selector) ?? null;
  }
  querySelector(selector: string): Node | null {
    return this.children.find((n) => selector === ".section-sub.selected"
      ? n.className === "section-sub selected"
      : n.attributes["aria-selected"] === "true") ?? null;
  }
}

/** The menu where the page has it: titlebar > navigation > pills. `resized` reports a size change like the browser does. */
function titlebar() {
  const [bar, nav, pills] = [new Node(), new Node(), new Node()];
  bar.className = "titlebar";
  bar.append(nav);
  nav.append(pills);
  const observed: Node[] = [];
  let resized = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe(node: Node) { observed.push(node); }
  });
  return { bar, nav, pills, observed, resized: () => resized() };
}

afterEach(() => vi.unstubAllGlobals());

it("keeps every compact navigation icon named and keyboard shortcuts discoverable", () => {
  vi.stubGlobal("document", { createElement: () => new Node(), querySelectorAll: () => [] });
  vi.stubGlobal("window", { addEventListener() {} });
  const { pills } = titlebar();
  installSections(pills, new Node());
  expect(pills.children).toHaveLength(5);
  for (const [i, label] of ["Home", "Agents", "Review", "Projects", "Fleet"].entries()) {
    const button = pills.children[i];
    expect(button.attributes["aria-label"]).toBe(label);
    expect(button.title).toContain(label);
    expect(button.attributes["aria-keyshortcuts"]).toContain(String(i + 1));
    expect(button.children[0].attributes["aria-hidden"]).toBe("true");
    expect(button.children[0].innerHTML).toContain("<svg");
    expect(button.children[1].textContent).toBe(label);
  }
});

it("reveals sections opened by shortcuts, hash changes and compact resizing, including group pages", () => {
  const { pills } = titlebar();
  const sub = new Node();
  const events: Record<string, () => void> = {};
  const win = { innerWidth: 420, addEventListener: (name: string, fn: () => void) => { events[name] = fn; } };
  const location = { hash: "#/home" };
  vi.stubGlobal("window", win);
  vi.stubGlobal("location", location);
  vi.stubGlobal("history", { replaceState: (_state: unknown, _title: string, hash: string) => { location.hash = hash; } });
  vi.stubGlobal("document", { createElement: () => new Node(), querySelectorAll: () => pills.children });
  registerSection("tasks", { label: "Tasks", group: "work", mount() {} });
  installSections(pills, new Node(), { sub });

  showPillAt(1);
  const agents = pills.children.find(n => n.dataset.section === "agents")!;
  expect(agents.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  location.hash = "#/tasks";
  events.hashchange();
  expect(sub.querySelector(".section-sub.selected")?.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });

  showSection("home");
  const home = pills.children.find(n => n.dataset.section === "home")!;
  home.scrollIntoView.mockClear();
  win.innerWidth = 1280;
  events.resize();
  expect(home.scrollIntoView).not.toHaveBeenCalled();
  win.innerWidth = 360;
  events.resize();
  expect(home.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
});

it("makes the titlebar tighter only as far as the navigation needs, and wide again", () => {
  vi.stubGlobal("document", { createElement: () => new Node(), querySelectorAll: () => [] });
  vi.stubGlobal("window", { addEventListener() {} });
  const { bar, nav, pills, observed, resized } = titlebar();
  installSections(pills, new Node());
  expect(observed).toEqual([bar, nav, pills]);
  nav.clientWidth = 500;
  // What the navigation needs with no step, with "tight", and with both.
  let needs = [600, 500, 400];
  Object.defineProperty(nav, "scrollWidth", { get: () => needs[bar.classes.size] });
  resized();
  expect([...bar.classes]).toEqual(["tight"]);
  needs = [700, 600, 400];
  resized();
  expect([...bar.classes]).toEqual(["tight", "tighter"]);
  needs = [500, 400, 300];
  resized();
  expect([...bar.classes]).toEqual([]);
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
