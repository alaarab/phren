import { execFile } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { bridgeRoot } from "./protocol.js";

/**
 * The Hook and the `phren` command are installed separately: `phren bridge
 * update` copies its own bundle, while the command is a global npm package that
 * the prompt, session and stop hooks and the MCP server start. A Hook update
 * brings the command along, or says how to when npm does not own it.
 */
export interface InstalledCommand { root: string; version: string; kind: "npm" | "other" | "checkout"; prefix?: string }

const read = (file: string) => { try { return readFileSync(file, "utf8"); } catch { return undefined; } };
const real = (file: string) => { try { return realpathSync(file); } catch { return undefined; } };
function packageVersion(root: string): string | undefined {
  try {
    const manifest = JSON.parse(read(path.join(root, "package.json")) ?? "null") as { name?: string; version?: string } | null;
    return manifest?.name === "@phren/cli" && /^\d+\.\d+\.\d+/.test(manifest.version ?? "") ? manifest.version : undefined;
  } catch { return undefined; }
}

/** Below zero when `a` is older than `b`. A prerelease counts as its release. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.-]/).map(Number), right = b.split(/[.-]/).map(Number);
  for (let part = 0; part < 3; part++) if (left[part] !== right[part]) return left[part] - right[part];
  return 0;
}

/** Every `phren` command a shell here would find: the packages behind PATH, `phren init`'s wrapper and this Node's own global folder. */
export function installedCommands(env: NodeJS.ProcessEnv = process.env, node = process.execPath): InstalledCommand[] {
  const entries: string[] = [];
  for (const directory of (env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    for (const name of process.platform === "win32" ? ["phren.cmd"] : ["phren"]) {
      const file = real(path.join(directory, name));
      if (!file) continue;
      if (path.basename(file) === "index.js") { entries.push(file); continue; }
      // The wrapper starts the entry it names; npm's Windows shim sits beside node_modules.
      if (name === "phren.cmd") entries.push(path.join(path.dirname(file), "node_modules/@phren/cli/dist/index.js"));
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? Infinity) > 16_384) continue;
      const wrapper = read(file);
      if (wrapper?.includes("PHREN_CLI_WRAPPER")) entries.push(...[...wrapper.matchAll(/['"]([^'"\n]+[\\/]dist[\\/]index\.js)['"]/g)].map(match => match[1]));
    }
  }
  entries.push(path.join(path.dirname(node), process.platform === "win32" ? "" : "..", process.platform === "win32" ? "" : "lib", "node_modules/@phren/cli/dist/index.js"));
  const found = new Map<string, InstalledCommand>();
  for (const entry of entries) {
    const file = real(entry), root = file && path.resolve(path.dirname(file), "..");
    // npx puts its own throwaway copy on PATH; nothing starts it later.
    if (!root || found.has(root) || root.split(path.sep).includes("_npx")) continue;
    const version = packageVersion(root);
    if (!version) continue;
    if (!root.split(path.sep).includes("node_modules")) { found.set(root, { root, version, kind: "checkout" }); continue; }
    const tail = path.join(...(process.platform === "win32" ? [] : ["lib"]), "node_modules", "@phren", "cli");
    const npm = root.endsWith(path.sep + tail) && !/[\\/](\.?pnpm|\.bun|yarn)[\\/]/.test(root);
    found.set(root, { root, version, ...(npm ? { kind: "npm" as const, prefix: root.slice(0, -tail.length - 1) } : { kind: "other" as const }) });
  }
  return [...found.values()];
}

type Npm = (args: string[], env: NodeJS.ProcessEnv) => Promise<string | undefined>;
/** Runs npm; answers with the reason when it fails. */
const runNpm: Npm = (args, env) => new Promise(resolve => {
  execFile(process.platform === "win32" ? "npm.cmd" : "npm", args, { env, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, shell: process.platform === "win32", windowsHide: true },
    (error, _stdout, stderr) => resolve(error ? (String(stderr).split("\n").find(line => /npm (error|ERR!)/.test(line)) ?? error.message).trim().slice(0, 300) : undefined));
});

/** Brings every older `phren` command here to the Hook's version. Returns the lines to print; never throws, since the Hook itself is already updated. */
export async function updateCommands(version: string, deps: { commands?: InstalledCommand[]; npm?: Npm } = {}): Promise<string[]> {
  if (process.env.PHREN_UPDATE_COMMAND === "off" || !/^\d+\.\d+\.\d+$/.test(version)) return [];
  const lines: string[] = [];
  for (const command of deps.commands ?? installedCommands()) {
    if (compareVersions(command.version, version) >= 0) continue;
    const spec = `@phren/cli@${version}`;
    if (command.kind === "checkout") {
      lines.push(`The phren command runs from the source checkout ${command.root} and is still ${command.version}. Update it with: phren update`);
    } else if (command.kind === "other") {
      lines.push(`The phren command in ${command.root} is still ${command.version}. Update it with the package manager that installed it, to ${spec}.`);
    } else {
      // That prefix's own Node first, so npm and its scripts are the ones this copy was installed with.
      const bin = process.platform === "win32" ? command.prefix! : path.join(command.prefix!, "bin");
      const failed = await (deps.npm ?? runNpm)(["install", "-g", "--prefix", command.prefix!, "--no-audit", "--no-fund", "--prefer-online", spec],
        { ...process.env, PATH: [bin, path.dirname(process.execPath), process.env.PATH ?? ""].join(path.delimiter) });
      const now = packageVersion(command.root);
      lines.push(!failed && now === version ? `phren command updated from ${command.version} to ${version}. Running sessions keep the old one until they restart.`
        : `The phren command is still ${now ?? command.version}: ${failed ?? "npm changed nothing"}. Update it with: npm install -g --prefix ${command.prefix} ${spec}`);
    }
  }
  return lines;
}

/** What to do when this command and the installed Hook differ in version; undefined when they match or no Hook is installed. */
export function versionDrift(command: string, root = bridgeRoot()): string | undefined {
  let hook: string | undefined;
  try { hook = (JSON.parse(read(path.join(root, "installed.json")) ?? "null") as { version?: string } | null)?.version; } catch { return undefined; }
  if (!hook || !/^\d+\.\d+\.\d+/.test(hook) || !/^\d+\.\d+\.\d+/.test(command)) return undefined;
  const order = compareVersions(command, hook);
  return order === 0 ? undefined : order < 0 ? `The phren command is ${command} but Phren Hook is ${hook}. Run: npm install -g @phren/cli@${hook}`
    : `Phren Hook is ${hook} but the phren command is ${command}. Run: phren bridge update`;
}
