import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { homedir, hostname, networkInterfaces, userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { appendAuthorizedKey, publicComputerKey } from "./computers.js";
import { localHostKeyLine } from "./host-key.js";
import { forcedCommand, install, scopedForcedCommand, scopedGatewayPath } from "./install.js";
import { GATEWAY_SCOPES, type GatewayScope, isGatewayScope, SCOPE_KEY_COMMENT, SCOPE_ROUTES } from "./scoped-gateway.js";
import { PhoneKeys } from "./phone-keys.js";
import { BridgeError, bridgeRoot } from "./protocol.js";

// `phren pair` connects a phone in one scan. The QR code carries where to
// reach this computer, its SSH host key fingerprint, a one-time code and a
// scan secret. The phone makes its own key and posts the public half here
// with an HMAC keyed by the code and the secret (a phone that typed the code
// has only the code, and waits to be allowed at the computer), so neither
// crosses the network; this computer answers with an HMAC over its fingerprint, which lets a phone that typed
// the code by hand trust the host key too. One success, five bad proofs or
// the time limit closes the listener.

const exec = promisify(execFile);
export const PAIR_PORT = 47291;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const MAX_FAILURES = 5;

export function newPairingCode(): string {
  return Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

/** Codes are typed as ABC-234 or abc234; both mean the same code. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function pairingProof(code: string, label: "phone" | "computer", ...parts: string[]): string {
  return createHmac("sha256", `phren-pair-v1:${normalizeCode(code)}`).update([label, ...parts].join("\n")).digest("base64url");
}

/**
 * The secret only the QR code and the phren://pair link carry: 128 random
 * bits, never typed and never sent. The six-character code can be recovered
 * from one captured request (about 30 bits, checked offline against its
 * proof), so a proof made with the code alone always needs the person at the
 * computer; a proof made with this secret shows the phone read the screen.
 */
export function newScanSecret(): string {
  return randomBytes(16).toString("base64url");
}

/** The proof of a phone that scanned: keyed by the code and the scan secret together. */
export function scanProof(code: string, secret: string, label: "phone" | "computer", ...parts: string[]): string {
  return createHmac("sha256", `phren-pair-v2:${normalizeCode(code)}:${secret}`).update([label, ...parts].join("\n")).digest("base64url");
}

function sameProof(expected: string, received: string): boolean {
  const a = Buffer.from(expected), b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The short check a phone that typed the code shows to confirm: the first
 * eight characters of the host key fingerprint, as "abcd efgh". A typed code
 * alone could be guessed by someone on the network during pairing; matching
 * this shows the phone reached this computer. Same as the app's `checkCode`.
 */
export function pairingCheckCode(fingerprint: string | undefined | null): string | null {
  if (!fingerprint?.startsWith("SHA256:")) return null;
  const body = fingerprint.slice("SHA256:".length);
  return body.length >= 8 ? `${body.slice(0, 4)} ${body.slice(4, 8)}` : null;
}

/** OpenSSH's SHA256 fingerprint of a public key line, as the phone computes it. */
export function keyFingerprint(publicKeyLine: string): string | undefined {
  const blob = publicKeyLine.trim().split(/\s+/)[1];
  if (!blob) return undefined;
  return "SHA256:" + createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "");
}

export async function hostFingerprint(file?: string): Promise<string | undefined> {
  return keyFingerprint((file ? await readFile(file, "utf8").catch(() => "") : await localHostKeyLine()) ?? "");
}

/** Addresses the phone can try, best first: Tailscale name and address, then LAN IPv4. */
export async function pairingHosts(): Promise<string[]> {
  const hosts: string[] = [];
  for (const binary of ["tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"]) {
    try {
      const { stdout } = await exec(binary, ["status", "--json", "--peers=false"], { timeout: 3000, maxBuffer: 4 * 1024 * 1024 });
      const self = (JSON.parse(stdout) as { Self?: { DNSName?: string; TailscaleIPs?: string[] } }).Self;
      if (self?.DNSName) hosts.push(self.DNSName.replace(/\.$/, ""));
      const ipv4 = self?.TailscaleIPs?.find(ip => /^\d+\.\d+\.\d+\.\d+$/.test(ip));
      if (ipv4) hosts.push(ipv4);
      break;
    } catch { /* not installed here */ }
  }
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !hosts.includes(entry.address)) hosts.push(entry.address);
    }
  }
  return hosts.slice(0, 5);
}

/** The name people call this computer: macOS's Computer Name, else the host name. */
export async function computerDisplayName(): Promise<string> {
  if (process.platform === "darwin") {
    const name = await exec("scutil", ["--get", "ComputerName"], { timeout: 2000 }).then(({ stdout }) => stdout.trim()).catch(() => "");
    if (name) return name.slice(0, 64);
  }
  return hostname().replace(/\.local$/i, "").split(".")[0] || "Computer";
}

export interface PairingOffer {
  hosts: string[]; port: number; user: string; sshPort: number; fingerprint?: string; code: string; name: string;
  /** The scan secret (`k`); see `newScanSecret`. */
  secret?: string;
}

/** The QR payload; the phone opens phren://pair links from the camera too. */
export function pairingURL(offer: PairingOffer): string {
  const query = new URLSearchParams({ v: "1", h: offer.hosts.join(","), p: String(offer.port), u: offer.user,
    s: String(offer.sshPort), c: offer.code, n: offer.name });
  if (offer.fingerprint) query.set("fp", offer.fingerprint);
  if (offer.secret) query.set("k", offer.secret);
  return `phren://pair?${query.toString()}`;
}

const request = z.object({
  v: z.literal(1), publicKey: z.string().max(512), proof: z.string().max(128),
  device: z.enum(["ios", "android"]).default("ios"), name: z.string().max(80).optional(),
  typed: z.boolean().optional(),
});

export interface Paired { device: "ios" | "android"; name?: string; publicKey: string }

export interface PairingSession { port: number; done: Promise<Paired>; close(): void }

/** A phone that typed the code, waiting for the person at the computer to allow it. */
export interface PairingApproval { device: "ios" | "android"; name?: string; check: string | null }

/** Listen for one phone. Resolves once its key is authorized; rejects on timeout. */
export async function startPairing(options: {
  code: string; user: string; sshPort: number; fingerprint?: string; name: string;
  port?: number; timeoutMs?: number; sshDirectory?: string;
  /** The secret in the QR code. A phone that proves it is authorized at once; without one, no phone is. */
  scanSecret?: string;
  /**
   * Asked before a phone that proved only the code is authorized: the code
   * can be cracked from a captured request, so the person at the computer
   * allows the phone whose key check matches the one it shows. Without it,
   * typed pairing is refused.
   */
  approve?: (phone: PairingApproval) => Promise<boolean>;
  /** Called once, when wrong codes have turned typed pairing off for this session. */
  onTypedOff?: () => void;
}): Promise<PairingSession> {
  let failures = 0, finished = false, claimed = false, timer: NodeJS.Timeout | undefined;
  let approvals: Promise<unknown> = Promise.resolve();
  let resolve!: (paired: Paired) => void, reject!: (error: Error) => void;
  const done = new Promise<Paired>((yes, no) => { resolve = yes; reject = no; });
  const server = createServer((incoming, response) => { void handle(incoming, response); });
  const finish = (error?: Error, paired?: Paired) => {
    if (finished) return;
    finished = true; clearTimeout(timer); server.close();
    if (error) reject(error); else resolve(paired!);
  };
  const reply = (response: ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  };
  async function handle(incoming: IncomingMessage, response: ServerResponse) {
    try {
      if (finished) throw new BridgeError(410, "Pairing is closed. Run phren pair again.");
      if (incoming.method !== "POST" || incoming.url !== "/v1/pair") throw new BridgeError(404, "Not found.");
      // The phone apps send neither header; a web page's request always carries
      // one. Refused before it can count as a wrong code.
      if (incoming.headers.origin !== undefined || incoming.headers["sec-fetch-site"] !== undefined) throw new BridgeError(403, "Pair from the Phren app.");
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of incoming) { size += chunk.length; if (size > 4096) throw new BridgeError(413, "Request is too large."); chunks.push(chunk); }
      const input = request.parse(JSON.parse(Buffer.concat(chunks).toString() || "{}"));
      const publicKey = publicComputerKey(input.publicKey);
      const scanned = options.scanSecret !== undefined
        && sameProof(scanProof(options.code, options.scanSecret, "phone", publicKey), input.proof);
      if (!scanned && !sameProof(pairingProof(options.code, "phone", publicKey), input.proof)) {
        // Wrong codes bound how often the short code can be guessed. They no
        // longer close the session: anyone who could reach the port could
        // cancel pairing with five requests. They turn typed pairing off, and a
        // phone that scans still pairs, since the scan secret cannot be guessed.
        if (++failures === MAX_FAILURES) options.onTypedOff?.();
        throw new BridgeError(403, "That pairing code doesn't match this computer.");
      }
      if (!scanned) {
        if (failures >= MAX_FAILURES) throw new BridgeError(403, "Too many wrong codes were tried on this computer. Scan the pairing code, or run phren pair again.");
        // The code alone never authorizes a key, whatever the request says
        // about itself: `typed` only tells a phone that will wait for the
        // answer from an app that scanned before the scan secret existed and
        // gives up in seconds.
        if (!input.typed) throw new BridgeError(403, "This version of the Phren app can't pair by scanning with this computer. Update the app, or choose Enter code and type the code.");
        // One question at a time, each bound to its own phone: a single answer
        // never allows two keys.
        const ask = approvals.then(() => finished || claimed || incoming.socket.destroyed ? false
          : options.approve ? options.approve({ device: input.device, name: input.name, check: pairingCheckCode(keyFingerprint(publicKey)) }) : false);
        approvals = ask.catch(() => false);
        const allowed = await ask;
        if (finished || claimed) throw new BridgeError(410, "Pairing is closed. Run phren pair again.");
        // A phone that gave up while the question waited gets nothing written.
        if (incoming.socket.destroyed) return;
        if (!allowed) throw new BridgeError(403, "The computer didn't allow this phone. Run phren pair again and allow it there.");
      }
      // Claimed before the key is written, so a phone queued behind this one is
      // told pairing is closed rather than asked about while the write runs.
      if (finished || claimed) throw new BridgeError(410, "Pairing is closed. Run phren pair again.");
      claimed = true;
      const comment = input.device === "android" ? "phren-android" : "phren-iphone";
      const encoded = publicKey.split(" ")[1];
      try {
        await appendAuthorizedKey(`restrict,pty,${forcedCommand} ${publicKey} ${comment}`,
          existing => existing.split(/\s+/).includes(encoded), "This phone key is already authorized with different options.", options.sshDirectory);
      } catch (error) { claimed = false; throw error; }
      reply(response, 200, {
        v: 1, name: options.name, user: options.user, sshPort: options.sshPort, fingerprint: options.fingerprint ?? null,
        proof: scanned ? scanProof(options.code, options.scanSecret!, "computer", options.fingerprint ?? "", publicKey)
          : pairingProof(options.code, "computer", options.fingerprint ?? "", publicKey),
      });
      setImmediate(() => finish(undefined, { device: input.device, name: input.name, publicKey }));
    } catch (error) {
      const status = error instanceof BridgeError ? error.status : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 500;
      reply(response, status, { error: error instanceof z.ZodError ? "Invalid pairing request." : (error as Error).message });
    }
  }
  const listen = (port: number) => new Promise<number>((ok, fail) => {
    server.once("error", fail);
    server.listen(port, () => { server.off("error", fail); ok((server.address() as { port: number }).port); });
  });
  let port: number;
  try { port = await listen(options.port ?? PAIR_PORT); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
    port = await listen(0);
  }
  timer = setTimeout(() => finish(new Error("Pairing timed out. Run phren pair again.")), options.timeoutMs ?? 5 * 60_000);
  return { port, done, close: () => finish(new Error("Pairing cancelled.")) };
}

async function sshListening(port: number): Promise<boolean> {
  return new Promise(ok => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1500 });
    socket.once("connect", () => { socket.destroy(); ok(true); });
    socket.once("timeout", () => { socket.destroy(); ok(false); });
    socket.once("error", () => ok(false));
  });
}

function sshHint(): string {
  return process.platform === "darwin"
    ? "Turn on Remote Login: System Settings → General → Sharing → Remote Login."
    : "Start the SSH server, for example: sudo systemctl enable --now sshd";
}

export const PAIR_USAGE = "phren pair [--minutes <1-30>] [--port <n>] [--no-install] | phren pair --scope gitboy-read|gitboy-write|gitboy-ci --key <public-key-file|-> [--no-install]";

/** The authorized_keys line for a scoped key: no PTY, no forwarding, its own forced command. */
export function scopedKeyLine(scope: GatewayScope, publicKey: string): string {
  const key = publicComputerKey(publicKey);
  const forced = scope === "gitboy-ci" ? `gitboy-ci:${createHash("sha256").update(Buffer.from(key.split(" ")[1], "base64")).digest("hex")}` as const : scope;
  return `restrict,${scopedForcedCommand(forced)} ${key} ${SCOPE_KEY_COMMENT[scope]}`;
}

/** Authorize a server's key for one scope. Options on the supplied line are discarded and rebuilt. */
export async function acceptScopedKey(scope: GatewayScope, input: string, sshDirectory?: string): Promise<string> {
  const raw = input.trim().split("\n").map(line => line.trim()).filter(Boolean);
  if (raw.length !== 1) throw new BridgeError(400, "Supply one ed25519 public key.");
  const at = raw[0].indexOf("ssh-ed25519 ");
  if (at === -1) throw new BridgeError(400, "Supply one ed25519 public key.");
  const line = scopedKeyLine(scope, raw[0].slice(at));
  const encoded = line.split(" ").at(-2)!;
  await appendAuthorizedKey(line, existing => existing.split(/\s+/).includes(encoded),
    "This key is already authorized with different options. Remove its line from authorized_keys first.", sshDirectory);
  return line;
}

async function runScopedPair(args: string[], version: string): Promise<number> {
  let scope: string | undefined, key: string | undefined, installHook = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--scope" && args[i + 1]) scope = args[++i];
    else if (args[i] === "--key" && args[i + 1]) key = args[++i];
    else if (args[i] === "--no-install") installHook = false;
    else { console.error(`Usage: ${PAIR_USAGE}`); return 1; }
  }
  if (!scope || !isGatewayScope(scope)) { console.error(`Unknown scope${scope ? ` "${scope}"` : ""}. Supported: ${GATEWAY_SCOPES.join(", ")}.`); return 1; }
  if (!key) { console.error(`Usage: ${PAIR_USAGE}`); return 1; }
  if (!["darwin", "linux"].includes(process.platform)) { console.error("Scoped keys support macOS and Linux."); return 1; }
  if (!await lstat(scopedGatewayPath()).catch(() => undefined)) {
    if (!installHook) { console.error("This Phren Hook has no scoped gateway yet. Run phren bridge update first."); return 1; }
    console.log("Installing Phren Hook with the scoped gateway…");
    await install(version);
  }
  let text: string;
  if (key === "-") { const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(chunk as Buffer); text = Buffer.concat(chunks).toString("utf8"); }
  else text = await readFile(key, "utf8");
  const line = await acceptScopedKey(scope, text);
  const fingerprint = await hostFingerprint();
  console.log(`Authorized ${SCOPE_KEY_COMMENT[scope]} for ${scope}: ${SCOPE_ROUTES[scope]} only.`);
  console.log(`  ${line}`);
  if (scope === "gitboy-ci") console.log(`  CI reporter id: ${/gitboy-ci:([a-f0-9]{64})/.exec(line)![1]}`);
  console.log(`  SSH user: ${userInfo().username}   host key: ${fingerprint ?? "unknown (no /etc/ssh/ssh_host_ed25519_key.pub)"}`);
  console.log(`  Addresses: ${(await pairingHosts()).join(", ") || "none found"}`);
  console.log(`  Revoke: remove the ${SCOPE_KEY_COMMENT[scope]} line from ${path.join(homedir(), ".ssh/authorized_keys")}.`);
  return 0;
}

/** A name safe to print in a terminal: control and format characters dropped, at most 80 characters. */
export function printableName(name: string): string {
  return name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, "").slice(0, 80);
}

/** How long the terminal waits for an answer: less than the phone waits, so a late yes never authorizes a phone that gave up. */
const APPROVAL_WAIT_MS = 100_000;

/**
 * The terminal's say on a phone that typed the code; no terminal, no typed
 * pairing. No answer in time is no, and Ctrl-C at the question cancels pairing.
 */
async function askToAllow(phone: PairingApproval, cancel: () => void): Promise<boolean> {
  if (!process.stdin.isTTY) {
    console.log("\n  A phone typed the code, but there's no terminal here to allow it. Scan the QR code instead.");
    return false;
  }
  const { createInterface } = await import("node:readline/promises");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), APPROVAL_WAIT_MS);
  prompt.on("SIGINT", () => { abort.abort(); cancel(); });
  try {
    // The name comes from the request: printed without control characters, so
    // it can't hide or forge the check line with terminal escapes.
    const name = phone.name ? printableName(phone.name) : "";
    const who = name ? `"${name}"` : "A phone";
    console.log(`\n  ${who} typed the code. Its screen shows a key check${phone.check ? `; it should be:  ${phone.check}` : "."}`);
    const answer = await prompt.question("  Allow this phone? [y/N] ", { signal: abort.signal });
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    console.log("\n  Not allowed.");
    return false;
  } finally { clearTimeout(timer); prompt.close(); }
}

export async function runPair(args: string[], version: string): Promise<number> {
  if (args.includes("--scope")) return runScopedPair(args, version);
  let minutes = 5, port: number | undefined, installHook = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--minutes" && args[i + 1]) minutes = Number(args[++i]);
    else if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--no-install") installHook = false;
    else { console.error(`Usage: ${PAIR_USAGE}`); return 1; }
  }
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 30 || (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535))) {
    console.error(`Usage: ${PAIR_USAGE}`); return 1;
  }
  if (!["darwin", "linux"].includes(process.platform)) { console.error("Phone pairing supports macOS and Linux."); return 1; }
  if (installHook && !await lstat(path.join(bridgeRoot(), "installed.json")).catch(() => undefined)) {
    console.log("Installing Phren Hook, which your phone talks to…");
    await install(version);
  }
  const sshPort = 22;
  if (!await sshListening(sshPort)) console.log(`\n⚠ SSH isn't answering on this computer. ${sshHint()}\n  Pairing can finish now; the phone connects once SSH is on.`);
  const code = newPairingCode(), scanSecret = newScanSecret();
  const name = await computerDisplayName(), user = userInfo().username, fingerprint = await hostFingerprint();
  const hosts = await pairingHosts();
  if (!hosts.length) { console.error("No network address found. Connect to Wi-Fi or Tailscale and try again."); return 1; }
  let cancelPairing = () => {};
  const session = await startPairing({ code, user, sshPort, fingerprint, name, port, timeoutMs: minutes * 60_000, scanSecret,
    approve: phone => askToAllow(phone, () => cancelPairing()),
    onTypedOff: () => console.log("\n⚠ Five wrong codes were tried, so typing the code is off for this pairing. Scanning still works; run phren pair again to type a code.") });
  cancelPairing = () => session.close();
  const url = pairingURL({ hosts, port: session.port, user, sshPort, fingerprint, code, name, secret: scanSecret });
  const { renderUnicodeCompact } = await import("uqr");
  console.log(`\nConnect your phone to ${name}`);
  console.log("  In the Phren app: Agents → Add computer → Scan pairing code\n");
  console.log(renderUnicodeCompact(url, { border: 2 }));
  const typed = `${code.slice(0, 3)}-${code.slice(3)}`;
  console.log(`\n  Can't scan? Choose "Enter code" and type:  ${hosts[0]}${session.port === PAIR_PORT ? "" : `:${session.port}`}   ${typed}`);
  const check = pairingCheckCode(fingerprint);
  if (check) console.log(`  The phone then asks you to match:  Check: ${check}`);
  if (process.env.WSL_DISTRO_NAME) {
    console.log(`\n  This is WSL: Windows may block inbound port ${session.port} (and SSH) from the phone. If it cannot connect, run once in an admin PowerShell:`);
    console.log(`    New-NetFirewallHyperVRule -Name phren-pair -DisplayName "Phren pairing" -Direction Inbound -VMCreatorId '{40E0AC32-46A5-438A-A0B2-2B479E8F2E90}' -Protocol TCP -LocalPorts ${session.port},22`);
  }
  console.log(`  Waiting for your phone (${minutes} min). Ctrl-C cancels.`);
  const cancel = () => session.close();
  process.once("SIGINT", cancel);
  try {
    const paired = await session.done;
    console.log(`\n✓ Paired ${paired.name ?? "your phone"}. It can reach Phren Hook on ${name} as ${user}.`);
    const wire = paired.publicKey.split(" ")[1];
    if ((await new PhoneKeys().read().catch(() => undefined))?.waiting.some(key => Buffer.from(wire, "base64").subarray(19).toString("base64") === key.raw))
      console.log("  Open Phren on a phone you paired before and say yes to this one. Until then it cannot confirm anything for you.");
    console.log("  To remove it later, run: phren unpair");
    return 0;
  } catch (error) {
    console.error(`\n${(error as Error).message}`);
    return 1;
  } finally { process.off("SIGINT", cancel); }
}
