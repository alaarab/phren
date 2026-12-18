import type { IncomingMessage } from "node:http";
import { z } from "zod";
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
}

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
  const audit = (extra: Record<string, unknown>) => deps.audit?.({ t: new Date().toISOString(), ...row, ...extra });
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
