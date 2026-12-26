/**
 * Governance enum values, kept in a dependency-free module so the profile store
 * (and through it the phone Hook's module gating) does not pull the whole
 * governance policy, hooks installer and file-lock machinery.
 */

export const VALID_PROACTIVITY_LEVELS = ["high", "medium", "low"] as const;
export const VALID_FINDING_SENSITIVITY = ["minimal", "conservative", "balanced", "aggressive"] as const;
export type FindingSensitivityLevel = typeof VALID_FINDING_SENSITIVITY[number];
export const VALID_RISKY_SECTIONS = ["Review", "Stale", "Conflicts"] as const;

export const RETENTION_DAYS_RANGE = { min: 30, max: 3650, step: 1 } as const;
export const RETENTION_DAYS_ERROR = `Set retentionDays to a whole number from ${RETENTION_DAYS_RANGE.min} to ${RETENTION_DAYS_RANGE.max}.`;

export function isValidRetentionDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value)
    && value >= RETENTION_DAYS_RANGE.min && value <= RETENTION_DAYS_RANGE.max;
}
