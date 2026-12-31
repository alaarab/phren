import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { lookupCommand, REGISTRY } from "../cli-registry.js";
import { grantAdmin, runCliSpawn, setupIsolatedCliEnv } from "../test-helpers.js";

const read = (file: string) => readFileSync(new URL("../../../../" + file, import.meta.url), "utf8");
const site = read("docs/docs.html");
const cards = [...site.matchAll(/class="ref-card-name">(phren[^<]*)</g)]
  .map(match => match[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">"));

it("keeps the quick reference, site and text reference on real CLI commands", () => {
  const quick = read("README.md").split("## CLI quick reference")[1].split("```")[1];
  const full = read("docs/llms-full.txt").split("CLI Commands:")[1];
  const commands = [...quick.split("\n"), ...full.split("\n"), ...cards]
    .map(line => line.trim().split(/\s{2,}/)[0]).filter(line => line.startsWith("phren "));
  expect(cards.length).toBeGreaterThan(50);
  for (const line of commands) {
    const [, name, sub] = line.split(/\s+/);
    const command = lookupCommand(name);
    expect(command, line).toBeDefined();
    if (command?.subcommands && sub && /^[a-z][a-z-]*(\|[a-z-]+)*$/.test(sub)) {
      const names = command.subcommands.map(entry => entry.name);
      for (const option of sub.split("|")) expect(names, line).toContain(option);
    }
  }
});

it("names every visible CLI command in a page of the manual", () => {
  const docs = new URL("../../../../docs/", import.meta.url);
  const manual = readdirSync(docs).filter(file => file.endsWith(".md"))
    .map(file => readFileSync(new URL(file, docs), "utf8")).join("\n");
  const visible = REGISTRY.filter(command => !command.hidden)
    .flatMap(command => [command.name, ...(command.subcommands ?? []).map(sub => `${command.name} ${sub.name}`)]);
  const missing = visible.filter(command =>
    !new RegExp(`phren ${command.replaceAll(".", "\\.")}(?![\\w.-]*\\w)`).test(manual));
  expect(missing, "add these to docs/cli.md").toEqual([]);
});

it("documents the required text and project for note edits and team promotion", () => {
  const noteEdit = lookupCommand("note")!.subcommands!.find(sub => sub.name === "edit")!;
  expect(cards).toContain(noteEdit.usage);
  expect(read("docs/architecture-team-stores.md")).toMatch(/^phren promote \S+ "[^"]+" --to \S+$/m);
});

it("applies the website's governance and capture examples to a temporary store", () => {
  const store = setupIsolatedCliEnv("phren-docs-");
  try {
    grantAdmin(store.phrenDir);
    const examples = site.match(/phren config (?:(?:policy|workflow) set|proactivity) [^<\n]+/g) ?? [];
    expect(examples).toHaveLength(3);
    const results = examples.map(line => {
      const result = runCliSpawn(line.split(" ").slice(1), store.env());
      expect(result.exitCode, line + "\n" + result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    });
    expect(results).toMatchObject([
      { ttlDays: 90, decay: { d60: 0.8 } },
      { findingSensitivity: "aggressive" },
      { configured: { proactivity: "medium" } },
    ]);
  } finally { store.cleanup(); }
});
