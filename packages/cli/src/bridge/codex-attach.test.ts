import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { explicitAgentCommand } from "./terminal-tmux.js";

it.skipIf(process.platform === "win32")("waits for a late socket and retries a dropped Codex attachment with identical arguments", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "attach-"));
  const socket = path.join(dir, "app.sock"), calls = path.join(dir, "calls");
  const server = createServer();
  try {
    await writeFile(path.join(dir, "codex"), '#!/bin/sh\necho "$@" >> calls\n[ -S "${4#unix://}" ] || exit 2\n[ -f started ] || { touch started; exit 1; }\n', { mode: 0o700 });
    const args = ["resume", "thread", "--remote", "unix://" + socket, "--model", "a'b"];
    const command = explicitAgentCommand("codex", args, { PATH: dir });
    const run = promisify(execFile)("/bin/sh", ["-c", command], { cwd: dir, env: { PATH: dir + ":/bin:/usr/bin" }, timeout: 8000 }).catch(error => error);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await readFile(calls, "utf8").catch(() => "")).toBe("");
    await new Promise<void>(resolve => server.listen(socket, resolve));
    expect(await run).toMatchObject({ stdout: "", stderr: expect.stringContaining("Retrying attachment") });
    expect(await readFile(calls, "utf8")).toBe((args.join(" ") + "\n").repeat(2));
  } finally { server.close(); await rm(dir, { recursive: true, force: true }); }
}, 10000);
