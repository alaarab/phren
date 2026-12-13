import { readFile } from "node:fs/promises";
import path from "node:path";
import type { ForgeKind } from "../forge/issues.js";

/** Store-wide overrides for hosts whose names don't identify the forge. */
export async function configuredForge(store: string, domain: string): Promise<ForgeKind | undefined> {
  try {
    const config = JSON.parse(await readFile(path.join(store, ".config", "forges.json"), "utf8"));
    const kind = config?.forges?.[domain];
    if (kind === "github" || kind === "gitlab" || kind === "gitboy") return kind;
  } catch {
    // Missing or malformed settings leave automatic detection enabled.
  }
  return undefined;
}
