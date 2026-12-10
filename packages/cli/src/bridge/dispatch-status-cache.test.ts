import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchStatus, updateReceipt } from "./dispatch.js";

// The ledger is parsed once per receipt file and reused until that file changes.
describe("dispatch status reads", () => {
  let root: string;
  const id = randomUUID();
  const receipt = (label: string) => ({ id, computer: "Mini", project: "phren", harness: "claude", label, model: "opus",
    createdAt: "2026-12-10T12:00:00.000Z", updatedAt: "2026-12-10T12:00:00.000Z", state: "accepted" });
  const save = (value: object) => writeFileSync(path.join(root, "dispatches", `${id}.json`), JSON.stringify(value));

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "phren-status-cache-"));
    mkdirSync(path.join(root, "dispatches"));
    vi.stubEnv("PHREN_BRIDGE_HOME", root);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

  it("gives each caller its own copy, and sees a receipt rewritten in place, by an update, or removed", async () => {
    save(receipt("first"));
    const [read] = await dispatchStatus();
    read.label = "edited by a caller";
    expect((await dispatchStatus())[0].label).toBe("first");

    save(receipt("rewritten in place"));
    expect((await dispatchStatus())[0].label).toBe("rewritten in place");

    await updateReceipt(id, value => { value.label = "updated"; return true; });
    expect((await dispatchStatus())[0].label).toBe("updated");

    rmSync(path.join(root, "dispatches", `${id}.json`));
    expect(await dispatchStatus()).toEqual([]);
  });
});
