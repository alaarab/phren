import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import { makeTempDir } from "./test-helpers.js";
import {
  readStoreRegistry,
  readStoreRegistryDetailed,
  writeStoreRegistry,
  resolveAllStores,
  getPrimaryStore,
  getReadableStores,
  getNonPrimaryStores,
  findStoreByName,
  addStoreToRegistry,
  removeStoreFromRegistry,
  generateStoreId,
  readTeamBootstrap,
  storesFilePath,
  attachedStoresFilePath,
  ignoredSyncedStores,
  getUnavailableStores,
  describeUnavailableStore,
  type StoreRegistry,
  type StoreEntry,
} from "./store-registry.js";

const syncedYamlPrimary = (folder: string) =>
  `version: 1\nstores:\n  - id: aaa11111\n    name: personal\n    path: ${folder}\n    role: primary\n    sync: managed-git\n`;

describe("store-registry", () => {
  let tmp: { path: string; cleanup: () => void };
  let phrenDir: string;
  const origFedPaths = process.env.PHREN_FEDERATION_PATHS;

  beforeEach(() => {
    tmp = makeTempDir("store-registry-test-");
    phrenDir = path.join(tmp.path, ".phren");
    fs.mkdirSync(phrenDir, { recursive: true });
    delete process.env.PHREN_FEDERATION_PATHS;
  });

  afterEach(() => {
    if (origFedPaths !== undefined) {
      process.env.PHREN_FEDERATION_PATHS = origFedPaths;
    } else {
      delete process.env.PHREN_FEDERATION_PATHS;
    }
    tmp.cleanup();
  });

  // ── generateStoreId ──────────────────────────────────────────────────────

  describe("generateStoreId", () => {
    it("returns unique 8-char hex strings", () => {
      const ids = Array.from({ length: 50 }, () => generateStoreId());
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}$/);
      expect(new Set(ids).size).toBe(50);
    });
  });

  // ── readStoreRegistry ────────────────────────────────────────────────────

  describe("readStoreRegistry", () => {
    it.each([
      ["does not exist", null],
      ["is invalid YAML", "not: valid: yaml: ["],
      ["has the wrong version", "version: 2\nstores: []\n"],
      ["has no stores array", "version: 1\n"],
    ])("returns null when stores.yaml %s", (_label, content) => {
      if (content !== null) fs.writeFileSync(storesFilePath(phrenDir), content);
      expect(readStoreRegistry(phrenDir)).toBeNull();
    });

    it("parses a valid registry", () => {
      // Use forward slashes in YAML paths to avoid Windows backslash escaping issues
      const teamDir = path.join(tmp.path, "team");
      const yaml = `version: 1
stores:
  - id: "abc12345"
    name: personal
    path: "${phrenDir.replace(/\\/g, "/")}"
    role: primary
    sync: managed-git
  - id: "def67890"
    name: team-forge
    path: "${teamDir.replace(/\\/g, "/")}"
    role: team
    sync: managed-git
    remote: "git@github.com:test/repo.git"
    projects:
      - forge
      - forge-api
`;
      fs.mkdirSync(teamDir, { recursive: true });
      fs.writeFileSync(storesFilePath(phrenDir), yaml);

      const registry = readStoreRegistry(phrenDir);
      expect(registry).not.toBeNull();
      expect(registry!.version).toBe(1);
      expect(registry!.stores).toHaveLength(2);
      expect(registry!.stores[0].name).toBe("personal");
      expect(registry!.stores[0].role).toBe("primary");
      expect(registry!.stores[1].name).toBe("team-forge");
      expect(registry!.stores[1].remote).toBe("git@github.com:test/repo.git");
      expect(registry!.stores[1].projects).toEqual(["forge", "forge-api"]);
    });

    it("returns null when a store entry is missing required fields", () => {
      const yaml = `version: 1
stores:
  - name: personal
    path: "${phrenDir}"
    role: primary
    sync: managed-git
`;
      fs.writeFileSync(storesFilePath(phrenDir), yaml);
      // Missing id → normalizeRegistry returns null
      expect(readStoreRegistry(phrenDir)).toBeNull();
    });
  });

  // ── writeStoreRegistry ───────────────────────────────────────────────────

  describe("writeStoreRegistry", () => {
    it("round-trips a registry", () => {
      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "bbb22222", name: "team", path: path.join(tmp.path, "team"), role: "team", sync: "managed-git", remote: "git@gh.com:t.git" },
        ],
      };

      writeStoreRegistry(phrenDir, registry);
      const loaded = readStoreRegistry(phrenDir);
      expect(loaded).not.toBeNull();
      expect(loaded!.stores).toHaveLength(2);
      expect(loaded!.stores[0].id).toBe("aaa11111");
      expect(loaded!.stores[1].remote).toBe("git@gh.com:t.git");
    });

    it.each([
      ["no primary store", () => [{ id: "aaa11111", name: "team", path: phrenDir, role: "team", sync: "managed-git" }], /exactly one primary/],
      ["duplicate names", () => [
        { id: "aaa11111", name: "same", path: phrenDir, role: "primary", sync: "managed-git" },
        { id: "bbb22222", name: "same", path: path.join(tmp.path, "x"), role: "team", sync: "managed-git" },
      ], /Duplicate store name/],
      ["duplicate IDs", () => [
        { id: "aaa11111", name: "a", path: phrenDir, role: "primary", sync: "managed-git" },
        { id: "aaa11111", name: "b", path: path.join(tmp.path, "x"), role: "team", sync: "managed-git" },
      ], /Duplicate store id/],
      ["an invalid role", () => [{ id: "aaa11111", name: "a", path: phrenDir, role: "admin", sync: "managed-git" }], /invalid role/],
    ] as [string, () => unknown[], RegExp][])("rejects a registry with %s", (_label, stores, message) => {
      const registry = { version: 1, stores: stores() } as StoreRegistry;
      expect(() => writeStoreRegistry(phrenDir, registry)).toThrow(message);
    });
  });

  // ── resolveAllStores ─────────────────────────────────────────────────────

  describe("resolveAllStores", () => {
    it("returns implicit primary when no stores.yaml exists", () => {
      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(1);
      expect(stores[0].role).toBe("primary");
      expect(stores[0].name).toBe("personal");
      expect(stores[0].path).toBe(phrenDir);
    });

    it("returns registry stores when stores.yaml exists", () => {
      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
        ],
      };
      writeStoreRegistry(phrenDir, registry);

      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(1);
      expect(stores[0].id).toBe("aaa11111");
    });

    it("appends PHREN_FEDERATION_PATHS entries as readonly stores", () => {
      const fedStore = path.join(tmp.path, "fed-store");
      fs.mkdirSync(fedStore, { recursive: true });
      process.env.PHREN_FEDERATION_PATHS = fedStore;

      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(2);
      expect(stores[1].role).toBe("readonly");
      expect(stores[1].sync).toBe("pull-only");
      expect(stores[1].path).toBe(fedStore);
    });

    it("does not duplicate federation paths already in registry", () => {
      const fedStore = path.join(tmp.path, "fed-store");
      fs.mkdirSync(fedStore, { recursive: true });

      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "bbb22222", name: "fed", path: fedStore, role: "readonly", sync: "pull-only" },
        ],
      };
      writeStoreRegistry(phrenDir, registry);
      process.env.PHREN_FEDERATION_PATHS = fedStore;

      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(2); // not 3
    });

    it("skips non-existent federation paths", () => {
      process.env.PHREN_FEDERATION_PATHS = "/nonexistent/path/that/does/not/exist";
      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(1); // just implicit primary
    });

    it("marks each store with whether its path exists on this machine", () => {
      const presentDir = path.join(tmp.path, "present");
      fs.mkdirSync(presentDir, { recursive: true });
      writeStoreRegistry(phrenDir, {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "bbb22222", name: "present", path: presentDir, role: "team", sync: "managed-git" },
          { id: "ccc33333", name: "absent", path: path.join(tmp.path, "absent"), role: "team", sync: "managed-git" },
        ],
      });

      const stores = resolveAllStores(phrenDir);
      expect(stores.find((s) => s.name === "present")!.available).toBe(true);
      expect(stores.find((s) => s.name === "absent")!.available).toBe(false);
    });

    it("still returns declared stores that are absent locally", () => {
      // Filtering them out would be worse than useless: write routing could no
      // longer tell "no store claims this" from "the claiming store is missing".
      writeStoreRegistry(phrenDir, {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "ccc33333", name: "absent", path: path.join(tmp.path, "absent"), role: "team", sync: "managed-git", projects: ["forge"] },
        ],
      });

      const stores = resolveAllStores(phrenDir);
      expect(stores).toHaveLength(2);
      expect(stores.find((s) => s.name === "absent")!.projects).toEqual(["forge"]);
    });
  });

  // ── availability helpers ─────────────────────────────────────────────────

  describe("getUnavailableStores / describeUnavailableStore", () => {
    it("lists only the stores that are missing locally", () => {
      writeStoreRegistry(phrenDir, {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "ccc33333", name: "absent", path: path.join(tmp.path, "absent"), role: "team", sync: "managed-git" },
        ],
      });

      const missing = getUnavailableStores(phrenDir);
      expect(missing).toHaveLength(1);
      expect(missing[0].name).toBe("absent");
    });

    it("describes the store, its expected path, and the remedy", () => {
      const store: StoreEntry = {
        id: "ccc33333",
        name: "work-shared",
        path: "/nope/.phren-work-shared",
        role: "team",
        sync: "managed-git",
        remote: "git@github.com:acme/shared.git",
        available: false,
      };
      const detail = describeUnavailableStore(store);
      expect(detail).toContain("work-shared");
      expect(detail).toContain("/nope/.phren-work-shared");
      expect(detail).toContain("git@github.com:acme/shared.git");
    });
  });

  // ── availability must not leak into the shared file ───────────────────────

  describe("writeStoreRegistry", () => {
    it("never persists the computed `available` flag to stores.yaml", () => {
      // stores.yaml is shared across machines via git; availability is local.
      writeStoreRegistry(phrenDir, {
        version: 1,
        stores: [{ id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git", available: true }],
      });
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).not.toContain("available");
    });
  });

  // ── getPrimaryStore / getReadableStores / getNonPrimaryStores ────────────

  describe("store accessors", () => {
    it("uses this computer's store folder when the synced primary entry names another one", () => {
      const elsewhere = path.join(phrenDir, "..", "elsewhere");
      const registry = syncedYamlPrimary(elsewhere);
      fs.writeFileSync(storesFilePath(phrenDir), registry);
      expect(getPrimaryStore(phrenDir).path).toBe(phrenDir);
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(registry);
    });

    it("getPrimaryStore returns the primary entry", () => {
      const primary = getPrimaryStore(phrenDir);
      expect(primary.role).toBe("primary");
      expect(primary.path).toBe(phrenDir);
    });

    it("getReadableStores returns all stores; getNonPrimaryStores excludes the primary", () => {
      const fedStore = path.join(tmp.path, "fed");
      fs.mkdirSync(fedStore, { recursive: true });
      process.env.PHREN_FEDERATION_PATHS = fedStore;

      expect(getReadableStores(phrenDir)).toHaveLength(2);
      const nonPrimary = getNonPrimaryStores(phrenDir);
      expect(nonPrimary).toHaveLength(1);
      expect(nonPrimary[0].role).toBe("readonly");
    });
  });

  // ── findStoreByName ──────────────────────────────────────────────────────

  describe("findStoreByName", () => {
    it("finds by name", () => {
      const store = findStoreByName(phrenDir, "personal");
      expect(store).toBeDefined();
      expect(store!.role).toBe("primary");
      expect(findStoreByName(phrenDir, "nonexistent")).toBeUndefined();
    });
  });

  // ── addStoreToRegistry / removeStoreFromRegistry ─────────────────────────

  describe("addStoreToRegistry", () => {
    it("creates stores.yaml with implicit primary + new entry", () => {
      const entry: StoreEntry = {
        id: "ccc33333",
        name: "team-forge",
        path: path.join(tmp.path, "team"),
        role: "team",
        sync: "managed-git",
        remote: "git@gh.com:team.git",
      };

      addStoreToRegistry(phrenDir, entry);

      const registry = readStoreRegistry(phrenDir);
      expect(registry).not.toBeNull();
      expect(registry!.stores).toHaveLength(2);
      expect(registry!.stores[0].role).toBe("primary");
      expect(registry!.stores[1].name).toBe("team-forge");
    });

    it("appends to existing registry", () => {
      const initial: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
        ],
      };
      writeStoreRegistry(phrenDir, initial);

      addStoreToRegistry(phrenDir, {
        id: "ddd44444", name: "company", path: path.join(tmp.path, "co"),
        role: "readonly", sync: "pull-only",
      });

      const registry = readStoreRegistry(phrenDir);
      expect(registry!.stores).toHaveLength(2);
    });

    it("rejects duplicate name", () => {
      addStoreToRegistry(phrenDir, {
        id: "eee55555", name: "team", path: path.join(tmp.path, "t1"),
        role: "team", sync: "managed-git",
      });
      expect(() => addStoreToRegistry(phrenDir, {
        id: "fff66666", name: "team", path: path.join(tmp.path, "t2"),
        role: "team", sync: "managed-git",
      })).toThrow(/already exists/);
    });
  });

  describe("removeStoreFromRegistry", () => {
    it("removes a non-primary store", () => {
      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
          { id: "bbb22222", name: "team", path: path.join(tmp.path, "team"), role: "team", sync: "managed-git" },
        ],
      };
      writeStoreRegistry(phrenDir, registry);

      const removed = removeStoreFromRegistry(phrenDir, "team");
      expect(removed.name).toBe("team");

      const updated = readStoreRegistry(phrenDir);
      expect(updated!.stores).toHaveLength(1);
    });

    it("refuses to remove primary store", () => {
      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
        ],
      };
      writeStoreRegistry(phrenDir, registry);

      expect(() => removeStoreFromRegistry(phrenDir, "personal")).toThrow(/Cannot remove the primary/);
    });

    it("throws for unknown store name", () => {
      const registry: StoreRegistry = {
        version: 1,
        stores: [
          { id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git" },
        ],
      };
      writeStoreRegistry(phrenDir, registry);

      expect(() => removeStoreFromRegistry(phrenDir, "nope")).toThrow(/not found/);
    });

    it("throws when no stores.yaml exists", () => {
      expect(() => removeStoreFromRegistry(phrenDir, "team")).toThrow(/No stores.yaml/);
    });
  });

  // ── registry hardening ───────────────────────────────────────────────────

  describe("malformed registries stay loud and are never rewritten", () => {
    /** Two-store registry with one invalid role — the 2026-08-01 field bug. */
    const oneBadRole = () => `version: 1
stores:
  - id: "aaa11111"
    name: personal
    path: "${phrenDir.replace(/\\/g, "/")}"
    role: primary
    sync: managed-git
  - id: "bbb22222"
    name: work
    path: "${path.join(tmp.path, "work").replace(/\\/g, "/")}"
    role: sidecar
    sync: managed-git
`;

    it("skips only the invalid entry instead of discarding the whole registry", () => {
      fs.writeFileSync(storesFilePath(phrenDir), oneBadRole());

      const result = readStoreRegistryDetailed(phrenDir);
      expect(result.registry).not.toBeNull();
      expect(result.registry!.stores.map((s) => s.name)).toEqual(["personal"]);
      expect(result.lossy).toBe(true);
      expect(result.problems.join(" ")).toMatch(/"work".*valid role.*sidecar.*skipped/s);
    });

    it("reads role \"secondary\" as \"team\" with a warning, not as a broken entry", () => {
      fs.mkdirSync(path.join(tmp.path, "work"));
      fs.writeFileSync(
        storesFilePath(phrenDir),
        oneBadRole().replace("role: sidecar", "role: secondary")
      );

      const result = readStoreRegistryDetailed(phrenDir);
      expect(result.registry!.stores.map((s) => [s.name, s.role])).toEqual([
        ["personal", "primary"],
        ["work", "team"],
      ]);
      expect(result.lossy).toBe(false);
      expect(result.problems.join(" ")).toMatch(/secondary.*reading it as "team"/);
    });

    it("readStoreRegistry warns on stderr instead of failing silently", () => {
      fs.writeFileSync(storesFilePath(phrenDir), oneBadRole());
      const warnings: string[] = [];
      const spy = vi.spyOn(console, "warn").mockImplementation((msg: unknown) => {
        warnings.push(String(msg));
      });
      try {
        readStoreRegistry(phrenDir);
      } finally {
        spy.mockRestore();
      }
      expect(warnings.join("\n")).toMatch(/stores\.yaml: store "work"/);
    });

    it("addStoreToRegistry refuses to bootstrap over a malformed stores.yaml", () => {
      // The regression this guards: a lossy read used to look like "no
      // registry", and store add would overwrite the user's file with a
      // fresh single-store registry — destroying every other entry.
      const original = oneBadRole();
      fs.writeFileSync(storesFilePath(phrenDir), original);

      expect(() =>
        addStoreToRegistry(phrenDir, {
          id: "ccc33333",
          name: "another",
          path: path.join(tmp.path, "another"),
          role: "team",
          sync: "managed-git",
        })
      ).toThrow(/could not be fully read.*refusing to rewrite/is);

      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(original);
    });

    it("addStoreToRegistry refuses when stores.yaml is unparsable YAML", () => {
      const original = "not: valid: yaml: [";
      fs.writeFileSync(storesFilePath(phrenDir), original);

      expect(() =>
        addStoreToRegistry(phrenDir, {
          id: "ccc33333",
          name: "another",
          path: path.join(tmp.path, "another"),
          role: "team",
          sync: "managed-git",
        })
      ).toThrow(/refusing to rewrite/i);
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(original);
    });

    it("removeStoreFromRegistry refuses to persist a lossy read", () => {
      const original = oneBadRole();
      fs.writeFileSync(storesFilePath(phrenDir), original);

      // "personal" parsed fine — but writing the registry back would drop
      // the skipped "work" entry, so the mutation must refuse.
      expect(() => removeStoreFromRegistry(phrenDir, "personal")).toThrow(/refusing to rewrite/i);
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(original);
    });

    it("a valid registry stays non-lossy and mutable", () => {
      fs.mkdirSync(path.join(tmp.path, "work"));
      fs.writeFileSync(
        storesFilePath(phrenDir),
        oneBadRole().replace("role: sidecar", "role: team")
      );
      const result = readStoreRegistryDetailed(phrenDir);
      expect(result.lossy).toBe(false);
      expect(result.problems).toEqual([]);

      addStoreToRegistry(phrenDir, {
        id: "ccc33333",
        name: "another",
        path: path.join(tmp.path, "another"),
        role: "readonly",
        sync: "pull-only",
      });
      expect(readStoreRegistry(phrenDir)!.stores).toHaveLength(3);
    });
  });

  // ── attachments are per machine ─────────────────────────────────────────

  describe("team stores are attached per machine, never through the synced store", () => {
    const primary = (): StoreEntry => ({
      id: "aaa11111", name: "personal", path: phrenDir, role: "primary", sync: "managed-git",
    });
    const team = (name: string, id: string): StoreEntry => ({
      id, name, path: path.join(tmp.path, name), role: "team", sync: "managed-git",
      remote: `git@example.com:${name}.git`,
    });
    const syncedYaml = (...stores: StoreEntry[]) =>
      `version: 1\nstores:\n${stores.map((s) =>
        `  - id: "${s.id}"\n    name: ${s.name}\n    path: "${s.path.replace(/\\/g, "/")}"\n    role: ${s.role}\n    sync: ${s.sync}\n`).join("")}`;

    it("joining a team store writes it to this machine's attached-stores.yaml, not the synced stores.yaml", () => {
      fs.mkdirSync(path.join(tmp.path, "work"));
      addStoreToRegistry(phrenDir, team("work", "bbb22222"));

      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).not.toContain("work");
      expect(attachedStoresFilePath(phrenDir)).toBe(path.join(phrenDir, ".runtime", "attached-stores.yaml"));
      expect(fs.readFileSync(attachedStoresFilePath(phrenDir), "utf8")).toContain("work");
      expect(resolveAllStores(phrenDir).map((s) => s.name)).toEqual(["personal", "work"]);
    });

    it("another machine on the same personal store sees only the primary", () => {
      fs.mkdirSync(path.join(tmp.path, "work"));
      addStoreToRegistry(phrenDir, team("work", "bbb22222"));

      // What git sync carries to the second machine: stores.yaml, not .runtime/.
      const other = path.join(tmp.path, "other", ".phren");
      fs.mkdirSync(other, { recursive: true });
      fs.copyFileSync(storesFilePath(phrenDir), storesFilePath(other));

      expect(resolveAllStores(other).map((s) => s.name)).toEqual(["personal"]);
      expect(getUnavailableStores(other)).toEqual([]);
    });

    it("retries legacy attachment migration after a skipped entry is repaired", () => {
      const work = team("work", "bbb22222");
      const docs = team("docs", "ccc33333");
      fs.mkdirSync(work.path);
      fs.mkdirSync(docs.path);
      const complete = syncedYaml(primary(), work, docs);
      const partial = complete.replace("role: team", "role: invalid");
      fs.writeFileSync(storesFilePath(phrenDir), partial);
      const read = readStoreRegistryDetailed(phrenDir);
      expect(read.lossy).toBe(true);
      expect(read.registry?.stores.map(s => s.name)).toEqual(["personal", "docs"]);
      expect(fs.existsSync(attachedStoresFilePath(phrenDir))).toBe(false);
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(partial);

      fs.writeFileSync(storesFilePath(phrenDir), complete);
      expect(resolveAllStores(phrenDir).map(s => s.name)).toEqual(["personal", "work", "docs"]);
      expect(fs.readFileSync(attachedStoresFilePath(phrenDir), "utf8")).toContain(work.id);
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(complete);
    });

    it("moves synced team entries into attached-stores.yaml once, keeping only those cloned here", () => {
      fs.mkdirSync(path.join(tmp.path, "work"));
      const synced = syncedYaml(primary(), team("work", "bbb22222"), team("elsewhere", "ccc33333"));
      fs.writeFileSync(storesFilePath(phrenDir), synced);

      expect(resolveAllStores(phrenDir).map((s) => s.name)).toEqual(["personal", "work"]);
      expect(fs.readFileSync(attachedStoresFilePath(phrenDir), "utf8")).toContain("bbb22222");
      expect(fs.readFileSync(attachedStoresFilePath(phrenDir), "utf8")).not.toContain("ccc33333");
      // Machines still on an older phren read the synced file, so it stays.
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(synced);
      expect(ignoredSyncedStores(phrenDir).map((s) => s.name)).toEqual(["elsewhere"]);
    });

    it("ignores team entries that reach the synced file after the move", () => {
      fs.writeFileSync(storesFilePath(phrenDir), syncedYaml(primary(), team("work", "bbb22222")));
      expect(resolveAllStores(phrenDir).map((s) => s.name)).toEqual(["personal"]);

      // An older phren on another machine joins a store whose folder happens
      // to exist here too; this machine never joined it.
      fs.mkdirSync(path.join(tmp.path, "late"));
      fs.writeFileSync(storesFilePath(phrenDir), syncedYaml(primary(), team("work", "bbb22222"), team("late", "ddd44444")));
      expect(resolveAllStores(phrenDir).map((s) => s.name)).toEqual(["personal"]);
    });

    it("attaching and detaching leave the synced file alone, including other machines' entries", () => {
      const synced = syncedYaml(primary(), team("elsewhere", "ccc33333"));
      fs.writeFileSync(storesFilePath(phrenDir), synced);

      addStoreToRegistry(phrenDir, team("work", "bbb22222"));
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(synced);
      removeStoreFromRegistry(phrenDir, "work");
      expect(fs.readFileSync(storesFilePath(phrenDir), "utf8")).toBe(synced);
      expect(resolveAllStores(phrenDir).map((s) => s.name)).toEqual(["personal"]);
    });

    it("an attached store whose folder is gone says how to restore or detach it", () => {
      addStoreToRegistry(phrenDir, team("work", "bbb22222"));
      const [missing] = getUnavailableStores(phrenDir);
      expect(describeUnavailableStore(missing)).toMatch(/attached on this machine.*git clone git@example.com:work.git.*phren store remove work/s);
    });
  });

  // ── readTeamBootstrap ────────────────────────────────────────────────────

  describe("readTeamBootstrap", () => {
    it.each([
      ["does not exist", null],
      ["is invalid YAML", "bad: yaml: ["],
      ["has no name", "description: no name\n"],
    ])("returns null when .phren-team.yaml %s", (_label, content) => {
      if (content !== null) fs.writeFileSync(path.join(phrenDir, ".phren-team.yaml"), content);
      expect(readTeamBootstrap(phrenDir)).toBeNull();
    });

    it("reads a valid bootstrap file", () => {
      fs.writeFileSync(path.join(phrenDir, ".phren-team.yaml"), "name: forge-team\ndescription: Forge platform team\ndefault_role: team\n");
      const bootstrap = readTeamBootstrap(phrenDir);
      expect(bootstrap).not.toBeNull();
      expect(bootstrap!.name).toBe("forge-team");
      expect(bootstrap!.description).toBe("Forge platform team");
      expect(bootstrap!.default_role).toBe("team");
    });
  });
});
