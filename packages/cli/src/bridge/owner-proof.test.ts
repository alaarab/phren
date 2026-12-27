import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bodyDigest, deviceKeys, OWNER_PROOF_HEADER, OwnerProof } from "./owner-proof.js";

function phone() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  return { privateKey, raw: raw.toString("base64") };
}
type Phone = ReturnType<typeof phone>;
function signed(device: Phone, fields: Partial<{ method: string; path: string; body: string; at: string; nonce: string }> = {}) {
  const payload = Buffer.from(JSON.stringify({
    domain: "phren-owner-request-v1", nonce: fields.nonce ?? randomUUID(), at: fields.at ?? new Date(NOW).toISOString(),
    method: fields.method ?? "POST", path: fields.path ?? "/v1/authority", body: fields.body ?? bodyDigest(Buffer.from(BODY)),
  }));
  return Buffer.from(JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, device.privateKey).toString("base64"), publicKey: device.raw })).toString("base64url");
}
const NOW = Date.parse("2026-11-14T12:00:00Z");
const BODY = '{"project":"phren","release":"go"}';
const request = (proof?: string, method = "POST") => ({ method, headers: proof ? { [OWNER_PROOF_HEADER]: proof } : {} });

describe("owner proof", () => {
  let root: string, owner: Phone, proof: OwnerProof;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "owner-proof-"));
    owner = phone();
    proof = new OwnerProof({ root, keys: async () => new Set([owner.raw]), now: () => NOW });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));
  const check = (proofHeader: string | undefined, data: Record<string, unknown> = {}, pathname = "/v1/authority", digest = bodyDigest(Buffer.from(BODY))) =>
    proof.check(request(proofHeader), pathname, data, digest);

  it("lets unsigned owner actions through until the phone first signs, then refuses them", async () => {
    await expect(check(undefined)).resolves.toBeUndefined();
    await expect(check(signed(owner))).resolves.toBeUndefined();
    // Windows has no POSIX mode bits.
    if (process.platform !== "win32") expect((await stat(path.join(root, "owner-proof.json"))).mode & 0o077).toBe(0);
    await expect(check(undefined)).rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    // A new Hook process reads the same state.
    const restarted = new OwnerProof({ root, keys: async () => new Set([owner.raw]), now: () => NOW });
    await expect(restarted.check(request(undefined), "/v1/agents/permission-mode", {}, "x")).rejects.toMatchObject({ status: 403 });
  });

  it("refuses a signature for the owner's browser from before this Hook started", async () => {
    const digest = bodyDigest(Buffer.from('{"action":"start"}')), at = "/v1/browser/owner";
    const before = signed(owner, { path: at, body: digest, at: new Date(NOW - 1_000).toISOString() });
    await expect(check(before, {}, at, digest)).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
    await expect(check(signed(owner, { path: at, body: digest }), {}, at, digest)).resolves.toBeUndefined();
  });

  it("refuses a signature again after a restart when the phone's clock is ahead", async () => {
    const at = "/v1/studio/job", digest = bodyDigest(Buffer.from("{}")), second = phone(), keys = async () => new Set([owner.raw, second.raw]);
    const ahead = (ms: number, device = owner) => signed(device, { path: at, body: digest, at: new Date(NOW + ms).toISOString() });
    const hook = (now: number) => new OwnerProof({ root, keys, now: () => now });
    const first = hook(NOW), used = ahead(60_000);
    await first.check(request(used), at, {}, digest);
    const next = hook(NOW + 5_000);
    await expect(next.check(request(used), at, {}, digest)).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
    // The same phone goes on, a second one with a right clock is not affected, and a third Hook still knows.
    await next.check(request(ahead(65_000)), at, {}, digest);
    await next.check(request(ahead(5_000, second)), at, {}, digest);
    await expect(hook(NOW + 10_000).check(request(used), at, {}, digest)).rejects.toMatchObject({ status: 403 });
    if (process.platform !== "win32") expect((await stat(path.join(root, "owner-proof-marks.json"))).mode & 0o077).toBe(0);
  });

  it("counts the studio's repeated reads apart, so they never block another owner action", async () => {
    const digest = bodyDigest(Buffer.from("{}")), read = (nonce: string = randomUUID(), at = "/v1/studio/file") => check(signed(owner, { path: at, body: digest, nonce }), {}, at, digest);
    const nonce = randomUUID();
    await read(nonce);
    await expect(read(nonce)).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
    await expect(read(nonce, "/v1/studio/job")).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
    for (let count = 1; count < 16_384; count++) (proof as unknown as { reads: Map<string, number> }).reads.set(String(count), NOW + 600_000);
    await expect(read()).rejects.toMatchObject({ status: 429 });
    await expect(check(signed(owner))).resolves.toBeUndefined();
    await expect(check(signed(owner, { path: "/v1/studio/start", body: digest }), {}, "/v1/studio/start", digest)).resolves.toBeUndefined();
  });

  it("refuses a signature from another key, for another request, stale, or replayed", async () => {
    const stranger = phone();
    await expect(check(signed(stranger))).rejects.toMatchObject({ details: { code: "owner-proof-invalid" } });
    await expect(check(signed(owner, { path: "/v1/conductor/make" }))).rejects.toMatchObject({ status: 403 });
    await expect(check(signed(owner, { method: "DELETE" }))).rejects.toMatchObject({ status: 403 });
    await expect(check(signed(owner), {}, "/v1/authority", bodyDigest(Buffer.from('{"project":"other"}')))).rejects.toMatchObject({ status: 403 });
    await expect(check(signed(owner, { at: new Date(NOW - 301_000).toISOString() }))).rejects.toMatchObject({ status: 403 });
    await expect(check("not-a-proof")).rejects.toMatchObject({ status: 403 });
    const once = signed(owner);
    await expect(check(once)).resolves.toBeUndefined();
    await expect(check(once)).rejects.toMatchObject({ status: 403 });
  });

  it("leaves other routes and agent or peer requests to the route's own rules", async () => {
    await check(signed(owner));
    await expect(check(undefined, {}, "/v1/prompt")).resolves.toBeUndefined();
    await expect(check(undefined, { origin: { pane: "1" } })).resolves.toBeUndefined();
    await expect(proof.check({ method: "POST", headers: { "x-phren-origin": "peer" } }, "/v1/authority", {}, "x")).resolves.toBeUndefined();
    // Removing a phone's notifications stays possible from `phren unpair`.
    await expect(check(undefined, {}, "/v1/push/forget")).resolves.toBeUndefined();
  });

  it("covers the Mac window routes, GET included, once a phone has signed", async () => {
    await check(signed(owner));
    const empty = bodyDigest(Buffer.alloc(0));
    const get = (proofHeader?: string) => proof.check(request(proofHeader, "GET"), "/v1/mac/windows", {}, empty);
    await expect(get(undefined)).rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    // GETs have no body, so the signed digest is of zero bytes; the query is not part of the path.
    const proofHeader = signed(owner, { method: "GET", path: "/v1/mac/windows", body: empty });
    await expect(get(proofHeader)).resolves.toBeUndefined();
    await expect(proof.check(request(undefined, "GET"), "/v1/mac/windows/snapshot", {}, empty)).rejects.toMatchObject({ status: 403 });
    // The stream is a GET upgrade with no body: the same empty digest and the proof header on the upgrade request.
    await expect(proof.check(request(undefined, "GET"), "/v1/mac/windows/stream", {}, empty))
      .rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    const streamProof = signed(owner, { method: "GET", path: "/v1/mac/windows/stream", body: empty });
    await expect(proof.check(request(streamProof, "GET"), "/v1/mac/windows/stream", {}, empty)).resolves.toBeUndefined();
    for (const [pathname, digest] of [["/v1/mac/windows/action", bodyDigest(Buffer.from(BODY))], ["/v1/mac/windows/permissions", bodyDigest(Buffer.from(BODY))]] as const) {
      await expect(proof.check(request(undefined), pathname, {}, digest)).rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    }
  });

  it("requires proof on the Mac window routes from the first request and starts no migration", async () => {
    const empty = bodyDigest(Buffer.alloc(0));
    await expect(proof.check(request(undefined, "GET"), "/v1/mac/windows", {}, empty))
      .rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    const macProof = signed(owner, { method: "GET", path: "/v1/mac/windows", body: empty });
    await expect(proof.check(request(macProof, "GET"), "/v1/mac/windows", {}, empty)).resolves.toBeUndefined();
    // A signed Mac request must not make older routes start demanding proof.
    await expect(check(undefined)).resolves.toBeUndefined();
    await expect(stat(path.join(root, "owner-proof.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("only paired phone keys on the restricted dispatch command can sign", () => {
    const key = (comment: string, options = 'restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch"') => {
      const wire = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), Buffer.from(owner.raw, "base64")]);
      return `${options} ssh-ed25519 ${wire.toString("base64")} ${comment}`;
    };
    expect([...deviceKeys(key("phren-iphone"))]).toEqual([owner.raw]);
    expect([...deviceKeys(key("phren-android"))]).toEqual([owner.raw]);
    expect(deviceKeys([key("phren-computer"), key("phren-gitboy"), key("phren-iphone", "restrict"), key("me@laptop", "")].join("\n")).size).toBe(0);
  });

  it("holds an unsigned terminal request for the phone once signing is on, but never the phone's own answer", async () => {
    let asked = 0;
    const confirm = async () => { asked++; };
    const waiting = (pathname: string) => proof.check({ method: "POST", headers: { "x-phren-owner-confirm": "wait" } }, pathname, {}, "x", confirm);
    // Before any phone signs, nothing is held.
    await expect(waiting("/v1/conductor/make")).resolves.toBeUndefined();
    expect(asked).toBe(0);
    await check(signed(owner));
    await expect(waiting("/v1/conductor/make")).resolves.toBeUndefined();
    expect(asked).toBe(1);
    await expect(waiting("/v1/owner-confirms/answer")).rejects.toMatchObject({ status: 403, details: { code: "owner-proof-required" } });
    // Without the header the old refusal stands.
    await expect(proof.check(request(undefined), "/v1/conductor/make", {}, "x", confirm)).rejects.toMatchObject({ status: 403 });
    // An agent's origin is the route's to refuse, never held.
    await expect(proof.check({ method: "POST", headers: { "x-phren-owner-confirm": "wait" } }, "/v1/conductor/make", { origin: "agent" }, "x", confirm)).resolves.toBeUndefined();
    expect(asked).toBe(1);
  });
});
