import * as fs from "fs";
import * as path from "path";
import { listInvalidProjectDirs, normalizeProjectNameForCreate } from "./phren-paths.js";
import { isValidProjectName, errorMessage } from "./utils.js";
import {
  listProfiles,
  renameProjectInProfile,
} from "./profile-store.js";
import { PhrenError } from "./phren-core.js";
import { logger } from "./logger.js";

export type MigrationOutcome =
  | { from: string; to: string; action: "renamed" }
  | { from: string; to: string; action: "skipped-collision"; reason: string }
  | { from: string; to: string; action: "skipped-invalid-slug"; reason: string }
  | { from: string; to: string; action: "error"; reason: string };

export interface MigrationResult {
  outcomes: MigrationOutcome[];
}

// Rename on-disk project directories whose names fail `isValidProjectName`
// (typically uppercase) to their lowercase form, and update any profile YAML
// references. Skips entries where the target name would collide with an
// existing directory or where lowercasing alone doesn't yield a valid name.
export function migrateInvalidProjectNames(phrenPath: string): MigrationResult {
  const invalid = listInvalidProjectDirs(phrenPath);
  const outcomes: MigrationOutcome[] = [];

  for (const from of invalid) {
    const to = normalizeProjectNameForCreate(from);

    if (!isValidProjectName(to)) {
      outcomes.push({
        from,
        to,
        action: "skipped-invalid-slug",
        reason: `lowercasing does not yield a valid name (got "${to}"); rename manually`,
      });
      continue;
    }

    if (to === from) {
      outcomes.push({
        from,
        to,
        action: "skipped-invalid-slug",
        reason: "already lowercase but still fails validation; rename manually",
      });
      continue;
    }

    const oldDir = path.join(phrenPath, from);
    const newDir = path.join(phrenPath, to);

    // Case-insensitive filesystems (macOS APFS/HFS+, default Windows) resolve
    // both paths to the same inode. Treat that as "rename casing in place"
    // rather than a collision.
    let sameInode = false;
    try {
      if (fs.existsSync(newDir)) {
        const oldStat = fs.statSync(oldDir);
        const newStat = fs.statSync(newDir);
        sameInode = oldStat.ino === newStat.ino && oldStat.dev === newStat.dev;
      }
    } catch (err: unknown) {
      logger.debug("project-migrate", `stat compare ${from}->${to}: ${errorMessage(err)}`);
    }

    if (fs.existsSync(newDir) && !sameInode) {
      outcomes.push({
        from,
        to,
        action: "skipped-collision",
        reason: `target "${to}" already exists as a separate directory; merge manually`,
      });
      continue;
    }

    // Profiles first: once the folder has a valid name, no later run would look at it again.
    const profiles = renameInProfiles(phrenPath, from, to);
    if (profiles.error) {
      outcomes.push({ from, to, action: "error", reason: `profile update failed: ${profiles.error}` });
      continue;
    }

    try {
      if (sameInode) {
        // Force a case change even when both names resolve to the same directory.
        const tmp = path.join(phrenPath, `${from}.phren-case-tmp-${process.pid}`);
        fs.renameSync(oldDir, tmp);
        try {
          fs.renameSync(tmp, newDir);
        } catch (error) {
          try { fs.renameSync(tmp, oldDir); }
          catch (rollback) {
            throw new Error(`${errorMessage(error)}. Project left at ${tmp}. Restore failed: ${errorMessage(rollback)}`);
          }
          throw error;
        }
      } else {
        fs.renameSync(oldDir, newDir);
      }
    } catch (err: unknown) {
      for (const name of profiles.changed) renameProjectInProfile(phrenPath, name, to, from);
      outcomes.push({
        from,
        to,
        action: "error",
        reason: `rename failed: ${errorMessage(err)}`,
      });
      continue;
    }

    outcomes.push({ from, to, action: "renamed" });
  }

  return { outcomes };
}

/** Rename a project in every profile that lists it, or in none: a failure puts the profiles already changed back. */
function renameInProfiles(phrenPath: string, from: string, to: string): { changed: string[]; error?: string } {
  const profiles = listProfiles(phrenPath);
  if (!profiles.ok) return { changed: [], ...(profiles.code === PhrenError.FILE_NOT_FOUND ? {} : { error: profiles.error }) };
  const changed: string[] = [];
  for (const { name, projects } of profiles.data) {
    if (!projects.includes(from)) continue;
    const renamed = renameProjectInProfile(phrenPath, name, from, to);
    if (!renamed.ok) {
      for (const done of changed) renameProjectInProfile(phrenPath, done, to, from);
      return { changed: [], error: `${name}: ${renamed.error}` };
    }
    changed.push(name);
  }
  return { changed };
}

export function formatMigrationSummary(result: MigrationResult): string {
  if (result.outcomes.length === 0) return "no invalid project directories found";
  const parts: string[] = [];
  const renamed = result.outcomes.filter((o) => o.action === "renamed");
  const collisions = result.outcomes.filter((o) => o.action === "skipped-collision");
  const invalidSlugs = result.outcomes.filter((o) => o.action === "skipped-invalid-slug");
  const errors = result.outcomes.filter((o) => o.action === "error");
  if (renamed.length > 0) {
    parts.push(`renamed ${renamed.length}: ${renamed.map((o) => `${o.from}->${o.to}`).join(", ")}`);
  }
  if (collisions.length > 0) {
    parts.push(`${collisions.length} collision(s): ${collisions.map((o) => o.from).join(", ")}`);
  }
  if (invalidSlugs.length > 0) {
    parts.push(`${invalidSlugs.length} unfixable: ${invalidSlugs.map((o) => o.from).join(", ")}`);
  }
  if (errors.length > 0) {
    parts.push(`${errors.length} error(s): ${errors.map((o) => `${o.from} (${o.reason})`).join(", ")}`);
  }
  return parts.join("; ");
}
