import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fanoutChildren, livenessGone } from "../bridge/fanouts.js";
import { makeTempDir } from "../test-helpers.js";
import { defaultPolicy, pick } from "./picker.js";
import { parseProviderErrors } from "./usage.js";
import { adapters, createJob, launch, readJob, runningJobs } from "./launcher.js";
import { LoopWatchdog, stderrRefusal } from "./watchdog.js";
const now = Date.parse("2026-09-21T12:00:00Z");
const base = { policy: defaultPolicy, tier: "narrow" as const, usage: [], errors: [], running: [], swiftBuilds: 0, needsSwift: false, now };
let temp: ReturnType<typeof makeTempDir> | undefined;
afterEach(() => { temp?.cleanup(); vi.unstubAllEnvs(); });

/** The wrapper kills a provider that ignores SIGTERM after a 100 ms grace, not the product's five seconds: the
 * tests wait up to 8 s for its exit, and with the real grace a loaded runner had only 3 s to spare. */
async function startFakeWorker({ slowPs = false, full = false, descendant = false, inherit = false } = {}) {
  temp = makeTempDir("fanout-process-");
  const root = temp.path;
  const computer = "11111111-1111-4111-8111-111111111111";
  const parent = "22222222-2222-4222-8222-222222222222";
  const env = { ...process.env, PHREN_BRIDGE_HOME: root, PHREN_PATH: root, PATH: `${root}${path.delimiter}${process.env.PATH}` };
  const ready = path.join(root, "provider.pid");
  fs.writeFileSync(path.join(root, "computer-id"), computer + "\n");
  fs.writeFileSync(path.join(root, "codex"), `#!/bin/sh
exec "${process.execPath}" "${path.join(root, "provider.cjs")}"
`, { mode: 0o700 });
  // A slow `ps` holds the launcher in its synchronous liveness probe until the provider is up, so the test's
  // signal lands in the window where a launcher without its listeners yet would die of the default SIGTERM.
  if (slowPs) fs.writeFileSync(path.join(root, "ps"), `#!/bin/sh
sleep 1
PATH=${JSON.stringify(process.env.PATH)} exec ps "$@"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(root, "provider.cjs"), `
    if (${descendant} || ${inherit}) {
      require("node:child_process").spawn(process.execPath, ["-e", \`
        process.on("SIGTERM", () => {});
        setTimeout(() => process.exit(0), 20000);
        require("node:fs").writeFileSync("descendant.pid", String(process.pid));
      \`], { stdio: ${inherit} ? "inherit" : "ignore" });
    } else process.on("SIGTERM", () => {});
    setTimeout(() => process.exit(0), 20000);
    if (${full}) setInterval(() => process.stdout.write("event"), 100);
    require("node:fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    if (${inherit}) process.exit(17);
  `);
  const options = { store: root, provider: "codex" as const, model: "test", label: "worker", worktree: root, prompt: "brief", reason: "test" };
  const reservation = createJob(options, { CODEX_THREAD_ID: parent });
  const launcher = new URL("./launcher.ts", import.meta.url).href;
  const wrapper = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { launch } from ${JSON.stringify(launcher)};
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    if (${full}) {
      const write = fs.writeSync;
      let writes = 0;
      fs.writeSync = function(fd, data, ...args) {
        if (typeof data === "string" && data.startsWith("event") && ++writes === 2) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        return write.call(this, fd, data, ...args);
      };
      syncBuiltinESMExports();
    }
    process.exitCode = await launch(${JSON.stringify(options)}, ${JSON.stringify(reservation)}, { terminationGraceMs: 100, drainMs: 250 });
  `], { env, stdio: "ignore", timeout: 15_000, killSignal: "SIGKILL" });
  const closed = once(wrapper, "close");
  const cleanup = async () => {
    wrapper.kill("SIGKILL");
    if (fs.existsSync(ready)) {
      try { process.kill(-Number(fs.readFileSync(ready, "utf8")), "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await closed;
  };
  try {
    const pid = await vi.waitFor(() => {
      const value = Number(fs.readFileSync(ready, "utf8"));
      expect(value).toBeGreaterThan(1);
      return value;
    }, { timeout: 5_000 });
    return { ...reservation, wrapper, pid, closed, cleanup, env, parent };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

it.skipIf(process.platform === "win32")("finishes with the provider code while a descendant holds the pipes", async () => {
  const { job, manifest, wrapper, pid, cleanup, env } = await startFakeWorker({ inherit: true });
  try {
    await vi.waitFor(() => expect(wrapper.exitCode).toBe(17), { timeout: 3000 });
    process.kill(-pid, 0);
    expect(readJob(env.PHREN_PATH, manifest.id)).toMatchObject({ status: "failed", exitCode: 17, survivingDescendants: true });
    expect(fs.readFileSync(path.join(job, "exit.txt"), "utf8")).toBe("17\n");
    expect(await runningJobs(env.PHREN_PATH, env)).toEqual([]);
  } finally { await cleanup(); }
}, 12_000);

it.skipIf(process.platform === "win32")("keeps a surviving process group in the running count", async () => {
  const { job, manifest, wrapper, pid, cleanup, env } = await startFakeWorker({ descendant: true });
  try {
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(job, "liveness.json"))).toBe(true);
      expect(fs.existsSync(path.join(env.PHREN_PATH, "descendant.pid"))).toBe(true);
    }, { timeout: 5_000 });
    wrapper.kill("SIGKILL");
    await vi.waitFor(() => expect(wrapper.signalCode).toBe("SIGKILL"), { timeout: 2_000 });
    process.kill(pid, "SIGKILL");
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })), { timeout: 2_000 });
    process.kill(-pid, 0);
    const sidecar = JSON.parse(fs.readFileSync(path.join(job, "liveness.json"), "utf8"));
    expect(sidecar).toMatchObject({ wrapperPid: wrapper.pid, childPid: pid, round: manifest.startedAt, computer: fs.readFileSync(path.join(env.PHREN_PATH, "computer-id"), "utf8").trim() });
    expect(() => process.kill(wrapper.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(await runningJobs(fs.realpathSync(env.PHREN_PATH), env)).toMatchObject([{ id: manifest.id }]);
    expect(fs.existsSync(path.join(job, "exit.txt"))).toBe(false);
  } finally { await cleanup(); }
}, 15_000);

it("releases a failed manifest without an exit marker", async () => {
  temp = makeTempDir("fanout-terminal-");
  const store = temp.path;
  const { job, manifest } = createJob({ store, provider: "codex", model: "test", label: "worker", worktree: store, prompt: "brief", reason: "test" });
  fs.writeFileSync(path.join(job, "manifest.json"), JSON.stringify({ ...manifest, status: "failed", exitCode: 1 }));
  expect(readJob(store, manifest.id).status).toBe("failed");
  expect(await runningJobs(store)).toEqual([]);
});

it.skipIf(process.platform === "win32")("lets the Hook detect an abruptly killed launcher and provider", async () => {
  const { job, manifest, wrapper, pid, closed, cleanup, env, parent } = await startFakeWorker();
  try {
    const file = path.join(job, "liveness.json");
    await vi.waitFor(() => expect(fs.statSync(file).mode & 0o777).toBe(0o600));
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({
      v: 1, computer: fs.readFileSync(path.join(env.PHREN_BRIDGE_HOME, "computer-id"), "utf8").trim(),
      wrapperPid: wrapper.pid, childPid: pid, round: manifest.startedAt,
    });
    expect(await fanoutChildren("codex", parent, env)).toMatchObject([{ state: "running" }]);
    wrapper.kill("SIGKILL");
    await closed;
    expect(await fanoutChildren("codex", parent, env)).toMatchObject([{ state: "running" }]);
    const choose = async () => pick({ ...base, policy: { ...defaultPolicy, computerCap: 1 }, running: await runningJobs(env.PHREN_PATH, env) });
    await expect(choose()).rejects.toThrow("Computer concurrency cap");
    process.kill(-pid, "SIGKILL");
    await vi.waitFor(async () => {
      expect(await fanoutChildren("codex", parent, env)).toMatchObject([{ state: "gone" }]);
    });
    await vi.waitFor(() => expect(choose()).resolves.toMatchObject({ provider: "opencode" }));
    expect(readJob(env.PHREN_PATH, manifest.id)).toMatchObject({ status: "failed", exitCode: 1 });
    expect(fs.readFileSync(path.join(job, "exit.txt"), "utf8")).toBe("1\n");
  } finally {
    await cleanup();
  }
}, 10_000);

it.skipIf(process.platform === "win32")("counts a process that ends while it is looked up as gone", async () => {
  temp = makeTempDir("fanout-vanish-");
  const store = temp.path, bin = path.join(store, "bin");
  const child = spawn("sleep", ["60"], { stdio: "ignore", detached: true });
  const ended = new Promise(resolve => child.once("exit", resolve));
  try {
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(store, "computer-id"), "sample-computer");
    // This ps ends the process it is asked about and then, like the real one, finds no row.
    fs.writeFileSync(path.join(bin, "ps"), `#!/bin/sh\nkill -9 ${child.pid}\nwhile kill -0 ${child.pid} 2>/dev/null; do sleep 0.02; done\nexit 1\n`, { mode: 0o755 });
    const { job, manifest } = createJob({ store, provider: "codex", model: "test", label: "worker", worktree: store, prompt: "brief", reason: "test" });
    const start = "Fri Jan 1 00:00:00 2027";
    fs.writeFileSync(path.join(job, "liveness.json"), JSON.stringify({ v: 1, computer: "sample-computer", wrapperPid: child.pid, wrapperStart: start, childPid: child.pid, childStart: start, round: manifest.startedAt }));
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    expect(await livenessGone(job, manifest, { PHREN_BRIDGE_HOME: store })).toBe(true);
  } finally { vi.unstubAllEnvs(); child.kill("SIGKILL"); await ended; }
});

it.skipIf(process.platform === "win32")("asks again when a group's last member is just leaving, and keeps an answer that stays unknown", async () => {
  temp = makeTempDir("fanout-leaving-");
  const store = temp.path, gone = 999_999_999, start = "Fri Jan 1 00:00:00 2027";
  fs.writeFileSync(path.join(store, "computer-id"), "sample-computer");
  const { job, manifest } = createJob({ store, provider: "codex", model: "test", label: "worker", worktree: store, prompt: "brief", reason: "test" });
  fs.writeFileSync(path.join(job, "liveness.json"), JSON.stringify({ v: 1, computer: "sample-computer", wrapperPid: gone, wrapperStart: start, childPid: gone, childStart: start, round: manifest.startedAt }));
  let refusals = 1;
  const kill = vi.spyOn(process, "kill").mockImplementation(pid => {
    throw Object.assign(new Error("no"), { code: pid < 0 && refusals-- > 0 ? "EPERM" : "ESRCH" });
  });
  try {
    expect(await livenessGone(job, manifest, { PHREN_BRIDGE_HOME: store })).toBe(true);
    refusals = Infinity;
    expect(await livenessGone(job, manifest, { PHREN_BRIDGE_HOME: store })).toBe(false);
  } finally { kill.mockRestore(); }
});

it.skipIf(process.platform === "win32")("cancels a worker whose provider ignores SIGTERM", async () => {
  const { job, manifest, wrapper, pid, closed, cleanup, env } = await startFakeWorker({ slowPs: true });
  try {
    wrapper.kill("SIGTERM");
    await vi.waitFor(() => expect(wrapper.exitCode).toBe(130), { timeout: 8_000 });
    await closed;
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(fs.readFileSync(path.join(job, "exit.txt"), "utf8")).toBe("130\n");
    expect(readJob(env.PHREN_PATH, manifest.id)).toMatchObject({ status: "cancelled", exitCode: 130 });
  } finally {
    await cleanup();
  }
}, 15_000);
describe("fan-out routing", () => {
  it("skips exhausted model windows and records the reason", () => {
    const chosen = pick({ ...base, usage: [{ source: "opencode-go", windows: [{ id: "opencode-go:mimo_v2_flash:5h", name: "mimo flash 5h", usedPercent: 100 }] }] });
    expect(chosen.provider).toBe("codex");
    expect(chosen.reason).toBe("chose codex/gpt-5.6-terra: opencode-go mimo flash 5h at 100 percent");
  });
  it("skips every Go model while Go's plan says a window is refusing requests", () => {
    const usage = [{ source: "opencode-go" as const, windows: [{ id: "opencode-go:plan:7d", name: "Weekly limit", usedPercent: 54, limited: true, resetsAt: "2099-01-01T00:00:00Z" }] }];
    expect(pick({ ...base, usage }).reason).toBe("chose codex/gpt-5.6-terra: opencode-go Weekly limit at 54 percent");
  });
  it("blocks a provider for thirty minutes after a recent refusal", () => {
    const errors = parseProviderErrors('ERROR 2026-09-21T11:45:00Z providerID=opencode-go error="Go usage limit exceeded"', now);
    expect(pick({ ...base, errors }).provider).toBe("codex");
    expect(pick({ ...base, errors, now: now + 16 * 60_000 }).provider).toBe("opencode");
    expect(parseProviderErrors('ERROR 2026-09-21T10:00:00Z providerID=openrouter error="Rate limit exceeded"', now)).toEqual([]);
  });
  it("keeps an exhausted window blocked until a valid reset has passed", () => {
    const usage = [{ source: "opencode-go" as const, windows: [{ id: "opencode-go:mimo_v2_flash:5h", name: "5h", usedPercent: 90, resetsAt: "invalid" }] }];
    expect(pick({ ...base, usage }).provider).toBe("codex");
    usage[0].windows[0].resetsAt = "2026-09-21T11:59:00Z";
    expect(pick({ ...base, usage }).provider).toBe("opencode");
  });
  it("enforces computer, provider and Swift caps even for explicit choices", () => {
    expect(() => pick({ ...base, running: Array(6).fill({ provider: "codex" }) })).toThrow("Computer concurrency");
    expect(() => pick({ ...base, swiftBuilds: 2, needsSwift: true })).toThrow("Swift build cap");
    expect(pick({ ...base, running: Array(4).fill({ provider: "opencode", model: "opencode-go/mimo-v2-flash" }) }).provider).toBe("codex");
    expect(() => pick({ ...base, override: { provider: "claude" } })).toThrow("no matching policy");
  });
});
it("owns each harness argv and resume semantics", () => {
  const options = { model: "model", worktree: "/work", job: "/job", review: true, resume: "session" };
  expect(adapters.codex.argv(options)).toEqual(["exec", "resume", "--json", "-o", path.join("/job", "final.txt"), "-m", "model", "session", "-"]);
  expect(adapters.codex.argv({ ...options, resume: undefined })).toContain("read-only");
  // OpenCode serves and the launcher drives the session over HTTP.
  expect(adapters.opencode.argv(options)).toEqual(["serve", "--hostname", "127.0.0.1", "--port", "0"]);
  expect(adapters.claude.argv(options)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--model", "model", "--permission-mode", "plan", "--resume", "session"]);
});
it("writes the Hook job contract with private files and a resumable identity", () => {
  temp = makeTempDir("fanout-contract-");
  const options = { store: temp.path, provider: "codex" as const, model: "gpt-5.6-terra", label: "check", worktree: temp.path, prompt: "bounded brief", reason: "usage below threshold", resume: "00000000-0000-4000-8000-000000000001" };
  const { job, manifest } = createJob(options, { CODEX_THREAD_ID: options.resume });
  expect(readJob(temp.path, manifest.id)).toMatchObject({ parent: { provider: "codex", session: options.resume }, resumes: options.resume, reason: options.reason, status: "running", eventLog: "events.jsonl" });
  expect(fs.readFileSync(path.join(job, "prompt.txt"), "utf8")).toBe(options.prompt);
  // Windows has no POSIX mode bits to check.
  if (process.platform !== "win32") expect(fs.statSync(path.join(job, "prompt.txt")).mode & 0o777).toBe(0o600);
});
it("detects sixty repeated calls with canonical input ordering but allows varied work", () => {
  const watch = new LoopWatchdog();
  for (let i = 0; i < 59; i++) watch.observe({ type: "tool_use", part: { tool: "glob", state: { input: { b: 2, a: 1 } } } });
  expect(watch.reason()).toBeUndefined();
  watch.observe({ type: "tool_use", part: { tool: "glob", state: { input: { a: 1, b: 2 } } } });
  expect(watch.reason()).toContain("1 distinct inputs");
  for (let i = 0; i < 3; i++) watch.observe({ type: "tool_use", part: { tool: "read", state: { input: { file: i } } } });
  expect(watch.reason()).toBeUndefined();
  expect(stderrRefusal("permission requested: external_directory (/tmp/work); auto-rejecting")).toMatchObject({ type: "external_directory", pattern: "/tmp/work" });
});

it("finalizes a zero-exit refused worker as failed and captures its session", async () => {
  temp = makeTempDir("fanout-refused-");
  const bin = path.join(temp.path, "bin");
  fs.mkdirSync(bin);
  const provider = path.join(bin, "provider.cjs");
  fs.writeFileSync(provider, `process.stdin.resume().on("end", () => {
  console.log('{"type":"thread.started","thread_id":"00000000-0000-4000-8000-000000000002"}');
  console.error("permission requested: external_directory (/tmp/work); auto-rejecting");
});
`);
  if (process.platform === "win32") fs.writeFileSync(path.join(bin, "codex.cmd"), `@"${process.execPath}" "${provider}"\r\n`);
  else fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nexec "${process.execPath}" "${provider}"\n`, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  const options = { store: temp.path, provider: "codex" as const, model: "gpt-5.6-terra", label: "refusal", worktree: temp.path, prompt: "brief", reason: "eligible" };
  const reservation = createJob(options);
  expect(await launch(options, reservation)).toBe(1);
  expect(readJob(temp.path, reservation.manifest.id)).toMatchObject({ status: "failed", exitCode: 0, session: "00000000-0000-4000-8000-000000000002" });
  expect(JSON.parse(fs.readFileSync(path.join(reservation.job, "blocked.json"), "utf8"))).toMatchObject({ type: "external_directory", pattern: "/tmp/work" });
  expect(fs.readFileSync(path.join(reservation.job, "exit.txt"), "utf8")).toBe("0\n");
});

it("starts Claude build workers with edits accepted and the configured model when none is named", () => {
  const options = { model: "default", worktree: "/work", job: "/job" };
  expect(adapters.claude.argv(options)).toEqual(["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits"]);
  expect(adapters.claude.refusal?.({ type: "result", permission_denials: [] })).toBeUndefined();
  expect(adapters.claude.refusal?.({ type: "result", permission_denials: [{ tool_name: "Bash", tool_input: { command: "ls /" } }] }))
    .toEqual({ type: "permission", pattern: "Bash ls /", message: "1 tool call(s) refused; first: Bash" });
});

it("binds a worker to the nearest agent when both a Codex and a Claude id are inherited", () => {
  temp = makeTempDir("fanout-parent-");
  const codex = "00000000-0000-4000-8000-00000000000c", claude = "00000000-0000-4000-8000-00000000000d";
  const options = { store: temp.path, provider: "claude" as const, model: "haiku", label: "nested", worktree: temp.path, prompt: "brief", reason: "explicit" };
  const env = { CODEX_THREAD_ID: codex, CLAUDE_CODE_SESSION_ID: claude };
  expect(createJob(options, env, () => "codex").manifest.parent).toEqual({ provider: "codex", session: codex });
  expect(createJob(options, env, () => "claude").manifest.parent).toEqual({ provider: "claude", session: claude });
  expect(createJob(options, env, () => undefined).manifest.parent).toEqual({ provider: "codex", session: codex });
  expect(createJob(options, { CLAUDE_CODE_SESSION_ID: claude }, () => "codex").manifest.parent).toEqual({ provider: "claude", session: claude });
});

it("records a Claude worker's session and reports a refused tool as blocked", async () => {
  if (process.platform === "win32") return;
  temp = makeTempDir("fanout-claude-");
  const bin = path.join(temp.path, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh
cat > /dev/null
printf '%s\\n' '{"type":"system","subtype":"init","session_id":"00000000-0000-4000-8000-000000000003"}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"session_id":"00000000-0000-4000-8000-000000000003","permission_denials":[{"tool_name":"Bash","tool_input":{"command":"ls /"}}]}'
`, { mode: 0o700 });
  vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
  const options = { store: temp.path, provider: "claude" as const, model: "haiku", label: "refused", worktree: temp.path, prompt: "brief", reason: "explicit" };
  const reservation = createJob(options, {});
  expect(await launch(options, reservation)).toBe(1);
  expect(readJob(temp.path, reservation.manifest.id)).toMatchObject({ status: "failed", exitCode: 0, session: "00000000-0000-4000-8000-000000000003" });
  expect(JSON.parse(fs.readFileSync(path.join(reservation.job, "blocked.json"), "utf8"))).toMatchObject({ type: "permission", pattern: "Bash ls /" });
});
it.skipIf(process.platform === "win32")("supervises a resistant provider after an event write fails", async () => {
  const { job, manifest, wrapper, pid, cleanup, env } = await startFakeWorker({ full: true });
  try {
    await vi.waitFor(() => expect(wrapper.exitCode).toBe(1), { timeout: 8_000 });
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(readJob(env.PHREN_PATH, manifest.id)).toMatchObject({ status: "failed", exitCode: 1 });
    expect(fs.readFileSync(path.join(job, "exit.txt"), "utf8")).toBe("1\n");
  } finally {
    await cleanup();
  }
}, 15_000);
it.skipIf(process.platform === "win32")("kills a resistant descendant even when its provider exits on TERM", async () => {
  const { wrapper, cleanup, env } = await startFakeWorker({ descendant: true });
  try {
    const pid = await vi.waitFor(() => Number(fs.readFileSync(path.join(env.PHREN_PATH, "descendant.pid"), "utf8")), { timeout: 5_000 });
    wrapper.kill("SIGTERM");
    await vi.waitFor(() => expect(wrapper.exitCode).toBe(130), { timeout: 5_000 });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })));
  } finally {
    await cleanup();
  }
}, 15_000);
