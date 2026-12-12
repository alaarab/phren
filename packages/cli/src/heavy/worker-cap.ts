import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_SCHEMA, load } from "js-yaml";
import { defaultPhrenPath } from "../phren-paths.js";
import { defaultPolicy, policySchema } from "../fanout/picker.js";

export function workerCap(workers: number, store = defaultPhrenPath()) {
  try {
    const file = join(store, ".config", "fanout.yaml");
    const policy = policySchema.parse(load(readFileSync(file, "utf8"), { schema: CORE_SCHEMA }));
    return Math.min(workers, policy.computerCap);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? Math.min(workers, defaultPolicy.computerCap) : 0;
  }
}
