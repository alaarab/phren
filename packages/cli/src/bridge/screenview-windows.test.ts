import { execFile, spawn, spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createECDH, createHash, createPrivateKey, createPublicKey, createSign, createVerify, diffieHellman, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { screenCompilerWords, screenProgramSource, screenSwitchOnCommand, screenSwitchOnPlaces } from "./screen-windows.js";

/**
 * native/screenview-windows/PROTOCOL.md a second time, written apart from the helper's C#: it makes the values that
 * the helper, the iPhone and the Android app are all held to. `PHREN_WRITE_SCREEN_VALUES=1` writes the file again.
 */
const folder = fileURLToPath(new URL("./native/screenview-windows/", import.meta.url));
const valuesFile = path.join(folder, "values.json");
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const from = (text: string) => Buffer.from(text, "hex");
const sha = (...parts: Uint8Array[]) => createHash("sha256").update(Buffer.concat(parts)).digest();
const say = (domain: string, ...parts: Uint8Array[]) => Buffer.concat([Buffer.from(`${domain}\0`, "latin1"), ...parts]);
const u64 = (value: number) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b; };
const lp = (part: Uint8Array) => { const size = Buffer.alloc(2); size.writeUInt16BE(part.length); return Buffer.concat([size, part]); };
const byte = (value: number) => Buffer.from([value]);
/** Fixed bytes that say what they are for. None of these keys is a secret. */
const fixed = (what: string, size = 32) => sha(Buffer.from(`phren screen test value: ${what}`)).subarray(0, size);

interface Curve { secret: Buffer; point: Buffer; key: KeyObject }
function curve(what: string): Curve {
  const secret = fixed(what), ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(secret);
  const point = ecdh.getPublicKey(), b64 = (b: Buffer) => b.toString("base64url");
  return { secret, point, key: createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: b64(secret), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } }) };
}
const signP = (key: KeyObject, said: Buffer) => sign(null, said, key);
const publicPoint = (point: Buffer) => createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });

const H = curve("the helper's lasting key"), Eh = curve("the helper's fresh key"), Ep = curve("the phone's fresh key");
const seed = fixed("the phone's paired key");
const phoneKey = createPrivateKey({ format: "der", type: "pkcs8", key: Buffer.concat([from("302e020100300506032b657004220420"), seed]) });
const P = Buffer.from(createPublicKey(phoneKey).export({ format: "jwk" }).x!, "base64url");
const n = fixed("opening"), nH = fixed("switching on, helper"), nP = fixed("switching on, phone");

const nonce = (count: number) => Buffer.concat([Buffer.alloc(4), u64(count)]);
function seal(key: Buffer, count: number, kind: number, content: Uint8Array): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, nonce(count));
  return Buffer.concat([cipher.update(Buffer.concat([byte(kind), content])), cipher.final(), cipher.getAuthTag()]);
}
function unseal(key: Buffer, count: number, frame: Buffer): Buffer {
  const plain = createDecipheriv("aes-256-gcm", key, nonce(count));
  plain.setAuthTag(frame.subarray(-16));
  return Buffer.concat([plain.update(frame.subarray(0, -16)), plain.final()]);
}
/** One bit of one byte turned over, counted from the end when it is negative. */
const turned = (bytes: Buffer, at: number) => { const copy = Buffer.from(bytes); copy[at < 0 ? copy.length + at : at] ^= 1; return copy; };

function opening(mode: 1 | 2, monitor: string, signed?: string) {
  const m1 = Buffer.concat([byte(0x11), byte(1), n, Eh.point, H.point]);
  const say2 = (parts: { mode?: number; n?: Buffer; Eh?: Buffer; Ep?: Buffer; H?: Buffer; domain?: string } = {}) => say(parts.domain ?? "phren-screen-open-v1", byte(1), byte(parts.mode ?? mode),
    lp(Buffer.from(monitor)), parts.n ?? n, parts.Eh ?? Eh.point, parts.Ep ?? Ep.point, parts.H ?? H.point, P);
  const make = (said: Buffer, asked: number = mode) => Buffer.concat([byte(0x12), byte(asked), lp(Buffer.from(monitor)), Ep.point, P, signP(phoneKey, said)]);
  const m2 = make(say2()), t = sha(say("phren-screen-transcript-v1", m1, m2));
  const z = diffieHellman({ privateKey: Eh.key, publicKey: publicPoint(Ep.point) });
  const key = (side: string) => Buffer.from(hkdfSync("sha256", z, t, say(`phren-screen-key-${side}-v1`, byte(mode)), 32));
  const helper = key("helper"), phone = key("phone");
  const helperSays = say("phren-screen-helper-v1", t);
  // An ECDSA signature is another one each time, so the one in the file stays.
  const sigH = signed ? from(signed) : createSign("sha256").update(helperSays).sign({ key: H.key, dsaEncoding: "ieee-p1363" });
  const hello = Buffer.concat([sigH, u64(25), u64(1_767_312_000_000), u64(mode === 2 ? 1_767_312_000_000 : 0), byte(1)]);
  const json = (value: unknown) => Buffer.from(JSON.stringify(value));
  const fromHelper: [number, Buffer][] = [[1, hello], [4, json({ type: "displays", displays: [{ id: "DISPLAY1", name: "Ä monitor", width: 2560, height: 1440, main: true }] })], [5, Buffer.alloc(0)],
    [2, Buffer.concat([u64(310), Buffer.from("SCV1 stands for a picture")])], [3, u64(812)]];
  const fromPhone: [number, Buffer][] = [[1, Buffer.alloc(0)], [2, json({ type: "ack", seq: 1 })], [4, Buffer.alloc(0)],
    [3, Buffer.concat([u64(812), json({ type: "input", id: 1, do: { act: "text", text: "Grüße 👋" } })])]];
  const frames = (k: Buffer, list: [number, Buffer][]) => list.map(([kind, content], count) => ({ kind, content: hex(content), frame: hex(seal(k, count, kind, content)) }));
  const offCurve = turned(Ep.point, 40);
  return {
    mode, monitor, m1: hex(m1), m2: hex(m2), phoneSigned: hex(say2()), transcript: hex(t), shared: hex(z), helperKey: hex(helper), phoneKey: hex(phone),
    helperSigned: hex(helperSays), helperSignature: hex(sigH), fromHelper: frames(helper, fromHelper), fromPhone: frames(phone, fromPhone),
    /** Each is an M2 that the helper must refuse. */
    refusedM2: {
      "another kind": hex(turned(m2, 0)), "no such mode": hex(make(say2({ mode: 3 }), 3)), "the other mode than was signed": hex(make(say2(), 3 - mode)),
      "one byte short": hex(m2.subarray(0, -1)), "one byte more": hex(Buffer.concat([m2, byte(0)])), "a monitor longer than the message": hex(Buffer.concat([m2.subarray(0, 2), from("ffff"), m2.subarray(4)])),
      "another fresh key": hex(turned(m2, 4 + monitor.length + 10)), "another phone": hex(turned(m2, 4 + monitor.length + 65)), "a changed signature": hex(turned(m2, -40)),
      "signed for another opening": hex(make(say2({ n: fixed("another opening") }))), "signed for another helper's fresh key": hex(make(say2({ Eh: H.point }))),
      "signed for another computer": hex(make(say2({ H: Ep.point }))), "signed for something else": hex(make(say2({ domain: "phren-screen-pair-phone-v1" }))),
    },
    /** A well signed M2 whose fresh key is no point of the curve: refused when the keys are made. */
    offCurveM2: hex(Buffer.concat([byte(0x12), byte(mode), lp(Buffer.from(monitor)), offCurve, P, signP(phoneKey, say2({ Ep: offCurve }))])), offCurve: hex(offCurve),
  };
}

function switchingOn(rights: 1 | 2, name: string) {
  const label = Buffer.from(name), commit = sha(say("phren-screen-pair-commit-v1", H.point, nH));
  const said = (nameSaid = label, c = commit) => say("phren-screen-pair-phone-v1", c, P, nP, lp(nameSaid));
  const make = (signed: Buffer, shown = label) => Buffer.concat([byte(2), P, nP, lp(shown), signP(phoneKey, signed)]);
  const s2 = make(said());
  const digits = sha(say("phren-screen-pair-digits-v1", H.point, P, nH, nP, byte(rights))).readBigUInt64BE() % 1_000_000n;
  const odd = (bad: string) => make(said(Buffer.from(bad)), Buffer.from(bad));
  return {
    rights, name, commit: hex(commit), s1: hex(Buffer.concat([byte(1), byte(rights), commit])), s2: hex(s2), s3: hex(Buffer.concat([byte(3), H.point, nH])), digits: String(digits).padStart(6, "0"),
    refusedS2: {
      "another name than was signed": hex(make(said(), Buffer.from("Other"))), "signed for another try": hex(make(said(label, sha(commit)))), "one byte more": hex(Buffer.concat([s2, byte(0)])),
      "no name": hex(odd("")), "a name that turns the line": hex(odd("Ala\u202ePhone")), "a name with a line break": hex(odd("Phone\nStop")), "a name that is too long": hex(odd("x".repeat(41))),
      "a name that is no text": hex(make(said(from("ff41")), from("ff41"))),
    },
  };
}

type Values = ReturnType<typeof values>;
function values(known?: Values) {
  return {
    about: "Shared test values of PROTOCOL.md, made by screenview-windows.test.ts. Every key here is made up and public.",
    helper: { lastingSecret: hex(H.secret), lasting: hex(H.point), freshSecret: hex(Eh.secret), fresh: hex(Eh.point), opening: hex(n), switchingOn: hex(nH) },
    phone: { pairedSeed: hex(seed), paired: hex(P), freshSecret: hex(Ep.secret), fresh: hex(Ep.point), switchingOn: hex(nP) },
    openings: [opening(1, "", known?.openings[0].helperSignature), opening(2, "DISPLAY2", known?.openings[1].helperSignature)],
    switchingOn: [switchingOn(1, "Pixel 9"), switchingOn(2, "Zoë's iPhone 👋")],
  };
}
if (process.env.PHREN_WRITE_SCREEN_VALUES) writeFileSync(valuesFile, JSON.stringify(values(), null, 1) + "\n");
const known = JSON.parse(readFileSync(valuesFile, "utf8")) as Values;

describe("the shared values for the whole screen of a Windows computer", () => {
  it("are what the protocol says", () => { expect(values(known)).toEqual(known); });
  it("carry right signatures of the helper, and frames that open only in their place", () => {
    for (const row of known.openings) {
      const ok = createVerify("sha256").update(from(row.helperSigned)).verify({ key: publicPoint(from(known.helper.lasting)), dsaEncoding: "ieee-p1363" }, from(row.helperSignature));
      expect(ok).toBe(true);
      expect(hex(unseal(from(row.helperKey), 1, from(row.fromHelper[1].frame)))).toBe(`04${row.fromHelper[1].content}`);
      expect(() => unseal(from(row.helperKey), 2, from(row.fromHelper[1].frame))).toThrow();
      expect(() => unseal(from(row.phoneKey), 1, from(row.fromHelper[1].frame))).toThrow();
    }
  });
});

describe("the command that runs as administrator", () => {
  const good = { source: "C:\\Users\\Some One\\AppData\\Local\\Phren\\screenview.cs", sha256: "a".repeat(64), user: "S-1-5-21-1-2-3-1001", id: "0123456789abcdef".repeat(2), mode: "control" as const };
  it("checks the copy that only administrators can change, before it compiles and starts it", () => {
    const command = screenSwitchOnCommand(good), at = (part: string) => { const index = command.indexOf(part); expect(index, part).toBeGreaterThan(-1); return index; };
    const order = ["/d ", 'set "PATH=', "(md ", "(set COR_>nul", "(set COMPLUS_>nul", "(copy ", "certutil.exe", `findstr.exe /x /i /c:${good.sha256}`, "csc.exe", "switch-on S-1-5-21-1-2-3-1001"].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Only the copy is hashed and compiled, and nothing starts a second cmd with the user's start commands.
    expect(command.split(good.source).length).toBe(2);
    expect(command).not.toMatch(/for \/f|powershell|%|(?<!\|)\|(?!\|)/i);
    expect(command.length).toBeLessThan(8_000);
  });
  it("is not built from anything that could say more than it should", () => {
    for (const bad of [{ source: 'C:\\a" & calc' }, { source: "C:\\%TEMP%\\x.cs" }, { source: "C:\\a&b.cs" }, { source: "\\\\server\\x.cs" }, { sha256: "a".repeat(63) }, { user: "S-1-5 & calc" }, { id: "../x" }, { mode: "all" as never }])
      expect(() => screenSwitchOnCommand({ ...good, ...bad })).toThrow();
  });
  it("names one source that is the same on every computer", async () => {
    const one = await screenProgramSource(), two = await screenProgramSource();
    expect(one).toEqual(two);
    expect(one.text).not.toContain("\r");
    expect(one.text.match(/static void Main\(/g)).toHaveLength(1);
  });
});

// GitHub's Windows gives its jobs administrator rights and is thrown away after. It is never run on somebody's computer.
describe.skipIf(process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true")("the administrator command on a real Windows", () => {
  const nobody = "S-1-5-21-1-2-3-1001";
  const run = async (change: (text: string) => string, env: Record<string, string> = {}) => {
    const dir = await mkdtemp(path.join(tmpdir(), "phren screen "));
    const id = randomBytes(16).toString("hex"), places = screenSwitchOnPlaces(id);
    const { text, sha256 } = await screenProgramSource();
    const source = path.join(dir, "screenview.cs");
    writeFileSync(source, change(text));
    const child = spawn("C:\\Windows\\System32\\cmd.exe", [screenSwitchOnCommand({ source, sha256, user: nobody, id, mode: "view" })], { windowsVerbatimArguments: true, env: { ...process.env, ...env }, stdio: "ignore" });
    // Windows may or may not wait for a program with a window, so a code of 0 says nothing; 1 is the command's own stop.
    let code: number | null = null;
    child.once("exit", given => { code = given; });
    let started = false;
    for (let i = 0; i < 40 && code !== 1 && !started; i++) { await new Promise(next => setTimeout(next, 500)); started = await running(places.program); }
    const why = existsSync(places.why) ? readFileSync(places.why, "utf8").trim() : "";
    const end = async () => { await promisify(execFile)("taskkill", ["/f", "/im", "screenview.exe"]).catch(() => undefined); child.kill(); await rm(places.folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }); await rm(dir, { recursive: true, force: true }); };
    return { code: code as number | null, started, why, built: existsSync(places.program), rights: async () => (await promisify(execFile)("icacls", [places.folder])).stdout, end };
  };
  const running = async (program: string) => (await promisify(execFile)("powershell", ["-NoProfile", "-Command", "(Get-Process screenview -ErrorAction SilentlyContinue).Path"]).catch(() => ({ stdout: "" }))).stdout.toLowerCase().includes(program.toLowerCase());

  it("compiles the published source where only administrators can write, and starts it", async () => {
    const tried = await run(text => text);
    try {
      expect({ why: tried.why, built: tried.built, started: tried.started }).toEqual({ why: "", built: true, started: true });
      expect(await tried.rights()).not.toMatch(/(Users|Everyone|Authenticated Users):[^\r\n]*\((F|M|W)\)/);
    } finally { await tried.end(); }
  }, 60_000);
  it("stops at a changed source, and at a variable that .NET would follow", async () => {
    const changed = await run(text => `${text}\n`), planted = await run(text => text, { COR_ENABLE_PROFILING: "1" }), other = await run(text => text, { complus_version: "v2.0.50727" });
    try { expect([changed, planted, other].map(({ why, built, code }) => ({ why, built, code }))).toEqual([{ why: "source", built: false, code: 1 }, { why: "surroundings", built: false, code: 1 }, { why: "surroundings", built: false, code: 1 }]); }
    finally { await changed.end(); await planted.end(); await other.end(); }
  }, 60_000);
});

const compiler = path.join(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
/** A program that answers the helper's questions, for a computer without Windows' compiler. */
const other = process.env.PHREN_SCREEN_CHECK;
const possible = other ? true : process.platform === "win32" && existsSync(compiler);

// No window, no picture, no input: only the forms and Windows' own cryptography.
describe.skipIf(!possible)("the Windows helper's own code", () => {
  async function ask(questions: string[]): Promise<string[]> {
    if (other) return answers(other, questions);
    const dir = await mkdtemp(path.join(tmpdir(), "phren-screen-"));
    try {
      const program = path.join(dir, "check.exe");
      await promisify(execFile)(compiler, ["/nologo", "/platform:x64", "/r:System.Numerics.dll", "/r:System.Core.dll", "/r:System.Web.Extensions.dll", "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll",
        `/out:${program}`, ...["Seal.cs", "Ed25519.cs", "Crypto.cs", "Entry.cs", "Words.cs", "Hands.cs", "Desktop.cs", "check/Check.cs"].map(file => path.join(folder, file))], { timeout: 60_000 });
      return answers(program, questions);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  function answers(program: string, questions: string[]): string[] {
    const ran = spawnSync(program, [], { input: questions.join("\n") + "\n", encoding: "utf8", timeout: 90_000, windowsHide: true, maxBuffer: 8_000_000 });
    return ran.stdout.trim().split(/\r?\n/);
  }

  it("compiles whole with the compiler that is in Windows", async () => {
    if (other) return;
    const dir = await mkdtemp(path.join(tmpdir(), "phren-screen-"));
    try {
      // The same one file and the same words as the administrator's command.
      const source = path.join(dir, "screenview.cs");
      writeFileSync(source, (await screenProgramSource()).text);
      await promisify(execFile)(compiler, screenCompilerWords(path.join(dir, "screenview.exe"), source), { timeout: 60_000 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 90_000);

  it("makes, reads and refuses what the shared values say", async () => {
    const questions: [string, string][] = [["fresh", "yes"]], { helper, phone } = known;
    if (!other) questions.push(["lasting", "yes"]);
    const say = (...words: (string | number)[]) => words.map(word => word === "" ? "-" : String(word)).join(" ");
    for (const row of known.openings) {
      const mode = `0${row.mode}`, read = (bytes: string) => say("m2", bytes, helper.opening, helper.fresh, helper.lasting), open = row.fromPhone.map(frame => frame.frame);
      questions.push([say("m1", helper.opening, helper.fresh, helper.lasting), row.m1], [read(row.m2), say(row.mode, row.monitor, phone.fresh, phone.paired)],
        ...Object.values(row.refusedM2).map(bytes => [read(bytes), "no"] as [string, string]), [read(row.offCurveM2), say(row.mode, row.monitor, row.offCurve, phone.paired)],
        [say("shared", helper.fresh, helper.freshSecret, row.offCurve), "no"], [say("shared", helper.fresh, helper.freshSecret, phone.fresh), row.shared],
        [say("transcript", row.m1, row.m2), row.transcript], [say("keys", row.shared, row.transcript, mode), say(row.helperKey, row.phoneKey)],
        [say("says", row.transcript), row.helperSigned], [say("signed", helper.lasting, row.helperSigned, row.helperSignature), "yes"],
        [say("hello", row.helperSignature, 25, 1_767_312_000_000, row.mode === 2 ? 1_767_312_000_000 : 0, 1), row.fromHelper[0].content],
        [say("close", row.helperKey, ...row.fromHelper.map(frame => `0${frame.kind}${frame.content}`)), say(...row.fromHelper.map(frame => frame.frame))],
        [say("open", row.phoneKey, ...open), say(...row.fromPhone.map(frame => `0${frame.kind}${frame.content}`))],
        // Missing, repeated, changed, cut and of the other direction; after one of them nothing opens any more.
        [say("open", row.phoneKey, open[1], open[0]), "no no"], [say("open", row.phoneKey, open[0], open[0], open[1]), "01 no no"], [say("open", row.phoneKey, hex(turned(from(open[0]), 0))), "no"],
        [say("open", row.phoneKey, hex(turned(from(open[0]), -1))), "no"], [say("open", row.phoneKey, open[0].slice(0, -2)), "no"], [say("open", row.phoneKey, row.fromHelper[0].frame), "no"]);
    }
    for (const row of known.switchingOn) {
      const rights = `0${row.rights}`;
      questions.push([say("s1", rights, helper.lasting, helper.switchingOn), row.s1], [say("s2", row.s2, row.commit), say(phone.paired, phone.switchingOn, hex(Buffer.from(row.name)))],
        ...Object.values(row.refusedS2).map(bytes => [say("s2", bytes, row.commit), "no"] as [string, string]), [say("s3", helper.lasting, helper.switchingOn), row.s3],
        [say("digits", helper.lasting, phone.paired, helper.switchingOn, phone.switchingOn, rights), row.digits]);
    }
    const said = await ask(questions.map(([question]) => question));
    expect(questions.map(([question], index) => `${question.slice(0, 60)} => ${said[index]}`)).toEqual(questions.map(([question, answer]) => `${question.slice(0, 60)} => ${answer}`));
  }, 120_000);

  it("takes only the exact words for mouse and keyboard", async () => {
    const good = [{ act: "move", x: 0, y: 65535 }, { act: "click", x: 1, y: 2, button: "middle", count: 3 }, { act: "drag", x: 1, y: 2, phase: "up" }, { act: "scroll", x: 1, y: 2, dx: -2000, dy: 0 },
      { act: "text", text: "Grüße 👋\n\t" }, { act: "key", key: "f12", mods: ["cmd", "shift"] }, { act: "key", key: "a", mods: [] }];
    // Half a letter is not among them: the JSON reader of Windows makes the sign for an unreadable letter of it, which is an ordinary one.
    const bad = [{}, { act: "move", x: 0 }, { act: "move", x: 0, y: 65536 }, { act: "move", x: 0, y: -1 }, { act: "move", x: 0.5, y: 1 }, { act: "move", x: "1", y: 1 }, { act: "move", x: 1, y: 1, more: 1 }, { act: "jump", x: 1, y: 1 },
      { act: "click", x: 1, y: 1, button: "left", count: 4 }, { act: "click", x: 1, y: 1, button: "Left", count: 1 }, { act: "drag", x: 1, y: 1, phase: "on" }, { act: "scroll", x: 1, y: 1, dx: 2001, dy: 0 },
      { act: "text", text: "" }, { act: "text", text: "x".repeat(501) }, { act: "text", text: "\u001b" }, { act: "text", text: "a\u0000" }, { act: "key", key: "A", mods: [] }, { act: "key", key: "f13", mods: [] },
      { act: "key", key: "f+1", mods: [] }, { act: "key", key: "a", mods: ["fn"] }, { act: "key", key: "a" }, [], null, "move", 1];
    const named = (act: unknown, answer: string) => `${JSON.stringify(act).slice(0, 80)} => ${answer}`;
    const said = await ask([...good, ...bad].map(act => `act ${hex(Buffer.from(JSON.stringify(act)))}`));
    expect([...good, ...bad].map((act, index) => named(act, said[index]))).toEqual([...good.map(act => named(act, "yes")), ...bad.map(act => named(act, "no"))]);
  }, 120_000);

  it.skipIf(!!other)("trusts an entry only when nobody but an administrator can write it", async () => {
    const admins = "(A;CI;KA;;;BA)(A;CI;KA;;;SY)", read = "(A;CI;KR;;;BU)";
    const good = [`O:BAG:SYD:PAI${admins}${read}`, `O:SYG:SYD:${admins}${read}(A;CIIO;KA;;;CO)`, `O:BAG:SYD:${admins}(A;;GR;;;AC)(D;;KA;;;WD)`];
    const bad = [`O:BUG:SYD:${admins}`, `O:BAG:SYD:${admins}(A;;KW;;;BU)`, `O:BAG:SYD:${admins}(A;;KA;;;WD)`, `O:BAG:SYD:${admins}(A;;GW;;;IU)`, `O:BAG:SYD:${admins}(A;;WD;;;BU)`, `O:BAG:SYD:${admins}(A;;WO;;;BU)`, "O:BAG:SY", "O:BAG:SYD:NO_ACCESS_CONTROL"];
    expect(await ask([...good, ...bad].map(row => `rights ${row}`))).toEqual([...good.map(() => "yes"), ...bad.map(() => "no")]);
  }, 120_000);

  it("judges every public test signature, and takes no key an honest phone could not have", async () => {
    const { tests } = JSON.parse(readFileSync(path.join(folder, "check", "ed25519.json"), "utf8")) as { tests: [number | string, string, string, string, string][] };
    expect(tests.length).toBe(215);
    const said = await ask(tests.map(([, , key, message, signature]) => `ed ${key || "-"} ${message || "-"} ${signature || "-"}`));
    // "acceptable" are keys and points of a small or mixed order, on which checkers differ: here they are all refused.
    expect(tests.map(([number], index) => `${number} ${said[index]}`)).toEqual(tests.map(([number, result]) => `${number} ${result === "valid" ? "yes" : "no"}`));
  }, 120_000);
});
