// Drives the overview store by hand: the page's /api/overview and /v1/status sockets are replaced by
// ones the spec feeds, so a spec decides exactly which frame arrives and can count what each changes.
import type { Page } from "@playwright/test";

/** Install before `goto`. Every other socket is untouched. */
export async function holdOverview(page: Page) {
  await page.addInitScript(() => {
    const Native = window.WebSocket;
    const held: EventTarget[] = [];
    const status: EventTarget[] = [];
    (window as unknown as { __held: EventTarget[] }).__held = held;
    const w = window as unknown as Record<string, unknown>;
    w.WebSocket = new Proxy(Native, {
      construct(target, args: [string]) {
        const list = { "/api/overview": held, status }[new URL(args[0]).pathname.replace(/^\/hosts\/.*\/v1\//, "")];
        if (!list) return new target(...args);
        const socket = Object.assign(new EventTarget(), { close() { this.dispatchEvent(new Event("close")); }, send() {} });
        list.push(socket);
        return socket;
      },
    });
    /** Deliver one merged overview; returns the milliseconds its listeners and the layout took. */
    w.__push = (merged: unknown) => {
      const data = JSON.stringify({ type: "overview", merged });
      const from = performance.now();
      for (const socket of held) socket.dispatchEvent(new MessageEvent("message", { data }));
      void document.body.offsetHeight;
      return performance.now() - from;
    };
    /** Deliver one status frame, in the Hook's shape, to every open status socket. */
    w.__status = (agentStatus: unknown) => {
      for (const socket of status) socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ agentStatus }) }));
    };
    /** Count DOM changes under `selector` until `__counted()` reads them. */
    let observer: MutationObserver | undefined;
    w.__count = (selector: string) => {
      observer?.disconnect();
      observer = new MutationObserver(() => {});
      for (const node of document.querySelectorAll(selector)) observer.observe(node, { subtree: true, childList: true, attributes: true, characterData: true });
      observer.takeRecords();
    };
    w.__counted = () => (observer?.takeRecords() ?? []).map((r) => {
      const node = (r.target instanceof Element ? r.target : r.target.parentElement) as HTMLElement;
      return `${node.closest("[data-block]")?.getAttribute("data-block") ?? node.closest("[id]")?.id ?? ""}: ${r.type}${r.attributeName ? ` ${r.attributeName}` : ""} ${node.className}`;
    });
  });
}

interface Hooks { __status(agentStatus: unknown): void; __push(merged: unknown): number; __count(selector: string): void; __counted(): string[] }

export const push = async (page: Page, merged: object) => {
  await page.waitForFunction(() => (window as unknown as { __held: EventTarget[] }).__held.length > 0); // the app has connected
  return page.evaluate((m) => (window as unknown as Hooks).__push(m), merged);
};

export const pushStatus = (page: Page, agentStatus: object) =>
  page.evaluate((s) => (window as unknown as Hooks).__status(s), agentStatus);

/** Deliver `merged` and list what it changed under `selector` (synchronously, plus one frame and a task). */
export const changes = (page: Page, merged: object, selector = "body") =>
  page.evaluate(async ([m, s]) => {
    const w = window as unknown as Hooks;
    w.__count(s as string);
    w.__push(m);
    const first = w.__counted();
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    return [...first, ...w.__counted()];
  }, [merged, selector] as const);

/** A merged overview of `computers`, each `{ name, children, ...ComputerOverview fields }`. */
export function mergedOf(computers: Array<{ name: string; children: object[]; [field: string]: unknown }>) {
  return {
    computers: computers.map(({ name, children, ...rest }) => ({
      computer: name, state: "online", updatedAt: "2026-12-22T09:00:00.000Z",
      overview: { groups: [{ id: "1", label: "phren", children }], phren: { version: "0.4.7", capabilities: { transcript: true, prompt: true } } },
      ...rest,
    })),
  };
}
