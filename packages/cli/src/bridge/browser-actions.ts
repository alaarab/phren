import { randomUUID } from "node:crypto";
import { mkdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { BrowserContext, Locator, Page, Route } from "@playwright/test";
import { z } from "zod";
import { CATEGORY_TITLE, blockedUrl, readBrowserPolicy, sensitiveAction, siteAsks, type BrowserPolicy, type SensitiveCategory, type TargetInfo } from "./browser-guard.js";
import { browserDir } from "./browser-host-protocol.js";
import { credentialSchema, type Credential } from "./browser-credentials.js";

/**
 * The browser tools' operations, run inside the browser host (docs/browser-agent.md).
 * Agents name elements by the refs `read` hands out; there is no way to click
 * by coordinates, so every click passes the sensitive-action check.
 */

const ref = z.string().regex(/^e[1-9][0-9]{0,5}$/, "A ref from read, such as e12.");
const tab = z.number().int().min(1).max(1_000_000).optional();
export const actSchemas = {
  open: z.object({ url: z.string().min(1).max(8192), newTab: z.boolean().optional() }).strict(),
  read: z.object({ tab, maxChars: z.number().int().min(500).max(100_000).optional() }).strict(),
  click: z.object({ tab, ref }).strict(),
  type: z.object({ tab, ref, text: z.string().max(20_000), submit: z.boolean().optional() }).strict(),
  fill: z.object({ tab, fields: z.array(z.object({ ref, value: z.union([z.string().max(20_000), z.boolean()]) }).strict()).min(1).max(50), submit: ref.optional() }).strict(),
  screenshot: z.object({ tab, fullPage: z.boolean().optional() }).strict(),
  download: z.object({ tab, ref }).strict(),
  tabs: z.object({ action: z.enum(["list", "select", "close"]).default("list"), tab }).strict(),
  login: z.object({ tab, account: z.string().min(1).max(200).optional(), submit: z.boolean().optional() }).strict(),
} as const;
export type ActOp = keyof typeof actSchemas;
export const ACT_OPS = Object.keys(actSchemas) as ActOp[];

export interface Held { token: string; category: SensitiveCategory; title: string; detail: string }
interface PendingHold { op: string; tab: number; refs: string; fingerprint: string; expires: number }

const HOLD_MS = 5 * 60_000;
const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 600 * 1024;
const NAV_TIMEOUT = 30_000;
const ACTION_TIMEOUT = 10_000;
const DOWNLOAD_TIMEOUT = 120_000;
/** How long filled secrets stay known for redaction after a login. */
const SECRET_MS = 60 * 60_000;
/** Secret fields: password inputs, inputs that say they hold one, and fields the login filled. */
const SECRET_FIELDS = "input[type=password],input[autocomplete=current-password],input[autocomplete=new-password],[data-phren-secret]";

/** Runs in the page: tags visible controls and links with refs and returns the page as text. */
function snapshotScript({ maxChars }: { maxChars: number }) {
  for (const old of document.querySelectorAll("[data-phren-ref]")) old.removeAttribute("data-phren-ref");
  const CONTROL = "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[contenteditable=''],[contenteditable=true]";
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "HEAD"]);
  const BLOCK = /^(?:P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|NAV|ASIDE|LI|UL|OL|TABLE|TR|FORM|FIELDSET|DL|DT|DD|BR|HR|PRE|BLOCKQUOTE|FIGURE|DETAILS)$/;
  const parts: string[] = [];
  let n = 0, size = 0, truncated = false;
  const push = (text: string) => { if (truncated) return; if (size + text.length > maxChars) { truncated = true; return; } parts.push(text); size += text.length; };
  const clean = (text: string | null | undefined, max = 160) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const visible = (el: Element) => {
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0 || style.display === "contents";
  };
  const nameOf = (el: HTMLElement) => {
    const labels = (el as HTMLInputElement).labels;
    return clean(el.getAttribute("aria-label") || labels?.[0]?.innerText || el.innerText || el.getAttribute("placeholder")
      || (el instanceof HTMLInputElement && /^(?:submit|button|reset)$/.test(el.type) ? el.value : "") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name"));
  };
  const describe = (el: HTMLElement) => {
    const tag = el.tagName.toLowerCase(), role = el.getAttribute("role");
    const id = `e${++n}`;
    el.setAttribute("data-phren-ref", id);
    const secret = el instanceof HTMLInputElement && (el.type === "password" || /^(?:current|new)-password$/.test(el.autocomplete)) || el.hasAttribute("data-phren-secret");
    let kind = role || tag, extra = "";
    if (el instanceof HTMLAnchorElement) { kind = "link"; extra = ` → ${el.href.slice(0, 200)}`; }
    else if (el instanceof HTMLInputElement) {
      kind = el.type === "checkbox" || el.type === "radio" ? el.type : /^(?:submit|button|reset|image)$/.test(el.type) ? "button" : `input ${el.type}`;
      if (el.type === "checkbox" || el.type === "radio") extra = el.checked ? " (checked)" : "";
      else if (!/^(?:submit|button|reset|image)$/.test(el.type)) extra = secret ? (el.value ? " = (hidden)" : "") : el.value ? ` = "${clean(el.value, 200)}"` : "";
    } else if (el instanceof HTMLTextAreaElement) { kind = "textarea"; extra = el.value ? ` = "${clean(el.value, 200)}"` : ""; }
    else if (el instanceof HTMLSelectElement) { kind = "select"; extra = ` = "${clean(el.selectedOptions[0]?.text, 80)}" options: ${[...el.options].slice(0, 20).map(option => clean(option.text, 40)).join(" | ")}`; }
    if ((el as HTMLInputElement).disabled) extra += " (disabled)";
    push(` [${id} ${kind}] ${nameOf(el)}${extra} `);
  };
  const walk = (node: Node) => {
    if (truncated) return;
    if (node.nodeType === Node.TEXT_NODE) { const text = clean(node.textContent, 2000); if (text) push(`${text} `); return; }
    if (!(node instanceof HTMLElement) || SKIP.has(node.tagName.toUpperCase())) return;
    if (!visible(node)) return;
    if (node.matches(CONTROL)) { describe(node); if (!node.isContentEditable) return; }
    const heading = /^H([1-6])$/.exec(node.tagName);
    if (heading) { push(`\n${"#".repeat(Number(heading[1]))} ${clean(node.innerText, 300)}\n`); return; }
    if (node.tagName === "IFRAME") { push(`\n[frame ${clean((node as HTMLIFrameElement).src, 200)}: not read]\n`); return; }
    const block = BLOCK.test(node.tagName);
    if (block) push("\n");
    for (const child of node.childNodes) walk(child);
    if (block) push("\n");
  };
  if (document.body) walk(document.body);
  const text = parts.join("").replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim();
  return { text, refs: n, truncated };
}

/** Runs in the page: what the guard needs to know about one element, and the state of the form it belongs to. */
function targetScript(el: Element, enter: boolean) {
  const clean = (text: string | null | undefined, max = 200) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  const nameOf = (node: HTMLElement) => clean(node.getAttribute("aria-label") || (node as HTMLInputElement).labels?.[0]?.innerText || node.innerText
    || (node as HTMLInputElement).value || node.getAttribute("title") || node.getAttribute("alt"));
  const secret = (field: Element) => field instanceof HTMLInputElement && (field.type === "password" || /^(?:current|new)-password$/.test(field.autocomplete)) || field.hasAttribute("data-phren-secret");
  const form = (el as HTMLInputElement).form ?? el.closest("form");
  const fields = form ? [...form.querySelectorAll("input,select,textarea")].slice(0, 200) : [];
  const formFields = fields.map(field =>
    [field.tagName.toLowerCase(), field.getAttribute("autocomplete"), field.getAttribute("name"), field.id, field.getAttribute("type"), field.getAttribute("aria-label")].filter(Boolean).join(" "));
  const valueOf = (field: Element) => field instanceof HTMLInputElement && (field.type === "checkbox" || field.type === "radio") ? String(field.checked)
    : secret(field) ? "(hidden)" : (field as HTMLInputElement).value ?? "";
  // What is about to go out: every field's value (passwords as a placeholder), and the ones a person would check.
  const state = fields.map(field => `${field.getAttribute("name") ?? field.id}=${valueOf(field)}`).join("&").slice(0, 4000);
  const highlights = fields.filter(field => !secret(field) && /\b(?:to|recipients?|amount|total|price|sum|quantity|qty|subject|payee|iban)\b/i.test(`${field.getAttribute("name")} ${field.id} ${field.getAttribute("aria-label")}`))
    .slice(0, 4).map(field => `${clean(field.getAttribute("aria-label") || field.getAttribute("name") || field.id, 30)}: ${clean(valueOf(field), 60)}`);
  // The URL a submit goes to. `form.action` can be a field named "action", so read the attribute.
  const actionOf = (attr: string | null | undefined) => { try { return new URL(attr ?? "", document.baseURI).href; } catch { return undefined; } };
  const formAction = form ? actionOf(form.getAttribute("action")) : undefined;
  const editable = el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable || el.getAttribute("role") === "textbox";
  if (enter) {
    // Enter in a field submits its form: judge it by the form's submit buttons. Enter in a message box sends, form or not.
    const buttons = form ? [...form.querySelectorAll("button:not([type=button]):not([type=reset]),input[type=submit],input[type=image]")] as HTMLElement[] : [];
    return { tag: "button", type: "submit", name: buttons.map(nameOf).join(" / "), submits: !!form, enterSends: editable, formFields, formAction, state, highlights };
  }
  const type = el.getAttribute("type")?.toLowerCase() ?? undefined;
  const submits = !!form && (el.tagName === "BUTTON" && (!type || type === "submit") || el.tagName === "INPUT" && (type === "submit" || type === "image"));
  const submitAction = submits && el.hasAttribute("formaction") ? actionOf(el.getAttribute("formaction")) : formAction;
  return { tag: el.tagName.toLowerCase(), role: el.getAttribute("role") ?? undefined, type, name: nameOf(el as HTMLElement), submits, formFields, formAction: submitAction, state, highlights };
}

/** Runs in the page: tags the visible sign-in fields (username, password, one-time code) with this call's nonce. */
function loginFieldsScript(nonce: string) {
  const shown = (el: Element) => { const box = el.getBoundingClientRect(); const style = getComputedStyle(el); return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none"; };
  const inputs = [...document.querySelectorAll("input")].filter(el => !el.disabled && !el.readOnly && shown(el));
  const pass = inputs.find(el => el.type === "password" && el.autocomplete !== "new-password") ?? inputs.find(el => el.type === "password");
  const scope = pass?.form ?? document;
  const candidates = inputs.filter(el => scope === document || el.form === scope);
  const user = candidates.find(el => el.autocomplete === "username") ?? candidates.find(el => el.type === "email")
    ?? candidates.find(el => el.type === "text" && /user|email|login|account|ident/i.test(`${el.name} ${el.id} ${el.getAttribute("aria-label") ?? ""}`));
  const otp = inputs.find(el => el.autocomplete === "one-time-code") ?? inputs.find(el => /\b(?:otp|totp|2fa|mfa|one.?time|verification.?code)\b/i.test(`${el.name} ${el.id} ${el.getAttribute("aria-label") ?? ""}`));
  for (const [el, kind] of [[user, "user"], [pass, "pass"], [otp, "otp"]] as const) el?.setAttribute("data-phren-login", `${nonce}-${kind}`);
  return { username: !!user, password: !!pass, otp: !!otp };
}

export class BrowserActions {
  private ids = new WeakMap<Page, number>();
  private nextTab = 1;
  private current?: Page;
  private holds = new Map<string, PendingHold>();
  private policy: BrowserPolicy = { allow: [], deny: [], ask: [] };
  private routed = false;
  private queue: Promise<unknown> = Promise.resolve();
  /** Values the login filled, kept only to redact them if a page reveals one. */
  private secrets = new Map<string, number>();
  private expectingDownload = false;

  constructor(private readonly context: BrowserContext, private readonly dir = browserDir(), private readonly now = () => Date.now()) {
    const watch = (page: Page) => {
      // Downloads only land through the download tool, under its size and time limits.
      page.on("download", download => { if (!this.expectingDownload) void download.cancel().catch(() => {}); });
      // A navigation that got through anyway (a script, a cached redirect) is taken off the screen.
      // Only web pages: a blocked request's own error page is not something to navigate away from.
      page.on("framenavigated", frame => {
        if (frame === page.mainFrame() && this.routed && /^https?:/.test(frame.url()) && blockedUrl(frame.url(), this.policy)) void page.goto("about:blank").catch(() => {});
      });
    };
    for (const page of context.pages()) watch(page);
    context.on("page", watch);
  }

  /** One action at a time, so a held action's page cannot be changed by another call while it waits. */
  act(raw: unknown): Promise<unknown> {
    const run = this.queue.then(() => this.run(raw));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(raw: unknown): Promise<unknown> {
    // `confirm` and `secret` come only from the Hook, which never takes them from a caller (browser-host-routes.ts).
    const input = z.object({ op: z.enum(ACT_OPS as [ActOp, ...ActOp[]]), args: z.unknown().optional(), confirm: z.string().uuid().optional(), secret: credentialSchema.optional() }).strict().parse(raw);
    await this.applyPolicy();
    const args = actSchemas[input.op].parse(input.args ?? {});
    switch (input.op) {
      case "open": return this.open(args as z.infer<typeof actSchemas.open>);
      case "read": return this.read(args as z.infer<typeof actSchemas.read>);
      case "click": return this.click(args as z.infer<typeof actSchemas.click>, input.confirm);
      case "type": return this.type(args as z.infer<typeof actSchemas.type>, input.confirm);
      case "fill": return this.fill(args as z.infer<typeof actSchemas.fill>, input.confirm);
      case "screenshot": return this.screenshot(args as z.infer<typeof actSchemas.screenshot>);
      case "download": return this.download(args as z.infer<typeof actSchemas.download>, input.confirm);
      case "tabs": return this.tabs(args as z.infer<typeof actSchemas.tabs>);
      case "login": return this.login(args as z.infer<typeof actSchemas.login>, input.secret);
    }
  }

  /** Deny and allow lists apply to every top-level and frame navigation, redirects and popups included. */
  private async applyPolicy(): Promise<void> {
    this.policy = readBrowserPolicy(this.dir);
    const restricted = this.policy.allow.length > 0 || this.policy.deny.length > 0;
    // Routing turns off the HTTP cache, so only a browser with lists pays for it.
    if (restricted && !this.routed) { await this.context.route("**/*", this.guardRoute); this.routed = true; }
    else if (!restricted && this.routed) { await this.context.unroute("**/*", this.guardRoute); this.routed = false; }
  }

  private guardRoute = async (route: Route) => {
    const request = route.request();
    if (!request.isNavigationRequest()) { await route.fallback(); return; }
    if (blockedUrl(request.url(), this.policy)) { await route.abort("blockedbyclient"); return; }
    // Playwright routes only the first URL of a redirect chain, so take redirects one hop at a time:
    // the browser follows a fulfilled redirect with a new request, which comes back through here.
    const response = await route.fetch({ maxRedirects: 0, timeout: NAV_TIMEOUT }).catch(() => undefined);
    if (!response) { await route.abort("failed").catch(() => {}); return; }
    const location = response.status() >= 300 && response.status() < 400 ? response.headers().location : undefined;
    let next: string | undefined;
    try { next = location ? new URL(location, request.url()).href : undefined; } catch { next = undefined; }
    if (next && blockedUrl(next, this.policy)) { await route.abort("blockedbyclient"); return; }
    await route.fulfill({ response });
  };

  private tabId(page: Page): number {
    let id = this.ids.get(page);
    if (!id) { id = this.nextTab++; this.ids.set(page, id); }
    return id;
  }

  private page(id?: number): Page {
    const pages = this.context.pages().filter(page => !page.isClosed());
    if (id !== undefined) {
      const page = pages.find(candidate => this.tabId(candidate) === id);
      if (!page) throw new Error(`No tab ${id}. List tabs with the tabs operation.`);
      return this.current = page;
    }
    if (this.current && !this.current.isClosed()) return this.current;
    const page = pages.at(-1);
    if (!page) throw new Error("No tab is open. Open a page first.");
    return this.current = page;
  }

  private async where(page: Page) {
    // The title is the page's own text: kept short and on one line.
    const title = (await page.title().catch(() => "")).replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);
    return { tab: this.tabId(page), url: page.url(), title };
  }

  private knownSecrets(): string[] {
    for (const [value, at] of this.secrets) if (this.now() - at > SECRET_MS) this.secrets.delete(value);
    return [...this.secrets.keys()];
  }

  private checkUrl(url: string): void {
    const blocked = blockedUrl(url, this.policy);
    if (blocked) throw new Error(blocked);
  }

  private async open(args: z.infer<typeof actSchemas.open>) {
    const url = /^[a-z][a-z0-9+.-]*:/i.test(args.url) ? args.url : `https://${args.url}`;
    this.checkUrl(url);
    const page = args.newTab ? await this.context.newPage() : this.page();
    this.current = page;
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    return this.where(page);
  }

  private async read(args: z.infer<typeof actSchemas.read>) {
    const page = this.page(args.tab);
    const snapshot = await page.evaluate(snapshotScript, { maxChars: args.maxChars ?? 20_000 });
    // A filled password the page later shows in plain text (a "show password" toggle) is still hidden.
    for (const value of this.knownSecrets()) if (value.length >= 4) snapshot.text = snapshot.text.split(value).join("(hidden)");
    return { ...await this.where(page), ...snapshot };
  }

  private async locate(page: Page, ref: string) {
    const locator = page.locator(`[data-phren-ref="${ref}"]`);
    if (await locator.count() !== 1) throw new Error(`${ref} is not on the page any more. Read the page again for fresh refs.`);
    return locator;
  }

  /** What the element is and whether acting on it waits for the owner. */
  private async judge(page: Page, locator: Locator, enter: boolean): Promise<{ target: TargetInfo & { state?: string; highlights?: string[] }; category?: SensitiveCategory }> {
    const target = await locator.evaluate(targetScript, enter) as TargetInfo & { state?: string; highlights?: string[] };
    if (target.formAction) this.checkUrl(target.formAction);
    return { target, category: sensitiveAction(target, siteAsks(page.url(), this.policy)) };
  }

  /**
   * Hold an action the owner must approve: the first call returns `held` with a
   * one-time token the Hook redeems after the phone says yes. The token is
   * bound to the tab, the elements, the page, the form's current values and the
   * text about to be entered, so anything that changed in between is refused.
   */
  private async guard(page: Page, op: string, items: { ref: string; enter: boolean }[], pending: unknown, confirm: string | undefined, verb: string): Promise<Held | undefined> {
    const judged = [];
    for (const item of items) judged.push({ ...item, ...await this.judge(page, await this.locate(page, item.ref), item.enter) });
    const first = judged.find(entry => entry.category);
    if (!first?.category) return undefined;
    const category = first.category, target = first.target;
    const tabId = this.tabId(page), refs = items.map(item => item.ref).join(",");
    const fingerprint = JSON.stringify([page.url(), judged.map(entry => entry.target), pending]);
    for (const [token, hold] of this.holds) if (hold.expires < this.now()) this.holds.delete(token);
    if (confirm) {
      const hold = this.holds.get(confirm);
      this.holds.delete(confirm);
      if (hold && hold.op === op && hold.tab === tabId && hold.refs === refs && hold.fingerprint === fingerprint) return undefined;
      throw new Error("The page changed after this was approved, so nothing was done. Read the page and try again.");
    }
    // Only the few most recent holds stay redeemable.
    while (this.holds.size >= 16) this.holds.delete(this.holds.keys().next().value as string);
    const token = randomUUID();
    this.holds.set(token, { op, tab: tabId, refs, fingerprint, expires: this.now() + HOLD_MS });
    let host = "";
    try { host = new URL(page.url()).host; } catch { /* about:blank */ }
    const label = target.name ? `“${target.name.slice(0, 80)}”` : target.enterSends ? "Enter in a message box" : `a ${target.tag}`;
    const text = typeof pending === "string" && pending ? ` Text: “${pending.replace(/\s+/g, " ").slice(0, 160)}”.` : "";
    const values = target.highlights?.length ? ` ${target.highlights.join("; ")}.` : "";
    return { token, category, title: `Browser: ${verb} ${label}${host ? ` on ${host}` : ""}`,
      detail: `Waiting because this looks like ${CATEGORY_TITLE[category]}.${text}${values} ${page.url().slice(0, 300)}`.trim() };
  }

  private async settle(page: Page): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout: 5_000 }).catch(() => {});
  }

  private async click(args: z.infer<typeof actSchemas.click>, confirm?: string) {
    const page = this.page(args.tab);
    const locator = await this.locate(page, args.ref);
    const held = await this.guard(page, "click", [{ ref: args.ref, enter: false }], undefined, confirm, "click");
    if (held) return { held };
    const before = new Set(this.context.pages());
    // A link or form aimed at a new tab: wait for that tab rather than racing it.
    const newTab = await locator.evaluate(el => { const target = (el.closest("a,area") as HTMLAnchorElement | null)?.target ?? (el as HTMLButtonElement).form?.target; return !!target && target !== "_self" && target !== "_top" && target !== "_parent"; });
    const popup = newTab ? this.context.waitForEvent("page", { timeout: 5_000 }).catch(() => undefined) : undefined;
    await locator.click({ timeout: ACTION_TIMEOUT });
    await popup;
    await this.settle(page);
    // A click that opened a tab moves the agent to it.
    const opened = this.context.pages().find(candidate => !before.has(candidate) && !candidate.isClosed());
    if (opened) { this.current = opened; await this.settle(opened); }
    return this.where(opened ?? page);
  }

  private async refuseSecret(page: Page, ref: string): Promise<void> {
    const secret = await page.locator(`[data-phren-ref="${ref}"]`).evaluate((el, selector) => el.matches(selector), SECRET_FIELDS);
    if (secret) throw new Error("Passwords are never typed by agents. Use the login tool, which fills them from the password manager.");
  }

  private async setValue(page: Page, ref: string, value: string | boolean): Promise<void> {
    const locator = await this.locate(page, ref);
    await this.refuseSecret(page, ref);
    const kind = await locator.evaluate(el => el instanceof HTMLSelectElement ? "select" : el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio") ? "check" : "text");
    if (kind === "check") await locator.setChecked(value === true || value === "true", { timeout: ACTION_TIMEOUT });
    else if (kind === "select") await locator.selectOption({ label: String(value) }, { timeout: ACTION_TIMEOUT }).catch(() => locator.selectOption(String(value), { timeout: ACTION_TIMEOUT }));
    else await locator.fill(String(value), { timeout: ACTION_TIMEOUT });
  }

  private async type(args: z.infer<typeof actSchemas.type>, confirm?: string) {
    const page = this.page(args.tab);
    await this.locate(page, args.ref);
    await this.refuseSecret(page, args.ref);
    if (args.submit) {
      const held = await this.guard(page, "type", [{ ref: args.ref, enter: true }], args.text, confirm, "press Enter after typing into");
      if (held) return { held };
    }
    const locator = await this.locate(page, args.ref);
    await locator.fill(args.text, { timeout: ACTION_TIMEOUT });
    if (args.submit) { await locator.press("Enter", { timeout: ACTION_TIMEOUT }); await this.settle(page); }
    return this.where(page);
  }

  private async fill(args: z.infer<typeof actSchemas.fill>, confirm?: string) {
    const page = this.page(args.tab);
    for (const field of args.fields) { await this.locate(page, field.ref); await this.refuseSecret(page, field.ref); }
    // Checkboxes and radios are judged like clicks ("I agree"), and the submit like a click;
    // all before any field changes, so a refusal leaves the form as it was.
    const toggles = [];
    for (const field of args.fields) {
      const toggle = await (await this.locate(page, field.ref)).evaluate(el => el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio"));
      if (toggle) toggles.push({ ref: field.ref, enter: false });
    }
    const items = [...toggles, ...(args.submit ? [{ ref: args.submit, enter: false }] : [])];
    if (items.length) {
      const held = await this.guard(page, "fill", items, args.fields, confirm, args.submit ? "fill in the form and press" : "tick");
      if (held) return { held };
    }
    for (const field of args.fields) await this.setValue(page, field.ref, field.value);
    if (args.submit) { await (await this.locate(page, args.submit)).click({ timeout: ACTION_TIMEOUT }); await this.settle(page); }
    return { ...await this.where(page), filled: args.fields.length };
  }

  private async screenshot(args: z.infer<typeof actSchemas.screenshot>) {
    const page = this.page(args.tab);
    // Also mask any field now showing a value the login filled.
    const secrets = this.knownSecrets();
    if (secrets.length) await page.evaluate(values => { for (const el of document.querySelectorAll("input,textarea")) if (values.includes((el as HTMLInputElement).value)) el.setAttribute("data-phren-secret", ""); }, secrets).catch(() => {});
    const mask = [page.locator(SECRET_FIELDS)];
    let jpeg = await page.screenshot({ type: "jpeg", quality: 70, fullPage: args.fullPage ?? false, timeout: NAV_TIMEOUT, mask });
    // The Hook's answers stay under a megabyte: a long page comes back as its first screen, smaller.
    if (jpeg.length > MAX_SCREENSHOT_BYTES) jpeg = await page.screenshot({ type: "jpeg", quality: 40, timeout: NAV_TIMEOUT, mask });
    return { ...await this.where(page), jpeg: jpeg.toString("base64") };
  }

  private async download(args: z.infer<typeof actSchemas.download>, confirm?: string) {
    const page = this.page(args.tab);
    const locator = await this.locate(page, args.ref);
    const held = await this.guard(page, "download", [{ ref: args.ref, enter: false }], undefined, confirm, "download from");
    if (held) return { held };
    this.expectingDownload = true;
    let download;
    try { [download] = await Promise.all([page.waitForEvent("download", { timeout: NAV_TIMEOUT }), locator.click({ timeout: ACTION_TIMEOUT })]); }
    finally { this.expectingDownload = false; }
    const folder = path.join(this.dir, "downloads");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const name = download.suggestedFilename().replace(/[^A-Za-z0-9._ -]/g, "_").replace(/^\.+/, "_").slice(0, 120) || "download";
    const file = path.join(folder, `${new Date(this.now()).toISOString().replace(/[:.]/g, "-")}-${name}`);
    // A download that takes longer than two minutes is cancelled rather than left to fill the disk.
    const timer = setTimeout(() => void download.cancel().catch(() => {}), DOWNLOAD_TIMEOUT);
    try { await download.saveAs(file); } catch { throw new Error(`The download did not finish within ${DOWNLOAD_TIMEOUT / 1000} s and was cancelled.`); }
    finally { clearTimeout(timer); }
    const bytes = statSync(file).size;
    if (bytes > MAX_DOWNLOAD_BYTES) { unlinkSync(file); throw new Error(`The download is larger than ${MAX_DOWNLOAD_BYTES / 1024 / 1024} MB and was discarded.`); }
    return { ...await this.where(page), file, bytes, name };
  }

  /**
   * Fill a login from the password manager. Without a secret it names the page's
   * host, the only site the Hook looks a login up for; with one it fills the
   * page's own username, password and one-time code fields and keeps nothing.
   */
  private async login(args: z.infer<typeof actSchemas.login>, secret?: Credential) {
    const page = this.page(args.tab);
    let url: URL;
    try { url = new URL(page.url()); } catch { throw new Error("Open the login page first."); }
    const loopback = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error("Logins are filled only on https pages.");
    // Tags that only this call knows, so the page cannot point them at fields of its choosing.
    const nonce = randomUUID();
    const found = await page.evaluate(loginFieldsScript, nonce);
    if (!found.password) throw new Error("No visible password field on this page. Open the sign-in form first.");
    if (!secret) return { needsCredential: { host: url.hostname, url: `${url.origin}${url.pathname}` } };
    const field = (kind: string) => page.locator(`[data-phren-login="${nonce}-${kind}"]`);
    // A form that does more than sign in is not submitted on a login's say-so.
    if (args.submit && (await this.judge(page, field("pass"), true)).category)
      throw new Error("This form looks like more than a sign-in, so the login was not filled. Fill it without submit, then press its button with browser_click.");
    const filled: string[] = [];
    if (found.username && secret.username) { await field("user").fill(secret.username, { timeout: ACTION_TIMEOUT }); filled.push("username"); }
    await field("pass").fill(secret.password, { timeout: ACTION_TIMEOUT }); filled.push("password");
    this.secrets.set(secret.password, this.now());
    if (secret.totp) this.secrets.set(secret.totp, this.now());
    if (found.otp && secret.totp) { await field("otp").fill(secret.totp, { timeout: ACTION_TIMEOUT }); filled.push("one-time code"); }
    // Filled values stay hidden from read and masked in screenshots.
    await page.evaluate(tag => { for (const el of document.querySelectorAll(`[data-phren-login^="${tag}-"]`)) el.setAttribute("data-phren-secret", ""); }, nonce);
    if (args.submit) { await field("pass").press("Enter", { timeout: ACTION_TIMEOUT }); await this.settle(page); }
    return { ...await this.where(page), filled };
  }

  private async tabs(args: z.infer<typeof actSchemas.tabs>) {
    if (args.action === "select") { if (args.tab === undefined) throw new Error("Name the tab to select."); this.page(args.tab); }
    else if (args.action === "close") { const page = this.page(args.tab); await page.close(); if (this.current === page) this.current = undefined; }
    const pages = this.context.pages().filter(page => !page.isClosed());
    const current = this.current && !this.current.isClosed() ? this.current : pages.at(-1);
    return { tabs: await Promise.all(pages.map(async page => ({ ...await this.where(page), current: page === current }))) };
  }
}
