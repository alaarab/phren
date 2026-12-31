import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeNode {
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Set<(event?: any) => void>>();
  dataset = {};
  style = { setProperty: () => {} };
  className = "";
  text = "";
  hidden = false;
  value = "";
  type = "";
  placeholder = "";
  constructor(public tagName: string, public ownerDocument: FakeDocument) { this.tagName = tagName.toUpperCase(); }
  set textContent(value: string) { this.text = String(value); this.childNodes = []; }
  get textContent(): string { return this.text + this.childNodes.map((node) => node.textContent).join(""); }
  append(...nodes: FakeNode[]) { for (const node of nodes) { node.parentNode = this; this.childNodes.push(node); } }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); }
  getAttribute(name: string) { return this.attrs.has(name) ? this.attrs.get(name)! : null; }
  addEventListener(type: string, fn: (event?: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  dispatch(type: string, event: any = {}) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type, ...event }); }
  all(): FakeNode[] { return [this, ...this.childNodes.flatMap((child) => child.all())]; }
  find(predicate: (node: FakeNode) => boolean): FakeNode | undefined { return this.all().find(predicate); }
  findText(text: string): FakeNode | undefined { return this.all().find((node) => node.textContent.includes(text)); }
}

class FakeDocument {
  documentElement: FakeNode;
  listeners = new Map<string, Set<(event?: any) => void>>();
  constructor() {
    this.documentElement = new FakeNode("html", this);
  }
  createElement(tag: string) { return new FakeNode(tag, this); }
  createTextNode(text: string) { const node = new FakeNode("#text", this); node.text = text; return node; }
  addEventListener(type: string, fn: (event?: any) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  dispatchEvent(event: any) { for (const fn of [...(this.listeners.get(event?.type) ?? [])]) fn(event); }
}

function setup(address?: string) {
  const storage = new Map<string, string>();
  if (address) storage.set("phren.desktop.studio-address", address);
  const doc = new FakeDocument();
  const shell = { studioClose: vi.fn(), studioTest: vi.fn() };
  const win = { phrenDesktop: shell };
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, String(value)); },
    removeItem: (key: string) => { storage.delete(key); },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", win);
  vi.stubGlobal("localStorage", localStorage);
  doc.documentElement.append(new FakeNode("head", doc), new FakeNode("body", doc));
  const page = new FakeNode("div", doc);
  return { doc, shell, storage, page, win };
}

const inputOf = (page: FakeNode) => page.find((node) => node.tagName === "INPUT")!;
const buttonOf = (page: FakeNode, label: string) => page.find((node) => node.tagName === "BUTTON" && node.textContent === label)!;
const noticeOf = (page: FakeNode) => page.find((node) => node.className.includes("settings-notice"))!;

function type(page: FakeNode, value: string) {
  const input = inputOf(page);
  input.value = value;
  input.dispatch("input");
}
function enter(page: FakeNode, value: string) {
  type(page, value);
  inputOf(page).dispatch("keydown", { key: "Enter" });
}

beforeEach(() => { vi.resetModules(); });
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

describe("Settings › Studio", () => {
  it("is empty by default, with the Address field and its texts", async () => {
    const { page } = setup();
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    expect(inputOf(page).value).toBe("");
    expect(inputOf(page).getAttribute("aria-label")).toBe("Address");
    expect(page.findText("Address")).toBeDefined();
    expect(page.findText("Type the Tailscale address of the computer that runs Phren Studio.")).toBeDefined();
    expect(page.findText("Studio is reached over Tailscale only, from devices signed in to your account.")).toBeDefined();
    expect(buttonOf(page, "Test connection")).toBeDefined();
  });

  it("shows a refused address's sentence and keeps the good one saved", async () => {
    const { page, storage } = setup("box.tailnet.ts.net");
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    expect(inputOf(page).value).toBe("box.tailnet.ts.net");
    type(page, "https://my-mac.tailnet.ts.net");
    expect(noticeOf(page).textContent).toBe(
      "Studio needs the computer's Tailscale address, like my-mac.tailnet.ts.net or 100.64.0.1.",
    );
    expect(noticeOf(page).className).toContain("settings-error");
    expect(storage.get("phren.desktop.studio-address")).toBe("box.tailnet.ts.net");
    type(page, "my-mac.tailnet.ts.net:0");
    expect(noticeOf(page).textContent).toBe("The port has to be between 1 and 65535.");
    expect(storage.get("phren.desktop.studio-address")).toBe("box.tailnet.ts.net");
    enter(page, "my-mac.tailnet.ts.net");
    expect(storage.get("phren.desktop.studio-address")).toBe("my-mac.tailnet.ts.net");
    expect(noticeOf(page).hidden).toBe(true);
  });

  it("says Phren Studio answers after a good test", async () => {
    const { page, shell } = setup();
    shell.studioTest.mockResolvedValue({ ok: true });
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    type(page, "my-mac.tailnet.ts.net");
    buttonOf(page, "Test connection").dispatch("click");
    await Promise.resolve();
    await Promise.resolve();
    expect(shell.studioTest).toHaveBeenCalledWith("my-mac.tailnet.ts.net");
    expect(noticeOf(page).textContent).toBe("Phren Studio answers.");
    expect(noticeOf(page).className).not.toContain("settings-error");
  });

  it("drops a late test answer after another address is typed", async () => {
    const { page, shell } = setup();
    let finish!: (value: { ok: boolean }) => void;
    shell.studioTest.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    type(page, "my-mac.tailnet.ts.net");
    buttonOf(page, "Test connection").dispatch("click");
    type(page, "box.tailnet.ts.net");
    finish({ ok: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(page.findText("Phren Studio answers.")).toBeUndefined();
    expect(noticeOf(page).hidden).toBe(true);
    expect(noticeOf(page).textContent).not.toBe("Phren Studio answers.");
  });

  it("closes the open view and clears the preference when the field is emptied", async () => {
    const { page, shell, storage, doc } = setup("my-mac.tailnet.ts.net");
    let detail: string | undefined;
    doc.addEventListener("phren:studio-address", (event: any) => { detail = event.detail; });
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    enter(page, "");
    expect(storage.has("phren.desktop.studio-address")).toBe(false);
    expect(detail).toBe("");
    expect(shell.studioClose).toHaveBeenCalled();
    expect(inputOf(page).value).toBe("");
  });

  it("takes the address once it is whole: on Enter, on leaving the field or after a pause", async () => {
    vi.useFakeTimers();
    const { page, shell, storage, doc } = setup("my-mac.tailnet.ts.net");
    const sent: string[] = [];
    doc.addEventListener("phren:studio-address", (event: any) => { sent.push(event.detail); });
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    const handle = buildStudio(page);
    for (const text of [":8", ":84", ":847", ":8471"]) type(page, `my-mac.tailnet.ts.net${text}`);
    expect(sent).toEqual([]);
    expect(storage.get("phren.desktop.studio-address")).toBe("my-mac.tailnet.ts.net");
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual(["my-mac.tailnet.ts.net:8471"]);
    inputOf(page).dispatch("blur");
    expect(sent).toHaveLength(1);
    type(page, "box.tailnet.ts.net");
    inputOf(page).dispatch("blur");
    enter(page, "box.tailnet.ts.net");
    expect(sent.slice(1)).toEqual(["box.tailnet.ts.net"]);
    // A field that is being emptied to type another one closes nothing yet.
    type(page, "");
    type(page, "100.64.0.1");
    handle.close();
    vi.advanceTimersByTime(5000);
    expect(sent.slice(2)).toEqual(["100.64.0.1"]);
    expect(storage.get("phren.desktop.studio-address")).toBe("100.64.0.1");
    expect(shell.studioClose).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("still sends an empty address in the event when storage cannot be written", async () => {
    const { page, shell, doc } = setup("my-mac.tailnet.ts.net");
    vi.stubGlobal("localStorage", {
      getItem: () => "my-mac.tailnet.ts.net",
      setItem: () => { throw new Error("read only"); },
      removeItem: () => { throw new Error("read only"); },
    });
    let detail: string | undefined;
    doc.addEventListener("phren:studio-address", (event: any) => { detail = event.detail; });
    const { buildStudio } = await import("../ui/sections/settings/studio.js");
    buildStudio(page);
    enter(page, "");
    expect(detail).toBe("");
    expect(shell.studioClose).toHaveBeenCalled();
  });
});
