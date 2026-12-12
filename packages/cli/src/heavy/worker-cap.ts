import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CORE_SCHEMA, load } from "js-yaml";
import { defaultPhrenPath } from "../phren-paths.js";
import { defaultPolicy, policySchema, workerCap } from "../fanout/picker.js";
import { readBudgetSettings, type Budget } from "./budget.js";

const fileSchema = policySchema.extend({ tiers: policySchema.shape.tiers.default(defaultPolicy.tiers) });

export function readFanoutPolicy(store = defaultPhrenPath()) {
  try {
    const file = join(store, ".config", "fanout.yaml");
    const config = load(readFileSync(file, "utf8"), { schema: CORE_SCHEMA });
    return fileSchema.parse(config);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return defaultPolicy;
    throw error;
  }
}

export function readWorkerBudget(totalBytes: number, env: NodeJS.ProcessEnv = process.env): Budget {
  const { budget, explicitWorkers } = readBudgetSettings(totalBytes, env);
  try {
    budget.workers = workerCap(readFanoutPolicy(env.PHREN_PATH), budget.workers, explicitWorkers);
  } catch {
    // An invalid policy must not advertise or reserve worker capacity.
    budget.workers = 0;
  }
  return budget;
}
