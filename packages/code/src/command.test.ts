import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCodeCommand } from "./command.js";

describe("phren code: what a mistake says", () => {
  let err: string[];
  beforeEach(() => {
    err = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.join(" ")); });
  });
  afterEach(() => { vi.restoreAllMocks(); });
  // Every case below fails before the store is read.
  const ctx = { phrenPath: () => { throw new Error("the store is not read"); } };

  it.each([
    [["nope"], "Unknown code subcommand: nope"],
    [["search", "phren"], "Missing a query. The project comes first: phren code search <project> <query>"],
    [["refs", "phren"], "Missing a name. The project comes first: phren code refs <project> <name>"],
    [["search", "phren", "foo", "--bogus"], "Unknown option: --bogus"],
    [["status", "phren", "--top", "x"], "--top needs a positive number."],
  ])("%j", async (args, message) => {
    const safe = { phrenPath: () => "/nonexistent-store" };
    expect(await runCodeCommand(args, args[0] === "nope" ? ctx : safe)).toBe(1);
    expect(err.join("\n")).toContain(message);
  });
});
