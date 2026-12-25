/**
 * What a hook process loads before it runs. Hooks start on every prompt and tool call, so a module they pull in and
 * never run is paid for thousands of times a day; one static import is enough to bring back a whole subsystem.
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { lookupCommand } from "../cli-registry.js";

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Every source file reached from `entry` by static imports and re-exports, type-only ones aside. */
function staticGraph(entry: string): Set<string> {
  const seen = new Set<string>(), queue = [entry];
  for (let file = queue.pop(); file; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = fs.readFileSync(path.join(src, file), "utf8");
    for (const [, specifier] of source.matchAll(/^(?:import|export)\s+(?!type\b)(?:[\w*{}\s,$]+?from\s+)?["'](\.[^"']+)["']/gm)) {
      queue.push(path.join(path.dirname(file), specifier).replace(/\.js$/, ".ts"));
    }
  }
  return new Set([...seen].map(file => file.split(path.sep).join("/")));
}

describe("lifecycle hooks load only what they run", () => {
  it.each(["session-tool-hook", "session-stop", "session-start", "hooks"])("cli/%s.ts leaves the fan-out launcher and the Hook's readers out", (name) => {
    const graph = staticGraph(`cli/${name}.ts`);
    expect(graph.has("shared/index.ts")).toBe(true); // the walk works
    expect([...graph].filter(file => file.startsWith("fanout/") || file.startsWith("bridge/transcript"))).toEqual([]);
  });

  it("bridge status and account commands do not load the Hook server", () => {
    expect(staticGraph("bridge/command.ts").has("bridge/server.ts")).toBe(false);
  });

  it("the registry loads each hook's own handler file", () => {
    expect(fs.readFileSync(path.join(src, "cli-registry.ts"), "utf8")).not.toContain('import("./cli/hooks-session.js")');
  });
});

describe("the short-lived bundle", () => {
  const dist = path.resolve(src, "../dist");
  const names = [.../SHORT_LIVED = new Set\(\[([\s\S]*?)\]\)/.exec(fs.readFileSync(path.join(src, "launch.ts"), "utf8"))![1].matchAll(/"([^"]+)"/g)].map(match => match[1]);

  it("serves known commands, none of them long-lived", () => {
    for (const name of names.filter(name => !name.startsWith("-"))) expect(lookupCommand(name)?.name, name).toBe(name);
    for (const name of ["mcp", "shell", "bridge", "web-ui", "agent"]) expect(names).not.toContain(name);
    // Standalone commands promise to write nothing, and the bundle turns the compile cache on.
    for (const name of names) expect(lookupCommand(name)?.standalone, name).toBeFalsy();
  });

  it("answers version probes without loading the CLI or its dependencies", () => {
    const probe = fs.mkdtempSync(path.join(process.env.HOME!, "version-"));
    try {
      fs.mkdirSync(path.join(probe, "dist"));
      fs.writeFileSync(path.join(probe, "package.json"), JSON.stringify({ type: "module", version: "1.2.3" }));
      for (const file of ["index.js", "package-metadata.js", "compile-cache.js"]) {
        fs.copyFileSync(path.join(dist, file), path.join(probe, "dist", file));
      }
      for (const flag of ["--version", "-v", "version"]) {
        expect(execFileSync(process.execPath, [path.join(probe, "dist/index.js"), flag], { encoding: "utf8" }).trim()).toBe("phren v1.2.3");
      }
    } finally { fs.rmSync(probe, { recursive: true, force: true }); }
  });

  it("finds the package files the plain modules find", () => {
    const run = (entry: string, ...args: string[]) => execFileSync(process.execPath, [path.join(dist, entry), ...args], { encoding: "utf8" });
    for (const args of [["--version"], ["--help"], ["help", "all"]]) expect(run("index.js", ...args)).toBe(run("main.js", ...args));
    expect(run("index.js", "--version")).toContain(JSON.parse(fs.readFileSync(path.resolve(dist, "../package.json"), "utf8")).version);
    // A module's own path must survive bundling, or its assets and package.json are looked for beside the chunk.
    const bundle = path.join(dist, "short-lived");
    for (const file of fs.readdirSync(bundle)) {
      const text = fs.readFileSync(path.join(bundle, file), "utf8").replaceAll("__phrenCreateRequire(import.meta.url)", "");
      for (const [use] of text.matchAll(/.{0,120}import\.meta\.url/g)) expect(use, file).toMatch(/new URL\("\.\.\/[^"]+", import\.meta\.url$/);
    }
  });
});
