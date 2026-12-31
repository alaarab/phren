import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error plain browser ESM without types
import { areaOnTop } from "../ui/shell/layers.js";

// A tiny DOM with enough events and mutation reporting for the Studio section.
class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<(event?: any) => void>>();
  dataset: Record<string, string>;
  style: Record<string, any> = { setProperty: () => {} };
  className = "";
  text = "";
  _hidden = false;
  disabled = false;
  value = "";
  type = "";
  placeholder = "";
  rel = "";
  href = "";
  constructor(public tagName: string, doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.dataset = new Proxy({}, {
      set: (_target, key, value) => {
        const name = `data-${String(key).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
        this.attrs.set(name, String(value));
        return true;
      },
      get: (_target, key) => this.attrs.get(`data-${String(key).replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`),
    });
  }
  get hidden() { return this._hidden; }
  set hidden(value: boolean) { if (this._hidden !== value) { this._hidden = value; this.ownerDocument.notify(); } }
  set textContent(value: string) { this.text = String(value); this.childNodes = []; }
  get textContent(): string { return this.text + this.childNodes.map((node) => node.textContent).join(""); }
  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (name: string) => names().includes(name),
      add: (name: string) => { if (!names().includes(name)) this.className = [...names(), name].join(" "); this.ownerDocument.notify(); },
      remove: (name: string) => { this.className = names().filter((n) => n !== name).join(" "); this.ownerDocument.notify(); },
    };
  }
  append(...nodes: FakeNode[]) {
    for (const node of nodes) {
      if (node.parentNode) node.parentNode.childNodes = node.parentNode.childNodes.filter((n) => n !== node);
      node.parentNode = this;
      this.childNodes.push(node);
    }
    this.ownerDocument.notify();
  }
  appendChild(node: FakeNode) { this.append(node); return node; }
  replaceChildren(...nodes: FakeNode[]) { this.childNodes = []; this.text = ""; this.append(...nodes); }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((n) => n !== this);
    this.parentNode = null;
    this.ownerDocument.notify();
  }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); this.ownerDocument.notify(); }
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
  removeAttribute(name: string) { this.attrs.delete(name); this.ownerDocument.notify(); }
  addEventListener(type: string, fn: (event?: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (event?: any) => void) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event: any) {
    for (const fn of [...(this.listeners.get(event?.type ?? "click") ?? [])]) fn(event);
  }
  click() { this.dispatchEvent({ type: "click", preventDefault() {}, stopPropagation() {} }); }
  contains(node: FakeNode): boolean { return node === this || this.childNodes.some((child) => child.contains(node)); }
  getBoundingClientRect() { return this._rect ?? { left: 0, top: 0, width: 0, height: 0 }; }
  _rect?: { left: number; top: number; width: number; height: number };
  all(): FakeNode[] { return [this, ...this.childNodes.flatMap((child) => child.all())]; }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector: string): FakeNode[] {
    return this.all().slice(1).filter((node) => matches(node, selector));
  }
}

function matchSimple(node: FakeNode, selector: string): boolean {
  let rest = selector.trim();
  if (!rest) return false;
  if (rest.includes(":not([hidden])")) {
    if (node.hidden || node.getAttribute("hidden") !== null) return false;
    rest = rest.replace(":not([hidden])", "");
  }
  const tag = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(rest);
  if (tag) {
    if (node.tagName !== tag[0].toUpperCase()) return false;
    rest = rest.slice(tag[0].length);
  }
  while (rest.length) {
    if (rest.startsWith(".")) {
      const match = /^\.([a-zA-Z0-9_-]+)/.exec(rest);
      if (!match) return false;
      if (!node.className.split(/\s+/).includes(match[1])) return false;
      rest = rest.slice(match[0].length);
    } else if (rest.startsWith("[")) {
      const match = /^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/.exec(rest);
      if (!match) return false;
      const value = node.getAttribute(match[1]);
      if (match[2] === undefined) { if (value === null) return false; }
      else if (value !== match[2]) return false;
      rest = rest.slice(match[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matches(node: FakeNode, selector: string): boolean {
  return selector.split(",").some((part) => {
    const parts = part.trim().split(/\s+/);
    if (parts.length > 1) {
      if (!matchSimple(node, parts.at(-1)!)) return false;
      let parent = node.parentNode;
      while (parent) {
        if (matchSimple(parent, parts.slice(0, -1).join(" "))) return true;
        parent = parent.parentNode;
      }
      return false;
    }
    return matchSimple(node, part.trim());
  });
}

class FakeDocument {
  documentElement: FakeNode;
  head: FakeNode;
  body: FakeNode;
  defaultView: any;
  listeners = new Map<string, Set<(event?: any) => void>>();
  observers = new Set<{ callback: () => void }>();
  notifying = false;
  constructor() {
    this.documentElement = new FakeNode("html", this);
    this.head = new FakeNode("head", this);
    this.body = new FakeNode("body", this);
    this.documentElement.append(this.head, this.body);
  }
  createElement(tag: string) { return new FakeNode(tag, this); }
  createTextNode(text: string) { const node = new FakeNode("#text", this); node.text = text; return node; }
  getElementById() { return null; }
  querySelector(selector: string) { return this.body.querySelector(selector) ?? this.head.querySelector(selector); }
  querySelectorAll(selector: string) { return [...this.head.querySelectorAll(selector), ...this.body.querySelectorAll(selector)]; }
  addEventListener(type: string, fn: (event?: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: (event?: any) => void) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event: any) {
    for (const fn of [...(this.listeners.get(event?.type) ?? [])]) fn(event);
  }
  elementFromPoint(x: number, y: number): FakeNode | null {
    if (this.hit) return this.hit(x, y);
    let found: FakeNode | null = null;
    const visit = (node: FakeNode) => {
      if (node.hidden || node.getAttribute("hidden") !== null) return;
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && x >= rect.left && x <= rect.left + rect.width && y >= rect.top && y <= rect.top + rect.height) found = node;
      for (const child of node.childNodes) visit(child);
    };
    visit(this.body);
    return found;
  }
  hit?: (x: number, y: number) => FakeNode | null;
  notify() {
    if (this.notifying) return;
    this.notifying = true;
    try {
      for (const observer of [...this.observers]) observer.callback();
    } finally { this.notifying = false; }
  }
}

function setup({ address = "", shell = true }: { address?: string; shell?: boolean } = {}) {
  const storage = new Map<string, string>();
  if (address) storage.set("phren.desktop.studio-address", address);
  const doc = new FakeDocument();
  const stateListeners: Array<(state: any) => void> = [];
  const phrenDesktop = {
    studioOpen: vi.fn(),
    studioBounds: vi.fn(),
    studioHide: vi.fn(),
    studioShow: vi.fn(),
    studioReload: vi.fn(),
    studioClose: vi.fn(),
    studioTest: vi.fn(),
    onStudioState: vi.fn((fn: (state: any) => void) => { stateListeners.push(fn); return () => {}; }),
  };
  const win: any = {
    phrenDesktop: shell ? phrenDesktop : undefined,
    listeners: new Map<string, Set<(event?: any) => void>>(),
    addEventListener(type: string, fn: (event?: any) => void) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (event?: any) => void) { this.listeners.get(type)?.delete(fn); },
    dispatchEvent(event: any) { for (const fn of [...(this.listeners.get(event?.type) ?? [])]) fn(event); },
    MutationObserver: class {
      callback: () => void;
      constructor(callback: () => void) { this.callback = callback; }
      observe() { doc.observers.add(this); }
      disconnect() { doc.observers.delete(this); }
    },
    ResizeObserver: class {
      callback: () => void;
      constructor(callback: () => void) { this.callback = callback; win.resizeObservers.push(this); }
      observe() {}
      disconnect() {}
    },
    resizeObservers: [] as any[],
    rafId: 0,
    rafs: new Map<number, () => void>(),
    requestAnimationFrame(fn: () => void) {
      const id = ++this.rafId;
      this.rafs.set(id, fn);
      return id;
    },
    cancelAnimationFrame(id: number) { this.rafs.delete(id); },
    flushFrame() {
      const callbacks = [...this.rafs.values()];
      this.rafs.clear();
      for (const callback of callbacks) callback();
    },
  };
  doc.defaultView = win;
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("Element", FakeNode);
  const root = doc.createElement("div");
  doc.body.append(root);
  return { doc, win, root, phrenDesktop, stateListeners, storage };
}

function textOf(node: FakeNode): string { return node.textContent; }
function findText(root: FakeNode, text: string): FakeNode | undefined {
  return root.all().find((node) => node.textContent.includes(text));
}
function button(root: FakeNode, label: string): FakeNode | undefined {
  return root.all().find((node) => node.tagName === "BUTTON" && node.textContent === label);
}
function placeArea(root: FakeNode) {
  const area = root.querySelector(".studio-area")!;
  area._rect = { left: 10, top: 50, width: 400, height: 300 };
  return area;
}

describe("area coverage", () => {
  const rect = { left: 0, top: 0, width: 400, height: 200 };
  const area = {
    getBoundingClientRect: () => rect,
    contains: (node: any) => node === area || node?.inside === true,
  };
  const child = { inside: true };
  const overlay = { inside: false };
  const check = (hit: (x: number, y: number) => unknown) => areaOnTop(area, { elementFromPoint: (x: number, y: number) => hit(x, y) });

  it("is on top with nothing over it and with an element inside the area", () => {
    expect(check(() => area)).toBe(true);
    expect(check(() => child)).toBe(true);
  });

  it("is covered in the middle", () => {
    expect(check((x, y) => (Math.abs(x - 200) < 20 && Math.abs(y - 100) < 20 ? overlay : area))).toBe(false);
  });

  it("is covered at only a corner", () => {
    expect(check((x, y) => (x < 20 && y < 20 ? overlay : area))).toBe(false);
  });

  it("is covered by a menu on only the upper edge between the fixed points", () => {
    expect(check((x, y) => (y <= 20 && x >= 100 && x <= 180 ? overlay : area))).toBe(false);
  });

  it("is covered by a 280 x 160 popover in the lower right that touches none of the old points", () => {
    const big = { left: 0, top: 0, width: 800, height: 600 };
    const bigArea = { getBoundingClientRect: () => big, contains: (node: any) => node === bigArea || node?.inside === true };
    const popover = { left: 500, top: 420, width: 280, height: 160 };
    const result = areaOnTop(bigArea, {
      elementFromPoint: (x: number, y: number) =>
        x >= popover.left && x <= popover.left + popover.width && y >= popover.top && y <= popover.top + popover.height ? overlay : bigArea,
    });
    expect(result).toBe(false);
  });

  it("is on top when it reaches the right and lower edge of the window, where the page ends", () => {
    const whole = { left: 0, top: 105, width: 1599, height: 895 };
    const wholeArea = { getBoundingClientRect: () => whole, contains: (node: any) => node === wholeArea };
    const inWindow = (x: number, y: number) => (x >= 0 && y >= 0 && x < 1599 && y < 1000 ? wholeArea : null);
    expect(areaOnTop(wholeArea, { elementFromPoint: inWindow })).toBe(true);
  });

  it("is covered by a 32 px toast 28 px above the lower edge", () => {
    const big = { left: 0, top: 0, width: 800, height: 600 };
    const bigArea = { getBoundingClientRect: () => big, contains: (node: any) => node === bigArea || node?.inside === true };
    const toast = { left: 100, top: 600 - 28 - 32, width: 600, height: 32 };
    const result = areaOnTop(bigArea, {
      elementFromPoint: (x: number, y: number) =>
        x >= toast.left && x <= toast.left + toast.width && y >= toast.top && y <= toast.top + toast.height ? overlay : bigArea,
    });
    expect(result).toBe(false);
  });
});

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Studio section states", () => {
  it("shows the empty prompt and Open Settings when no address is saved", async () => {
    const { root, phrenDesktop, doc } = setup();
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    handle.show();
    expect(textOf(findText(root, "Make pictures, materials and 3D shapes")!)).toContain(
      "Make pictures, materials and 3D shapes with Phren Studio on your own computer.",
    );
    expect(button(root, "Open Settings")).toBeDefined();
    expect(phrenDesktop.studioOpen).not.toHaveBeenCalled();
    expect(doc.querySelector("link[data-studio-css]")).not.toBeNull();
  });

  it("shows the failed sentence with Try again and retries the same address", async () => {
    const { root, phrenDesktop, stateListeners } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    handle.show();
    expect(phrenDesktop.studioOpen).toHaveBeenCalledWith("my-mac.tailnet.ts.net", expect.any(Object));
    expect(findText(root, "Opening Studio")).toBeDefined();
    stateListeners[0]({ state: "failed", message: "Studio does not answer. Is Tailscale on, on this device and on the computer?" });
    expect(textOf(findText(root, "Studio does not answer")!)).toContain(
      "Studio does not answer. Is Tailscale on, on this device and on the computer?",
    );
    expect(button(root, "Try again")).toBeDefined();
    expect(button(root, "Open Settings")).toBeDefined();
    button(root, "Try again")!.click();
    expect(phrenDesktop.studioOpen).toHaveBeenCalledTimes(2);
    expect(findText(root, "Opening Studio")).toBeDefined();
  });

  it("hides the view when the section hides and keeps its page when shown again", async () => {
    const { root, phrenDesktop, stateListeners } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    expect(phrenDesktop.studioShow).toHaveBeenCalled();
    phrenDesktop.studioOpen.mockClear();
    phrenDesktop.studioShow.mockClear();
    handle.hide();
    expect(phrenDesktop.studioHide).toHaveBeenCalled();
    expect(phrenDesktop.studioClose).not.toHaveBeenCalled();
    handle.show();
    expect(phrenDesktop.studioOpen).not.toHaveBeenCalled();
    expect(phrenDesktop.studioShow).toHaveBeenCalled();
  });

  it("hides the view while something covers the area and shows it again when uncovered", async () => {
    const { root, phrenDesktop, stateListeners, doc, win } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    expect(phrenDesktop.studioShow).toHaveBeenCalled();
    phrenDesktop.studioHide.mockClear();
    phrenDesktop.studioShow.mockClear();
    const dialog = doc.createElement("div");
    dialog._rect = { left: 0, top: 0, width: 1000, height: 1000 };
    doc.body.append(dialog);
    win.flushFrame();
    expect(phrenDesktop.studioHide).toHaveBeenCalled();
    expect(phrenDesktop.studioShow).not.toHaveBeenCalled();
    dialog.remove();
    win.flushFrame();
    expect(phrenDesktop.studioShow).toHaveBeenCalled();
    phrenDesktop.studioHide.mockClear();
    phrenDesktop.studioShow.mockClear();
    const menu = doc.createElement("div");
    menu._rect = { left: 10, top: 50, width: 120, height: 60 };
    doc.body.append(menu);
    win.flushFrame();
    expect(phrenDesktop.studioHide).toHaveBeenCalled();
    menu.remove();
    win.flushFrame();
    expect(phrenDesktop.studioShow).toHaveBeenCalled();
  });

  it("says Studio opens in the desktop app without the Electron shell", async () => {
    const { root, phrenDesktop } = setup({ shell: false });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    handle.show();
    expect(findText(root, "Studio opens in the Phren desktop app.")).toBeDefined();
    expect(button(root, "Open Settings")?.hidden).toBe(true);
    expect(phrenDesktop.studioOpen).not.toHaveBeenCalled();
  });

  it("follows the area and the window size with bounds", async () => {
    const { root, phrenDesktop, stateListeners, win } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    const area = root.querySelector(".studio-area")!;
    area._rect = { left: 12.4, top: 48.6, width: 640.2, height: 480.7 };
    handle.show();
    stateListeners[0]({ state: "ready" });
    expect(phrenDesktop.studioBounds).toHaveBeenLastCalledWith({ x: 12, y: 49, width: 640, height: 481 });
    area._rect = { left: 0, top: 0, width: 500, height: 400 };
    win.resizeObservers[0].callback();
    expect(phrenDesktop.studioBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 500, height: 400 });
    area._rect = { left: 1, top: 2, width: 300, height: 250 };
    win.dispatchEvent({ type: "resize" });
    expect(phrenDesktop.studioBounds).toHaveBeenLastCalledWith({ x: 1, y: 2, width: 300, height: 250 });
  });

  it("says whether it is only covered, and gives the keyboard back unless the person types in the app", async () => {
    const { root, phrenDesktop, stateListeners, doc, win } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    const cover = () => {
      const toast = doc.createElement("div");
      toast._rect = { left: 0, top: 0, width: 1000, height: 1000 };
      doc.body.append(toast);
      win.flushFrame();
      expect(phrenDesktop.studioHide).toHaveBeenLastCalledWith(true);
      return () => { toast.remove(); win.flushFrame(); };
    };
    cover()();
    expect(phrenDesktop.studioShow).toHaveBeenLastCalledWith(true);
    const uncover = cover();
    (doc as any).activeElement = { tagName: "TEXTAREA", getClientRects: () => [{}] };
    uncover();
    expect(phrenDesktop.studioShow).toHaveBeenLastCalledWith(false);
    handle.hide();
    expect(phrenDesktop.studioHide).toHaveBeenLastCalledWith(false);
  });

  it("leaves the open page alone while another address is set, until Studio is looked at", async () => {
    const { root, phrenDesktop, stateListeners, doc } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    handle.hide();
    phrenDesktop.studioOpen.mockClear();
    doc.dispatchEvent({ type: "phren:studio-address", detail: "box.tailnet.ts.net" });
    expect(phrenDesktop.studioClose).not.toHaveBeenCalled();
    expect(phrenDesktop.studioOpen).not.toHaveBeenCalled();
    handle.show();
    expect(phrenDesktop.studioOpen).toHaveBeenCalledWith("box.tailnet.ts.net", expect.anything());
  });

  it("closes the view when the address preference is emptied", async () => {
    const { root, phrenDesktop, stateListeners, doc, storage } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    phrenDesktop.studioClose.mockClear();
    storage.delete("phren.desktop.studio-address");
    doc.dispatchEvent({ type: "phren:studio-address", detail: "" });
    expect(phrenDesktop.studioClose).toHaveBeenCalled();
    expect(findText(root, "Make pictures, materials and 3D shapes")).toBeDefined();
  });

  it("uses the address in the event detail even when storage still holds the old one", async () => {
    const { root, phrenDesktop, stateListeners, doc, storage } = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const handle = mountStudio(root);
    placeArea(root);
    handle.show();
    stateListeners[0]({ state: "ready" });
    phrenDesktop.studioClose.mockClear();
    doc.dispatchEvent({ type: "phren:studio-address", detail: "" });
    expect(phrenDesktop.studioClose).toHaveBeenCalled();
    expect(findText(root, "Make pictures, materials and 3D shapes")).toBeDefined();
    expect(storage.get("phren.desktop.studio-address")).toBe("my-mac.tailnet.ts.net");
  });

  it("reopens the address after the shell closes the view while shown, or when shown next, without looping on failure", async () => {
    const visible = setup({ address: "my-mac.tailnet.ts.net" });
    const { mountStudio } = await import("../ui/sections/studio.js");
    const shown = mountStudio(visible.root);
    placeArea(visible.root);
    shown.show();
    visible.stateListeners[0]({ state: "ready" });
    visible.phrenDesktop.studioOpen.mockClear();
    visible.stateListeners[0]({ state: "closed" });
    expect(visible.phrenDesktop.studioOpen).toHaveBeenCalledTimes(1);
    visible.stateListeners[0]({ state: "failed", message: "Studio does not answer." });
    expect(visible.phrenDesktop.studioOpen).toHaveBeenCalledTimes(1);

    const hidden = setup({ address: "my-mac.tailnet.ts.net" });
    const mounted = mountStudio(hidden.root);
    placeArea(hidden.root);
    mounted.show();
    hidden.stateListeners[0]({ state: "ready" });
    mounted.hide();
    hidden.phrenDesktop.studioOpen.mockClear();
    hidden.stateListeners[0]({ state: "closed" });
    expect(hidden.phrenDesktop.studioOpen).not.toHaveBeenCalled();
    mounted.show();
    expect(hidden.phrenDesktop.studioOpen).toHaveBeenCalledTimes(1);
  });
});
