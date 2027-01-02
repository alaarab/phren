import { createHash, createPublicKey, verify } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { z } from "zod";
import { atomic, BridgeError, bridgeRoot, type Json } from "./protocol.js";
import { OWNER_CONFIRM_HEADER } from "./owner-confirm.js";
import { phoneKeyLines, PhoneKeys, type PhoneKey } from "./phone-keys.js";
import { ownerRequest } from "./request-origin.js";
import { STUDIO_ROUTES } from "./studio-config.js";

/**
 * Owner proof for the actions an agent must not take for itself: release
 * authority, raising a pane's permission mode, making or stopping the
 * conductor, registering for this computer's alerts, linking computers,
 * controlling the Mac's windows (GET and POST), the owner's own browser
 * (start, stop and its live view), the view of the whole screen, the studio,
 * and closing an owner inbox row.
 *
 * Agents run as the same Unix user as the Hook, so no header or local file can
 * tell the owner's phone from an agent's `nc -U hook.sock`. The phone holds its
 * paired SSH key's private half, so it signs these requests with it (the same
 * key that already signs approval rules). Once the Hook has seen one valid
 * signature, unsigned requests to these routes are refused: older apps keep
 * working until the phone starts signing, and after that an agent cannot. The
 * Strict owner routes require a signature from their first request and never
 * start that migration for the others.
 */
export const OWNER_PROOF_HEADER = "x-phren-owner-proof";
const DOMAIN = "phren-owner-request-v1";
const WINDOW_MS = 300_000;
const ISSUE_WRITES = [
  "POST /v1/issues/create", "POST /v1/issues/edit", "POST /v1/issues/comment", "POST /v1/issues/claim", "POST /v1/issues/close",
];
const STUDIO = STUDIO_ROUTES.map(route => `POST /v1/studio/${route}`);
/** Read over and over while a video plays or is being made; the screen view counts here too. Their nonces are
 * kept apart, so they cannot use up the table every other owner action shares. */
const READ_ROUTES = new Set(["POST /v1/studio/file", "POST /v1/studio/job", "POST /v1/studio/jobs"]);
const ROUTES = new Set([
  ...STUDIO,
  "POST /v1/authority", "POST /v1/authority/confirm", "DELETE /v1/authority",
  "POST /v1/agents/permission-mode",
  "POST /v1/conductor/make", "POST /v1/conductor/stop",
  "POST /v1/push/register",
  "POST /v1/sets/link",
  "POST /v1/housekeeping/approve", "POST /v1/housekeeping/dismiss", "POST /v1/housekeeping/restore", "POST /v1/housekeeping/scan",
  ...ISSUE_WRITES,
  "POST /v1/owner-confirms/answer",
  "POST /v1/owner-inbox/close", "POST /v1/owner-inbox/act", "POST /v1/owner-inbox/reopen",
  "GET /v1/mac/windows", "GET /v1/mac/windows/snapshot", "GET /v1/mac/windows/stream",
  "POST /v1/mac/windows/action", "POST /v1/mac/windows/permissions",
  "POST /v1/browser/owner", "GET /v1/browser/owner/stream",
]);
/** New owner routes no older phone depends on: they require proof from the first request. */
const STRICT_ROUTES = new Set([
  ...STUDIO,
  ...ISSUE_WRITES,
  "POST /v1/owner-inbox/close", "POST /v1/owner-inbox/act", "POST /v1/owner-inbox/reopen",
  "GET /v1/mac/windows", "GET /v1/mac/windows/snapshot", "GET /v1/mac/windows/stream",
  "POST /v1/mac/windows/action", "POST /v1/mac/windows/permissions",
  "POST /v1/browser/owner", "GET /v1/browser/owner/stream",
]);
/** A signature an earlier Hook may have seen is refused here: its nonces are gone. */
const FRESH_ROUTES = new Set([...STUDIO, "POST /v1/browser/owner", "GET /v1/browser/owner/stream"]);
/** Phone routes that require proof on the action itself. */
const NO_CONFIRM_ROUTES = new Set([...ISSUE_WRITES, ...STUDIO, "POST /v1/browser/owner", "POST /v1/owner-inbox/close", "POST /v1/owner-inbox/act", "POST /v1/owner-inbox/reopen"]);

/** Everything below this path, known or not: the monitor is part of the path (screen-view.ts). */
const SCREEN_PREFIX = "/v1/screen/";
const isScreenRoute = (pathname: string) => pathname.startsWith(SCREEN_PREFIX);

const payloadSchema = z.object({
  domain: z.literal(DOMAIN), nonce: z.string().uuid(), at: z.string().datetime({ offset: true }),
  method: z.enum(["POST", "DELETE", "GET"]), path: z.string().min(1).max(4096), body: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const envelopeSchema = z.object({ payload: z.string().min(1).max(8192), signature: z.string().min(1).max(128), publicKey: z.string().min(1).max(64) }).strict();

export const ownerProofRoute = (method: string | undefined, pathname: string) => isScreenRoute(pathname) || ROUTES.has(`${method} ${pathname}`);
export const bodyDigest = (raw: Buffer) => createHash("sha256").update(raw).digest("hex");

/** The keys of every paired phone. Which of them count is `PhoneKeys`' to say. */
export const deviceKeys = (authorizedKeys: string): Set<string> => new Set(phoneKeyLines(authorizedKeys).map(key => key.raw));
export interface PairedPhone { key: string; kind: "iphone" | "android" }
const asPaired = (keys: PhoneKey[]): PairedPhone[] => keys.map(key => ({ key: key.raw, kind: key.device === "iPhone" ? "iphone" : "android" }));
/** Every paired phone in this text, also one that waits for a yes. */
export const pairedPhones = (authorizedKeys: string): PairedPhone[] => asPaired(phoneKeyLines(authorizedKeys));
/** The paired phones that count as the owner's: only these may be allowed to see the screen. Throws when that cannot be read. */
export const readOwnerPhones = async (): Promise<PairedPhone[]> => asPaired((await new PhoneKeys().read()).trusted);

export interface OwnerProofOptions {
  root?: string;
  keys?: () => Promise<Set<string>>;
  now?: () => number;
}

export class OwnerProof {
  private seen = new Map<string, number>();
  private reads = new Map<string, number>();
  /** The latest time each phone with a clock ahead of ours has signed, kept on disk: `started` cannot tell those apart. */
  private marks = new Map<string, number>();
  private earlier?: Promise<Map<string, number>>;
  private marking: Promise<void> = Promise.resolve();
  private required?: boolean;
  private readonly started: number;
  constructor(private options: OwnerProofOptions = {}) { this.started = this.now(); }
  private get root() { return this.options.root ?? bridgeRoot(); }
  private get file() { return path.join(this.root, "owner-proof.json"); }
  private now() { return (this.options.now ?? Date.now)(); }
  /** Told when a phone that does not count yet signs something, so that the others are asked about it. */
  newPhone?: (raw: string) => void;
  private async keys(): Promise<{ trusted: Set<string>; waiting: Set<string> }> {
    if (this.options.keys) return { trusted: await this.options.keys(), waiting: new Set() };
    const { trusted, waiting } = await new PhoneKeys({ root: this.root }).read();
    return { trusted: new Set(trusted.map(key => key.raw)), waiting: new Set(waiting.map(key => key.raw)) };
  }

  private get marksFile() { return path.join(this.root, "owner-proof-marks.json"); }
  /** What earlier Hooks wrote down, read once before this one writes. */
  private earlierMarks(): Promise<Map<string, number>> {
    return this.earlier ??= readFile(this.marksFile, "utf8").then(text => {
      const rows = z.record(z.string(), z.number()).safeParse(JSON.parse(text));
      return new Map(Object.entries(rows.success ? rows.data : {}).filter(([, at]) => at > this.started - WINDOW_MS));
    }).catch(() => new Map<string, number>());
  }

  /** Before a request signed ahead of our clock is accepted. Two seconds more, so a stream of them writes rarely. */
  private async mark(phone: string, at: number): Promise<void> {
    if (at > (this.marks.get(phone) ?? 0)) {
      this.marks.set(phone, at + 2_000);
      const write = this.marking.catch(() => {}).then(async () =>
        atomic(this.marksFile, JSON.stringify(Object.fromEntries([...await this.earlierMarks(), ...this.marks]))));
      this.marking = write;
    }
    await this.marking;
  }

  /** Whether a phone has signed before, so unsigned owner actions are refused. */
  async isRequired(): Promise<boolean> {
    if (this.required) return true;
    const info = await lstat(this.file).catch(() => undefined);
    this.required = !!info?.isFile();
    return this.required;
  }

  /**
   * Throws 403 unless an owner-only request may go ahead. Requests that carry
   * an agent or peer origin are left to the route, which refuses them anyway.
   */
  async check(request: Pick<IncomingMessage, "headers" | "method">, pathname: string, data: Json, digest: string | undefined,
    confirm?: () => Promise<void>): Promise<void> {
    await this.signer(request, pathname, data, digest, confirm);
  }

  /** `check`, answering the key that signed; undefined when the request went ahead without a signature. */
  async signer(request: Pick<IncomingMessage, "headers" | "method">, pathname: string, data: Json, digest: string | undefined,
    confirm?: () => Promise<void>): Promise<string | undefined> {
    if (!ownerProofRoute(request.method, pathname) || !ownerRequest(request, data)) return;
    const screen = isScreenRoute(pathname), strict = screen || STRICT_ROUTES.has(`${request.method} ${pathname}`);
    const header = request.headers?.[OWNER_PROOF_HEADER];
    if (typeof header !== "string") {
      if (!strict && !(await this.isRequired())) return;
      // A terminal command asked to wait for the phone (owner-confirm.ts). The
      // phone's answer is itself a signed owner action, so it never waits.
      if (confirm && !screen && !NO_CONFIRM_ROUTES.has(`${request.method} ${pathname}`) && request.headers?.[OWNER_CONFIRM_HEADER] === "wait" && pathname !== "/v1/owner-confirms/answer") { await confirm(); return undefined; }
      throw new BridgeError(403, "Confirm this on your paired phone: this action needs its signature.", { code: "owner-proof-required" });
    }
    const { raw, now } = await this.verify(header, request.method, pathname, digest);
    // A strict route must not flip the migration state for other routes.
    if (!strict && !(await this.isRequired())) {
      await atomic(this.file, JSON.stringify({ since: new Date(now).toISOString(), key: createHash("sha256").update(raw).digest("hex") }));
      this.required = true;
    }
    return raw.toString("base64");
  }

  /** Phones that may say yes on this computer: none means nobody can. */
  async phones(): Promise<number> { return (await this.keys()).trusted.size; }

  /** Whether the phone itself signed this request. False without a signature; one that does not hold is refused. */
  async signed(request: Pick<IncomingMessage, "headers" | "method">, pathname: string, digest: string | undefined): Promise<boolean> {
    const header = request.headers?.[OWNER_PROOF_HEADER];
    if (typeof header !== "string") return false;
    await this.verify(header, request.method, pathname, digest);
    return true;
  }

  private async verify(header: string, method: string | undefined, pathname: string, digest: string | undefined): Promise<{ raw: Buffer; now: number }> {
    const refused = () => new BridgeError(403, "The phone's signature for this action did not verify.", { code: "owner-proof-invalid" });
    let envelope: z.infer<typeof envelopeSchema>, payload: z.infer<typeof payloadSchema>;
    try {
      envelope = envelopeSchema.parse(JSON.parse(Buffer.from(header, "base64url").toString("utf8")));
      payload = payloadSchema.parse(JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8")));
    } catch { throw refused(); }
    const raw = Buffer.from(envelope.publicKey, "base64"), signature = Buffer.from(envelope.signature, "base64");
    const keys = await this.keys(), name = raw.toString("base64"), isNew = keys.waiting.has(name);
    if (raw.length !== 32 || signature.length !== 64 || !(keys.trusted.has(name) || isNew)) throw refused();
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
    if (!verify(null, Buffer.from(envelope.payload, "base64"), key, signature)) throw refused();
    const at = Date.parse(payload.at), now = this.now();
    if (payload.method !== method || payload.path !== pathname || payload.body !== digest || !(Math.abs(now - at) <= WINDOW_MS)) throw refused();
    if (isNew) {
      this.newPhone?.(name);
      throw new BridgeError(403, "This phone is new on this computer. Say yes to it in Phren on a phone you paired before, then try again.", { code: "owner-phone-new" });
    }
    const screen = isScreenRoute(pathname);
    const fresh = screen || FRESH_ROUTES.has(`${method} ${pathname}`), phone = createHash("sha256").update(raw).digest("hex");
    if (fresh && (at < this.started || at <= ((await this.earlierMarks()).get(phone) ?? 0))) throw refused();
    // The path is signed too, so a nonce cannot be used again through the other table.
    const read = screen || READ_ROUTES.has(`${method} ${pathname}`), seen = read ? this.reads : this.seen;
    // Every nonce lives equally long, so the oldest come first.
    for (const [nonce, until] of seen) { if (until >= now) break; seen.delete(nonce); }
    if (seen.has(payload.nonce)) throw refused();
    if (seen.size >= (read ? 16_384 : 4_096)) throw new BridgeError(429, "Too many signed owner actions. Try again in a few minutes.");
    seen.set(payload.nonce, now + 2 * WINDOW_MS);
    if (fresh && at > now) await this.mark(phone, at);
    return { raw, now };
  }
}
