import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OwnerCard } from "./owner-confirm.js";
import { bodyDigest, OWNER_PROOF_HEADER, OwnerProof } from "./owner-proof.js";
import { PhoneAdmission, PhoneKeys } from "./phone-keys.js";
import { BridgeError } from "./protocol.js";

vi.mock("../home-paths.js", async original => ({ ...await original<typeof import("../home-paths.js")>(), homeDir: () => state.home }));
const state = vi.hoisted(() => ({ home: "" }));

function phone(comment = "phren-iphone") {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519"), raw = publicKey.export({ format: "der", type: "spki" }).subarray(12);
  const wire = Buffer.concat([Buffer.from([0, 0, 0, 11]), Buffer.from("ssh-ed25519"), Buffer.from([0, 0, 0, 32]), raw]);
  return { privateKey, raw: raw.toString("base64"), line: `restrict,pty,command="sh ~/.local/share/phren/bridge/dispatch" ssh-ed25519 ${wire.toString("base64")} ${comment}` };
}
type Phone = ReturnType<typeof phone>;

describe("which phones may sign", () => {
  let root: string, file: string, keys: PhoneKeys, first: Phone, second: Phone;
  const pair = (...phones: Phone[]) => writeFile(file, phones.map(item => `${item.line}\n`).join(""));
  const trusted = async () => (await keys.read()).trusted.map(key => key.raw);
  beforeEach(async () => {
    root = state.home = await mkdtemp(path.join(tmpdir(), "phone-keys-"));
    await mkdir(path.join(root, ".ssh"));
    file = path.join(root, ".ssh", "authorized_keys"); keys = new PhoneKeys({ root });
    first = phone(); second = phone("phren-android");
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("counts the first at once, and all that were paired before the list was kept", async () => {
    expect(await keys.read()).toEqual({ trusted: [], waiting: [] });
    await pair(first, second);
    expect(await trusted()).toEqual([first.raw, second.raw]);
  });

  it("lets a later one wait for a yes, and keeps a no until it is paired again", async () => {
    await pair(first); await keys.read(); await pair(first, second);
    expect(await keys.read()).toMatchObject({ trusted: [{ raw: first.raw }], waiting: [{ raw: second.raw, device: "Android phone" }] });
    await keys.decide(second.raw, false);
    expect(await keys.read()).toMatchObject({ trusted: [{ raw: first.raw }], waiting: [] });
    await pair(first); await keys.read(); await pair(first, second);
    await keys.decide(second.raw, true);
    expect(await trusted()).toEqual([first.raw, second.raw]);
    // Removed and paired again, it is new again.
    await pair(first); await keys.read(); await pair(first, second);
    expect(await trusted()).toEqual([first.raw]);
  });

  it("starts again with the next phone once none that counted is left", async () => {
    await pair(first); await keys.read(); await pair(); await keys.read();
    await pair(second);
    expect(await trusted()).toEqual([second.raw]);
  });

  it("never lets a refused phone in once the last one that counted is gone", async () => {
    const own = first, stranger = second, next = phone();
    await pair(own); await keys.read(); await pair(stranger, own);
    await keys.decide(stranger.raw, false);
    await pair(stranger);
    expect(await keys.read()).toEqual({ trusted: [], waiting: [] });
    expect(await new OwnerProof({ root }).phones()).toBe(0);
    // The owner's phone, paired again or another one, is the first again. The no still stands.
    await pair(stranger, next);
    expect(await keys.read()).toMatchObject({ trusted: [{ raw: next.raw }], waiting: [] });
    // Nobody looked between the two: still no.
    await pair(stranger, own);
    expect(await keys.read()).toMatchObject({ trusted: [{ raw: own.raw }], waiting: [] });
  });

  it("lets a phone that was refused by mistake in again after it was unpaired", async () => {
    await pair(first); await keys.read(); await pair(first, second);
    await keys.decide(second.raw, false);
    await keys.forget([first.raw, second.raw]);
    await pair(second);
    expect(await trusted()).toEqual([second.raw]);
  });

  it("gives no word to a key that is gone, and trusts nobody by a list it cannot read", async () => {
    await pair(first); await keys.read();
    await keys.decide(second.raw, true);
    expect(await readFile(path.join(root, "phone-keys.json"), "utf8")).not.toContain(second.raw);
    await writeFile(path.join(root, "phone-keys.json"), "{}");
    await expect(keys.read()).rejects.toMatchObject({ status: 409 });
  });

  it("refuses a new phone's signature, asks the others once, and takes it after their yes", async () => {
    const proof = new OwnerProof({ root }), at = "/v1/owner-confirms/answer", digest = bodyDigest(Buffer.from("{}"));
    const answer = (device: Phone) => {
      const payload = Buffer.from(JSON.stringify({ domain: "phren-owner-request-v1", nonce: randomUUID(), at: new Date().toISOString(), method: "POST", path: at, body: digest }));
      const header = Buffer.from(JSON.stringify({ payload: payload.toString("base64"), signature: sign(null, payload, device.privateKey).toString("base64"), publicKey: device.raw })).toString("base64url");
      return proof.check({ method: "POST", headers: { [OWNER_PROOF_HEADER]: header } }, at, {}, digest);
    };
    const cards: OwnerCard[] = [];
    let say!: (yes: boolean) => void;
    const admission = new PhoneAdmission({ keys, hold: card => { cards.push(card); return new Promise((resolve, reject) => { say = yes => yes ? resolve() : reject(new BridgeError(403, "no", { code: "owner-confirm-denied" })); }); } });
    let looked: Promise<void> | undefined;
    proof.newPhone = raw => { looked ??= admission.look(raw); };
    await pair(first); await answer(first); await pair(first, second);
    await expect(answer(second)).rejects.toMatchObject({ status: 403, details: { code: "owner-phone-new" } });
    await vi.waitFor(() => expect(cards).toHaveLength(1));
    expect(cards[0].title).toBe("Let another Android phone say yes for you on this computer");
    await admission.look();
    expect(cards).toHaveLength(1);
    say(true); await looked;
    await expect(answer(second)).resolves.toBeUndefined();
    expect(await proof.phones()).toBe(2);
  });

  it("asks again later when nobody answered, and never after a no", async () => {
    let now = 0, code = "owner-confirm-timeout", asked = 0;
    const admission = new PhoneAdmission({ keys, now: () => now, hold: async () => { asked++; throw new BridgeError(403, "", { code }); } });
    await pair(first); await keys.read(); await pair(first, second);
    await admission.look(); await admission.look();
    expect(asked).toBe(1);
    now += 11 * 60_000; code = "owner-confirm-denied";
    await admission.look();
    now += 11 * 60_000;
    await admission.look(second.raw);
    expect(asked).toBe(2);
  });
});
