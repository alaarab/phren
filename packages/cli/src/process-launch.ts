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

/** What where.exe prints for a command. Null when it is not on PATH; throws when the search did not finish. */
function where(cmd: string, timeout: number): string | null {
  const program = process.env.SystemRoot ? path.join(process.env.SystemRoot, "System32", "where.exe") : "where.exe";
  try {
    return execFileSync(program, [cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout });
  } catch (error) {
    const { status, code, message } = error as { status?: number | null; code?: string; message: string };
    if (status === 1) return null;
    throw new Error(`Could not look up ${cmd} on PATH: ${code === "ETIMEDOUT" ? `where.exe gave no answer in ${timeout / 1000} seconds. The computer may be busy; try again.` : message}`);
  }
}

const isPlainName = (cmd: string) => process.platform === "win32" && !/[\\/]/.test(cmd) && !path.extname(cmd);

/** For optional tools: a search that fails leaves the plain name, which still starts an .exe. */
export function resolveExecCommand(cmd: string): ResolvedExecCommand {
  let found: string | null = null;
  if (isPlainName(cmd)) try { found = where(cmd, 5000); } catch { /* the plain name */ }
  return normalizeExecCommand(cmd, process.platform, found);
}

// Use argv directly for executables. A batch file needs an explicit cmd.exe:
// /s removes one outer pair of quotes, and Node must leave the inner ones alone.
export function prepareCommand(name: string, args: string[]) {
  // A busy computer can need many seconds. The plain name would not start a batch file such as pnpm.cmd.
  const { command, shell } = normalizeExecCommand(name, process.platform, isPlainName(name) ? where(name, 30_000) : null);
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
