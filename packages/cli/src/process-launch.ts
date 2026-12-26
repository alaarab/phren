import * as path from "node:path";
import { execFileSync } from "node:child_process";

interface ResolvedExecCommand {
  command: string;
  shell: boolean;
}

function needsCommandShell(cmd: string): boolean {
  return /\.(cmd|bat)$/i.test(path.basename(cmd));
}

export function normalizeExecCommand(
  cmd: string,
  platform: NodeJS.Platform = process.platform,
  whereOutput?: string | null,
): ResolvedExecCommand {
  if (platform !== "win32") return { command: cmd, shell: false };

  if (cmd.includes("\\") || cmd.includes("/") || /\.[A-Za-z0-9]+$/i.test(path.basename(cmd))) {
    return { command: cmd, shell: needsCommandShell(cmd) };
  }

  const candidate = (whereOutput || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(line => /\.(exe|com|cmd|bat)$/i.test(line));
  const resolved = candidate || cmd;
  return { command: resolved, shell: needsCommandShell(resolved) };
}

export function resolveExecCommand(cmd: string): ResolvedExecCommand {
  if (process.platform !== "win32" || /[\\/]/.test(cmd) || path.extname(cmd)) return normalizeExecCommand(cmd);
  try {
    const where = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "where.exe") : "where.exe";
    const whereOutput = execFileSync(where, [cmd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    });
    return normalizeExecCommand(cmd, process.platform, whereOutput);
  } catch {
    return normalizeExecCommand(cmd, process.platform, null);
  }
}

// Use argv directly for executables. A batch file needs an explicit cmd.exe:
// /s removes one outer pair of quotes, and Node must leave the inner ones alone.
export function prepareCommand(name: string, args: string[]) {
  const { command, shell } = resolveExecCommand(name);
  if (!shell) return { command, args, windowsVerbatimArguments: false };
  const quote = (arg: string) => {
    // Paired quotes keep metacharacters inside the quoted argument in
    // cmd.exe. The Windows argv parser consumes doubled backslashes before
    // a quote, including the one closing a directory path.
    return '"' + arg.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, "$1$1") + '"';
  };
  const line = [command, ...args].map(quote).join(" ");
  return {
    command: process.env.ComSpec || "cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", '"' + line + '"'],
    windowsVerbatimArguments: true,
  };
}
