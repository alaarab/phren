import { describe, expect, it } from "vitest";
import {
  suggestCommand,
  REGISTRY,
} from "./cli-registry.js";
import { unknownSubcommand } from "./text-distance.js";

describe("cli-registry: shape invariants", () => {
  it("every entry is unique, described, not both featured and hidden, with unique subcommands", () => {
    const seen = new Set<string>();
    for (const cmd of REGISTRY) {
      expect(seen.has(cmd.name), `duplicate name: ${cmd.name}`).toBe(false);
      seen.add(cmd.name);
      expect(cmd.featured && cmd.hidden, `${cmd.name}: featured and hidden are mutually exclusive`).toBeFalsy();
      expect(cmd.usage.trim().length, `${cmd.name}: empty usage`).toBeGreaterThan(0);
      expect(cmd.summary.trim().length, `${cmd.name}: empty summary`).toBeGreaterThan(0);
      const subs = new Set<string>();
      for (const sub of cmd.subcommands ?? []) {
        expect(subs.has(sub.name), `${cmd.name}.${sub.name}: duplicate subcommand`).toBe(false);
        subs.add(sub.name);
      }
    }
  });
});


describe("unknownSubcommand", () => {
  it("names what was typed, suggests a close subcommand and ends with the usage", () => {
    expect(unknownSubcommand("schedule", "hsitory", ["list", "history"], "Usage: phren schedule <list|history>"))
      .toBe("Unknown schedule subcommand: hsitory\nDid you mean: phren schedule history\nUsage: phren schedule <list|history>");
    expect(unknownSubcommand("issue", "frobnicate", ["list", "show"], "Usage: x")).toBe("Unknown issue subcommand: frobnicate\nUsage: x");
  });
});

describe("suggestCommand", () => {
  it("names the command a typo meant", () => {
    expect(suggestCommand("serch")).toBe("search");
    expect(suggestCommand("statsu")).toBe("status");
    expect(suggestCommand("skill")).toBe("skills");
    expect(suggestCommand("Status")).toBe("status");
  });

  it("stays quiet for names nothing is close to, flags and hidden commands", () => {
    expect(suggestCommand("frobnicate")).toBeUndefined();
    expect(suggestCommand("zz")).toBeUndefined();
    expect(suggestCommand("--bogus")).toBeUndefined();
    expect(suggestCommand("hook-promt")).toBeUndefined();
  });
});
