import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/**
 * The browser agent's guardrails (docs/browser-agent.md), as pure functions:
 * which actions wait for the owner's phone, and which hosts a page may reach.
 * They run in the browser host, before Playwright acts, whatever the model says.
 */

export type SensitiveCategory = "payment" | "send" | "delete" | "sign" | "site";
export const CATEGORY_TITLE: Record<SensitiveCategory, string> = {
  payment: "a payment", send: "sending a message", delete: "deleting something", sign: "signing or accepting", site: "a submit on an always-ask site",
};

/** What the host knows about the element an action targets. */
export interface TargetInfo {
  tag: string;
  role?: string;
  type?: string;
  /** Visible text, aria-label, value or title: what a person would read. */
  name: string;
  /** The element submits a form: a submit button, or Enter in one of its fields. */
  submits: boolean;
  /** Field hints from the form it submits: autocomplete, name, id and type of each control. */
  formFields: string[];
  /** The form's action URL, if any. */
  formAction?: string;
  /** Enter in a message box (a textarea or an editable area): it sends, with or without a form. */
  enterSends?: boolean;
}

const PAYMENT_FIELD = /\bcc-(?:number|csc|exp|exp-month|exp-year|name|type)\b|\b(?:card.?number|cardnumber|cvv|cvc|csc|security.?code|iban|routing.?number|account.?number|expir)/i;
const PAYMENT_NAME = /\b(?:pay|pay now|buy|buy now|purchase|place (?:your |my )?order|checkout|check out|complete (?:purchase|order|booking)|confirm (?:purchase|order|payment|booking)|subscribe|donate|transfer|send money|book now|reserve|rent now|add funds|top up|upgrade)\b/i;
const SEND_NAME = /\b(?:send|post|publish|reply|respond|tweet|toot|share|comment|submit (?:review|comment|application|form)|invite|forward|message)\b/i;
const DELETE_NAME = /\b(?:delete|remove|erase|discard|trash|destroy|wipe|deactivate|close (?:my |your )?account|cancel (?:my |your |the )?(?:subscription|account|membership|order|plan|booking|reservation)|unsubscribe|revoke)\b/i;
const SIGN_NAME = /\b(?:e-?sign|sign(?: here| document| now| and (?:submit|send))?|adopt (?:and )?sign|i (?:agree|accept|consent)|agree|accept|consent|authori[sz]e|approve|finish(?:ing)? signing)\b/i;
/** Names that look like the words above but are everyday navigation. */
const HARMLESS = /\b(?:sign (?:in|up|on|out)|log ?(?:in|on|out)|accept (?:all )?cookies|cookie|remove filter|clear filter|share (?:this )?(?:link|page)? ?via|post ?code|postcode|postal|send (?:me )?(?:a |the |new )?(?:code|link|verification|otp)|resend)\b/i;
/** A form with a message body or recipients sends something when it submits. */
const SEND_FIELD = /\b(?:message|comment|reply|body|subject|recipients?|to)\b/i;

/** The category an action waits for the owner on, or undefined when it may go ahead. */
export function sensitiveAction(target: TargetInfo, siteAsks: boolean): SensitiveCategory | undefined {
  if (target.enterSends) return "send";
  const name = target.name.replace(/\s+/g, " ").trim();
  const clickable = target.submits || /^(?:button|a|summary)$/.test(target.tag) || /^(?:button|link|menuitem|tab|option|switch|checkbox|radio)$/.test(target.role ?? "")
    || target.tag === "input" && /^(?:submit|button|image|checkbox|radio|reset)$/.test(target.type ?? "");
  if (!clickable) return undefined;
  if (target.submits && target.formFields.some(field => PAYMENT_FIELD.test(field))) return "payment";
  const plain = HARMLESS.test(name) ? name.replace(HARMLESS, " ") : name;
  if (PAYMENT_NAME.test(plain)) return "payment";
  if (DELETE_NAME.test(plain)) return "delete";
  if (SIGN_NAME.test(plain)) return "sign";
  if (SEND_NAME.test(plain)) return "send";
  if (target.submits && target.formFields.some(field => SEND_FIELD.test(field)) && target.formFields.some(field => /\btextarea\b|\bmessage|\bcomment|\bbody\b/i.test(field))) return "send";
  if (siteAsks && target.submits) return "site";
  return undefined;
}

export const browserPolicySchema = z.object({
  /** When non-empty, only these hosts load at all. */
  allow: z.array(z.string().min(1).max(253)).max(500).default([]),
  /** Never load these; deny wins over allow. */
  deny: z.array(z.string().min(1).max(253)).max(500).default([]),
  /** Every form submit on these hosts waits for the owner. */
  ask: z.array(z.string().min(1).max(253)).max(500).default([]),
}).strict();
export type BrowserPolicy = z.infer<typeof browserPolicySchema>;

/** `<bridge>/browser/policy.json`; missing means no host restrictions. A broken file blocks everything rather than nothing. */
export function readBrowserPolicy(dir: string): BrowserPolicy {
  const file = path.join(dir, "policy.json");
  if (!existsSync(file)) return browserPolicySchema.parse({});
  try { return browserPolicySchema.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch { return { allow: [], deny: ["*"], ask: [] }; }
}

/** `example.com` matches that host and its subdomains; `*.example.com` only subdomains; `*` everything. */
export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, ""), p = pattern.trim().toLowerCase().replace(/\.$/, "");
  if (p === "*") return true;
  if (p.startsWith("*.")) return h.endsWith(p.slice(1));
  return h === p || h.endsWith(`.${p}`);
}

/** Why a URL may not load, or undefined when it may. Only http(s) and about:blank are pages an agent opens. */
export function blockedUrl(raw: string, policy: BrowserPolicy): string | undefined {
  let url: URL;
  try { url = new URL(raw); } catch { return "Not a URL."; }
  if (url.href === "about:blank") return undefined;
  if (url.protocol !== "https:" && url.protocol !== "http:") return `${url.protocol} pages are not opened by the browser agent.`;
  const host = url.hostname;
  if (policy.deny.some(pattern => hostMatches(host, pattern))) return `${host} is on the browser deny list.`;
  if (policy.allow.length && !policy.allow.some(pattern => hostMatches(host, pattern))) return `${host} is not on the browser allow list.`;
  return undefined;
}

export function siteAsks(raw: string, policy: BrowserPolicy): boolean {
  try { const host = new URL(raw).hostname; return policy.ask.some(pattern => hostMatches(host, pattern)); } catch { return false; }
}
