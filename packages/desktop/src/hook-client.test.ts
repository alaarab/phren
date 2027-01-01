import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channelPool, sideChannelPool, type AcquiredChannel } from "./channel-pool.js";
import type { Computer } from "./contract.js";
import { hookRequest, hookWebSocket } from "./hook-client.js";
import { masterKey } from "./hosts.js";

const ssh = vi.hoisted(() => ({ kill: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: ssh.spawn,
}));
let dir: string;
let computer: Computer;
const held: AcquiredChannel[] = [];
const previous = process.env.PHREN_BRIDGE_HOME;
beforeEach(async () => {
  await mkdir(".scratch", { recursive: true });
  dir = await mkdtemp(path.resolve(".scratch/request-"));
  process.env.PHREN_BRIDGE_HOME = dir;
  const keyFile = path.join(dir, "key");
  await writeFile(keyFile, "private test key");
  computer = { name: "Remote", local: false, server: "default", address: "box", username: "me", keyFile, hostKey: "ssh-ed25519 AAAAPIN" };
  ssh.kill.mockReset();
  ssh.spawn.mockReset().mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: ssh.kill });
    queueMicrotask(() => child.emit("spawn"));
    return child;
  });
  vi.useFakeTimers();
  for (let i = 0; i < 32; i++) held.push(await channelPool.acquire(masterKey(computer)));
});
afterEach(async () => {
  for (const channel of held.splice(0)) channel.release();
  vi.useRealTimers();
  if (previous === undefined) delete process.env.PHREN_BRIDGE_HOME; else process.env.PHREN_BRIDGE_HOME = previous;
  await rm(dir, { recursive: true, force: true });
});

describe("Hook request deadline", () => {
  it("keeps prompt and approval channels free when persistent sockets saturate a remote", async () => {
    for (const channel of held.splice(0)) channel.release();
    const key = masterKey(computer);
    held.push(await sideChannelPool.acquire(key));
    const controller = new AbortController();
    const paths = ["/v1/overview", ...Array.from({ length: 15 }, (_, i) =>
      [`/v1/transcripts?session=${i}`, `/v1/status?session=${i}`]).flat(), "/v1/status?session=approval"];
    const sockets = Promise.allSettled(paths.map(path => hookWebSocket(computer, path, AbortSignal.any([controller.signal]))));
    await vi.advanceTimersByTimeAsync(0);
    const before = ssh.spawn.mock.calls.length;
    const requests = Promise.allSettled(["/v1/prompt", "/v1/approvals/answer"].map(path =>
      hookRequest(computer, "POST", path, {}, controller.signal)));
    await vi.advanceTimersByTimeAsync(0);
    const started = ssh.spawn.mock.calls.length - before;
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([sockets, requests]);
    expect(before).toBe(29);
    expect(started).toBe(2);
    expect(channelPool.stats(key).waiting).toBe(0);
  });

  it("fails a saturated channel pool within the request deadline", async () => {
    const pending = hookRequest(computer, "GET", "/v1/health");
    const rejected = expect(pending).rejects.toThrow(/timed out.*channel/i);
    await vi.advanceTimersByTimeAsync(60_000);
    await rejected;
    expect(channelPool.stats(masterKey(computer)).waiting).toBe(0);
    expect(ssh.spawn).not.toHaveBeenCalled();
  });

  it("counts acquisition time inside the HTTP deadline", async () => {
    const pending = hookRequest(computer, "GET", "/v1/health");
    const rejected = expect(pending).rejects.toThrow(/Hook request timed out/);
    await vi.advanceTimersByTimeAsync(59_000);
    held[0].release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ssh.spawn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    expect(ssh.kill).toHaveBeenCalled();
  });
});


it.each([false, true])("cancels a Hook request and releases SSH resources (active=%s)", async active => {
  if (active) held[0].release();
  const controller = new AbortController();
  const pending = hookRequest(computer, "GET", "/v1/health", undefined, controller.signal);
  const rejected = expect(pending).rejects.toThrow(/cancelled|aborted/i);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error("Freshness lookup cancelled"));
  await rejected;
  expect(channelPool.stats(masterKey(computer)).waiting).toBe(0);
  if (active) expect(ssh.kill).toHaveBeenCalled();
  else expect(ssh.spawn).not.toHaveBeenCalled();
});

describe("pipes to another computer", () => {
  /** A Hook behind the pipe: answers each request on its own stdout, closing like the real one when told to. */
  function hookBehindPipe(headers: string) {
    const pipes: Array<{ requests: number; kill: ReturnType<typeof vi.fn> }> = [];
    ssh.spawn.mockImplementation(() => {
      const pipe = { requests: 0, kill: vi.fn() };
      pipes.push(pipe);
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: pipe.kill });
      child.stdin.on("data", () => { pipe.requests += 1; child.stdout.write(`HTTP/1.1 200 OK\r\nContent-Length: 2\r\n${headers}\r\n{}`); });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    });
    for (const channel of held.splice(0)) channel.release();
    return pipes;
  }
  const ask = async () => {
    const answer = hookRequest(computer, "GET", "/v1/overview");
    await vi.advanceTimersByTimeAsync(0);
    expect((await answer).body.toString()).toBe("{}");
    await vi.advanceTimersByTimeAsync(0);
  };

  it("carries the next request on the pipe that is open, and closes it before the Hook would", async () => {
    const pipes = hookBehindPipe("Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n");
    await ask(); await ask();
    expect(pipes.map(p => p.requests)).toEqual([2]);
    await vi.advanceTimersByTimeAsync(3_900);
    expect(pipes[0].kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(pipes[0].kill).toHaveBeenCalled();
    await ask();
    expect(pipes.map(p => p.requests)).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("gives requests at the same time a pipe each and keeps at most eight", async () => {
    const pipes = hookBehindPipe("Connection: keep-alive\r\nKeep-Alive: timeout=5\r\n");
    await Promise.all(Array.from({ length: 10 }, ask));
    expect(pipes).toHaveLength(10);
    expect(pipes.filter(p => p.kill.mock.calls.length)).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5_000);
  });

  it("keeps no pipe the Hook closes or does not vouch for", async () => {
    for (const headers of ["Connection: close\r\n", ""]) {
      const pipes = hookBehindPipe(headers);
      await ask(); await ask();
      expect(pipes.map(p => p.requests)).toEqual([1, 1]);
    }
  });
});
