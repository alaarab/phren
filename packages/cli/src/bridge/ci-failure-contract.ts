import { z } from "zod";
import { sessionId } from "./protocol.js";

export const CI_FAILURE_PATH = "/v1/ci/failures";
export const CI_FAILURE_SCOPE = "gitboy-ci";
export const CI_FAILURE_BODY_CAP = 64 * 1024;

const line = (max: number) => z.string().min(1).max(max).refine(value => !/[\x00-\x1f\x7f]/.test(value));
const repository = /^[a-z\d]+(?:[.-][a-z\d]+)*(?:\/(?!\.{1,2}(?:\/|$))[\w.-]+){2,}$/i;

export const ciFailureSchema = z.object({
  repo: z.string().max(300).regex(repository),
  branch: line(250).optional(),
  commit: z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/).optional(),
  snapshotId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/).optional(),
  step: line(200),
  failedTests: z.array(line(200)).max(40),
  logTail: z.string().max(12000),
  sessionId: sessionId.optional(),
}).strict().refine(value => (value.commit === undefined) !== (value.snapshotId === undefined), "Supply exactly one of commit or snapshotId.")
  .refine(value => value.branch !== undefined || value.sessionId !== undefined, "Supply a branch or an originating session id.")
  .refine(value => Buffer.byteLength(JSON.stringify(value)) <= 24 * 1024, "The report must fit in 24 KiB of encoded JSON.");

export type CiFailure = z.infer<typeof ciFailureSchema>;
