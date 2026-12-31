import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcRoot = path.join(packageRoot, "src");

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(fullPath);
    return entry.name.endsWith(".ts") ? [fullPath] : [];
  });
}

function registeredCommands(): Set<string> {
  const registered = new Set<string>();
  for (const file of sourceFiles(srcRoot)) {
    const source = fs.readFileSync(file, "utf8");
    for (const match of source.matchAll(/registerCommand\(\s*["'`]([^"'`]+)["'`]/g)) {
      registered.add(match[1]);
    }
  }
  return registered;
}

describe("command registration", () => {
  it("registers every declared command and every phren command a tree node or menu uses", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    const declared: string[] = (pkg.contributes?.commands ?? []).map((entry: { command: string }) => entry.command);

    const used = new Set<string>();
    for (const entries of Object.values(pkg.contributes?.menus ?? {}) as Array<Array<{ command?: string }>>) {
      for (const entry of entries) {
        if (entry.command?.startsWith("phren.")) used.add(entry.command);
      }
    }
    const treeNodes = fs.readFileSync(path.join(srcRoot, "providers/tree-nodes.ts"), "utf8");
    for (const match of treeNodes.matchAll(/command:\s*["'`](phren\.[^"'`]+)["'`]/g)) {
      used.add(match[1]);
    }

    const registered = registeredCommands();
    expect(declared.filter((command) => !registered.has(command))).toEqual([]);
    expect([...used].filter((command) => !registered.has(command))).toEqual([]);
  });
});
