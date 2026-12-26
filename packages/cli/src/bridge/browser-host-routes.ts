import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { siteOf, type BrowserRegistry } from "./browser-registry.js";
import { HOST_SESSION } from "./browser-host.js";
import { BridgeError, type Json } from "./protocol.js";
import type { BrowserHost } from "./browser-host.js";
import type { Credential, CredentialLookup } from "./browser-credentials.js";

/**
 * The Hook's own browser answers this computer only: a linked computer reaches
 * it by dispatching a task to an agent here (docs/browser-agent.md).
 */
export function requireLocal(request: Pick<IncomingMessage, "headers">): void {
  if (request.headers?.["x-phren-origin"] === "peer") throw new BridgeError(403, "The browser answers only this computer. Dispatch a task to an agent here instead.");
}

const hostAction = z.object({ action: z.enum(["start", "stop"]) }).strict();

export async function browserHostRoute(host: BrowserHost | undefined, method: string, request: Pick<IncomingMessage, "headers">, data: Json | undefined): Promise<unknown> {
  requireLocal(request);
  if (!host) throw new BridgeError(503, "The browser host is unavailable.");
  if (method === "GET") return { host: host.status() };
  const { action } = hostAction.parse(data ?? {});
  if (action === "start") await host.start(); else await host.stop();
  return { host: host.status() };
}

export interface BrowserActDeps {
  host: BrowserHost | undefined;
  /** Whether a phone has ever signed an owner action here, so it can approve one. */
  phonePaired: () => Promise<boolean>;
  /** Hold until the paired phone answers; throws on deny or timeout (owner-confirm.ts). */
  confirm: (title: string, detail: string, closed: Promise<void>) => Promise<void>;
  audit?: (row: Record<string, unknown>) => void;
  /** The owner's password-manager lookup (browser-credentials.ts); undefined when none is set up. */
  credentials?: () => CredentialLookup | undefined;
  /** The phone's live view of the host's browser (browser-registry.ts); undefined when it is not watchable. */
  view?: LiveView;
}

/** The host's browser as the phone sees it. */
export interface LiveView {
  /** Whether the owner has taken over the browser from the phone. */
  controlled(): boolean;
  /** Whether the owner has typed or pasted text into it from the phone. */
  siteOnly(): boolean;
  /** Hand the browser to the owner with a reason; settles when they hand it back. */
  ask(reason: string, timeout: number, signal: AbortSignal): Promise<"no-browser" | "done" | "ended" | "timeout">;
}

const askArgs = z.object({ reason: z.string().trim().min(1).max(500), timeout: z.number().int().min(30).max(1800).default(600) }).strict();
const ASK_OUTCOME: Record<string, string> = {
  done: "The owner handed the browser back. Read the page again before going on.",
  timeout: "The owner did not take over in time. Nothing changed; report what is needed instead.",
  ended: "The ask ended before the owner handed the browser back (the browser closed or the request was cancelled).",
};

const actRequest = z.object({ op: z.string().min(1).max(40), args: z.record(z.string(), z.unknown()).optional() }).strict();
const heldSchema = z.object({ token: z.string().uuid(), category: z.string(), title: z.string().max(400), detail: z.string().max(2000) });

/** What the audit keeps of an action: never typed text or field values, only their size. */
function auditTarget(op: string, args: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = { op };
  if (typeof args.ref === "string") row.ref = args.ref;
  if (typeof args.tab === "number") row.tab = args.tab;
  if (typeof args.text === "string") row.chars = args.text.length;
  if (Array.isArray(args.fields)) row.fields = args.fields.length;
  if (typeof args.url === "string") { try { row.host = new URL(/^[a-z][a-z0-9+.-]*:/i.test(args.url) ? args.url : `https://${args.url}`).host; } catch { /* the host rejects it */ } }
  return row;
}

/**
 * One browser action for an agent. The host judges it; an action that looks
 * like a payment, a send, a delete or a signature comes back held, and goes
 * ahead only after the owner approves it on the paired phone.
 */
export async function browserActRoute(deps: BrowserActDeps, request: Pick<IncomingMessage, "headers">, data: Json | undefined, closed: Promise<void>): Promise<unknown> {
  requireLocal(request);
  if (!deps.host) throw new BridgeError(503, "The browser host is unavailable. Enable it with: phren modules enable browser");
  const { op, args = {} } = actRequest.parse(data ?? {});
  const row = auditTarget(op, args);
  const audit = (extra: Record<string, unknown>) => {
    // An address or an error text can carry what the owner entered from the phone: from then on keep the site only.
    const kept = deps.view?.siteOnly() ? { ...extra, ...(typeof extra.url === "string" ? { url: siteOf(extra.url) } : {}), ...(extra.error === undefined ? {} : { error: "failed" }) } : extra;
    deps.audit?.({ t: new Date().toISOString(), ...row, ...kept });
  };
  if (op === "ask") return askOwner(deps, args, closed, audit);
  // While the owner drives the browser from the phone, the agent waits: nothing it does can race their hands.
  if (deps.view?.controlled()) {
    audit({ decision: "refused", reason: "owner-control" });
    throw new BridgeError(409, "The owner has taken over this browser in the Phren app, so nothing was done. Try again after they hand it back.", { code: "browser-owner-control" });
  }
  try {
    let result = await deps.host.request("act", { op, args }, 90_000) as Record<string, unknown>;
    let approved = false;
    if (result?.needsCredential) {
      // The host names the page's own host; the lookup is for that site and no other.
      const page = z.object({ host: z.string().min(1).max(253), url: z.string().max(8192) }).parse(result.needsCredential);
      row.host = page.host;
      let lookup: CredentialLookup | undefined;
      try { lookup = deps.credentials?.(); } catch (error) { throw new BridgeError(400, error instanceof Error ? error.message : "Invalid credentials.json."); }
      if (!lookup) throw new BridgeError(400, "No password manager is set up for the browser. See docs/browser-agent.md (credentials.json).", { code: "browser-no-credentials" });
      let secret: Credential;
      try { secret = await lookup({ ...page, ...(typeof args.account === "string" ? { account: args.account } : {}) }); }
      catch (error) { throw new BridgeError(422, error instanceof Error ? error.message : "The password manager did not answer."); }
      result = await deps.host.request("act", { op, args, secret }, 90_000) as Record<string, unknown>;
    }
    if (result?.held) {
      const held = heldSchema.parse(result.held);
      row.held = held.category;
      if (!await deps.phonePaired()) {
        audit({ decision: "refused" });
        throw new BridgeError(403, `${held.title}: this needs your approval in the Phren app, and no phone is paired with this computer, so nothing was done.`, { code: "browser-needs-phone" });
      }
      try { await deps.confirm(held.title, held.detail, closed); }
      catch (error) { audit({ decision: error instanceof BridgeError && error.status === 408 ? "timeout" : "denied" }); throw error; }
      result = await deps.host.request("act", { op, args, confirm: held.token }, 90_000) as Record<string, unknown>;
      approved = true;
    }
    audit({ decision: approved ? "approved" : "done", ...(typeof result?.url === "string" ? { url: result.url.slice(0, 300) } : {}) });
    return { ok: true, op, ...(approved ? { approved: true } : {}), result };
  } catch (error) {
    if (!(error instanceof BridgeError && (error.status === 403 || error.status === 408))) audit({ decision: "error", error: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    throw error;
  }
}

/** The phone's view of the host's browser, found in the registry by the session name the host registers under. */
export function hostLiveView(registry: Pick<BrowserRegistry, "liveSession" | "liveSessions" | "controlled" | "siteOnly" | "askOwner">, session = HOST_SESSION): LiveView {
  return {
    // Any browser of that name counts, so a second one cannot hide the one the owner drives.
    controlled: () => registry.liveSessions(session).some(browser => registry.controlled(browser.id)),
    siteOnly: () => registry.liveSessions(session).some(browser => registry.siteOnly(browser.id)),
    ask: async (reason, timeout, signal) => {
      // The browser announces itself to the registry a moment after it starts.
      let browser = registry.liveSession(session);
      for (let waited = 0; !browser && waited < 5_000 && !signal.aborted; waited += 250) {
        await new Promise(done => setTimeout(done, 250));
        browser = registry.liveSession(session);
      }
      return browser ? registry.askOwner(browser.id, reason, timeout, signal) : "no-browser";
    },
  };
}

/** `ask`: the agent hands the browser to the owner (a CAPTCHA, a code sent to them) and waits for it back. */
async function askOwner(deps: BrowserActDeps, raw: Record<string, unknown>, closed: Promise<void>, audit: (extra: Record<string, unknown>) => void): Promise<unknown> {
  const args = askArgs.parse(raw);
  if (!deps.view) throw new BridgeError(503, "The live view is not available on this computer, so the owner cannot take over. Update the Hook: phren bridge update", { code: "browser-no-live-view" });
  if (!await deps.phonePaired()) {
    audit({ decision: "refused" });
    throw new BridgeError(403, "Handing the browser to the owner needs the Phren app, and no phone is paired with this computer.", { code: "browser-needs-phone" });
  }
  // The browser must be running for the phone to show it.
  await deps.host!.start();
  const abort = new AbortController();
  void closed.then(() => abort.abort());
  const outcome = await deps.view.ask(args.reason, args.timeout, abort.signal);
  audit({ decision: outcome });
  if (outcome === "no-browser") throw new BridgeError(503, "The browser is not showing in the Phren app (its watching preload did not load), so the owner cannot take over. Update the Hook: phren bridge update", { code: "browser-no-live-view" });
  return { ok: true, op: "ask", result: { outcome, message: ASK_OUTCOME[outcome] } };
}
