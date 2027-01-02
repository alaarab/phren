import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";
import { childrenOf, noCrashImageOf } from "@phren/cli/bridge/crash-image";
import { closeMasters, masterPids, sshArgs } from "./hosts.js";
import type { Computer } from "./contract.js";

// A shared connection carries a private chat's words, and OpenSSH keeps it in the background, outside this
// process's children: a real one against a server of this test's own.

const SSHD = ["/usr/sbin/sshd", "/usr/bin/sshd"].find((file) => existsSync(file));
const run = promisify(execFile);
const before = process.env.PHREN_BRIDGE_HOME;
let root: string, sshd: ChildProcess | undefined, computer: Computer;

const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); }); });
const answers = (port: number) => new Promise<boolean>((done) => { const s = connect(port, "127.0.0.1"); s.once("connect", () => { s.destroy(); done(true); }).once("error", () => done(false)); });

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "desktop-private-"));
  process.env.PHREN_BRIDGE_HOME = root;
});
afterEach(async () => {
  if (computer) await closeMasters(computer);
  sshd?.kill(); sshd = undefined;
  if (before === undefined) delete process.env.PHREN_BRIDGE_HOME; else process.env.PHREN_BRIDGE_HOME = before;
  await rm(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "linux" || !SSHD)("finds the connection that OpenSSH keeps in the background, and takes its crash image away", async () => {
  const file = (name: string) => path.join(root, name);
  for (const name of ["host", "mine"]) execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", file(name)]);
  await writeFile(file("allowed"), await readFile(file("mine.pub")), { mode: 0o600 });
  const port = await freePort();
  await writeFile(file("config"), [`Port ${port}`, "ListenAddress 127.0.0.1", `HostKey ${file("host")}`, `AuthorizedKeysFile ${file("allowed")}`, "StrictModes no", "UsePAM no", "PasswordAuthentication no", "PidFile none", ""].join("\n"));
  sshd = spawn(SSHD!, ["-D", "-f", file("config")], { stdio: "ignore" });
  await expect.poll(() => answers(port), { timeout: 5_000 }).toBe(true);
  computer = { name: "Sample", local: false, address: "127.0.0.1", username: userInfo().username, port, server: "default", keyFile: file("mine"), hostKey: (await readFile(file("host.pub"), "utf8")).trim() };
  expect(await masterPids(computer)).toEqual([]);

  // As with every request: the command ends, its connection stays. It is opened with a limit of its own, as one from before the chat has.
  await run("/bin/sh", ["-c", 'ulimit -S -c "$(ulimit -H -c)"; exec ssh "$@" 2>/dev/null', "sh", ...sshArgs(computer, "true", { slot: 2 })]);
  const pids = await masterPids(computer);
  expect(pids).toHaveLength(1);
  expect(await childrenOf(["ssh"])).not.toContain(pids[0]);
  expect(await noCrashImageOf(pids)).toBe(true);
  expect(await readFile(`/proc/${pids[0]}/limits`, "utf8")).toMatch(/^Max core file size\s+0\s/m);
  expect(Number.parseInt(await readFile(`/proc/${pids[0]}/coredump_filter`, "utf8"), 16)).toBe(0);

  await closeMasters(computer);
  await expect.poll(() => masterPids(computer)).toEqual([]);
}, 20_000);
