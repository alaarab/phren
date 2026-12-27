import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { bridgeRoot } from "./protocol.js";

/**
 * What a computer offers in the phone's studio: a list of choices, each one
 * fixed command with its options. Written by hand in `<bridge>/studio.json`
 * (0600), never synced, off while absent. The phone sees ids and names; the
 * command, the folders and what a value means to the program stay here.
 */
export const STUDIO_ROUTES = ["choices", "start", "jobs", "job", "cancel", "file", "delete"] as const;
export type StudioRoute = (typeof STUDIO_ROUTES)[number];
export type StudioValue = string | number | boolean;
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const name = z.string().trim().min(1).max(60);
const absolute = z.string().max(1024).refine(value => path.isAbsolute(value) && !/[\x00-\x1f\x7f]/.test(value), "An absolute path is needed.");
/** Set by the Hook for every job, so a configuration cannot. */
const RESERVED = new Set(["job", "prompt", "then", "seconds", "seed", "image"]);
const fields = z.record(z.string().regex(/^[a-z][A-Za-z0-9_]{0,39}$/).refine(key => !RESERVED.has(key), "This field is set by the Hook."),
  z.union([z.string().max(200), z.number().finite(), z.boolean()]));
const unique = (rows: { id: string }[]) => new Set(rows.map(row => row.id)).size === rows.length;

const option = z.object({
  id: slug, name, default: slug,
  values: z.array(z.object({ id: slug, name, request: fields.default({}) }).strict()).min(1).max(20).refine(unique, "Value ids repeat."),
}).strict().refine(row => row.values.some(value => value.id === row.default), "The default is not one of the values.");

const choice = z.object({
  id: slug, name, private: z.boolean().default(true), image: z.enum(["none", "optional", "required"]).default("none"),
  command: z.array(z.string().min(1).max(1024)).min(1).max(16).refine(parts => path.isAbsolute(parts[0]), "The command starts with an absolute path."),
  fixed: fields.default({}),
  seconds: z.object({ min: z.number().int().min(1), max: z.number().int().max(3_600), default: z.number().int(),
    /** The least each part of a longer description needs. */
    perPart: z.number().int().min(1).optional() }).strict()
    .refine(row => row.min <= row.default && row.default <= row.max, "The default length is outside its limits."),
  options: z.array(option).max(8).default([]).refine(unique, "Option ids repeat."),
}).strict().refine(row => {
  const keys = row.options.flatMap(item => [...new Set(item.values.flatMap(value => Object.keys(value.request)))]);
  return new Set(keys).size === keys.length;
}, "Two options set the same field.");

const configSchema = z.object({
  version: z.literal(1), jobs: absolute, output: absolute,
  choices: z.array(choice).min(1).max(12).refine(unique, "Choice ids repeat."),
}).strict();
export type StudioConfig = z.infer<typeof configSchema>;
export type StudioChoice = StudioConfig["choices"][number];

export const studioConfigFile = (root = bridgeRoot()) => path.join(root, "studio.json");

/** Someone else could swap it, or it is not what it claims to be. */
async function guarded(file: string, kind: "file" | "folder"): Promise<string | undefined> {
  const info = await lstat(file).catch(() => undefined);
  if (!info) return `The ${kind} ${file} does not exist.`;
  if (kind === "file" ? !info.isFile() : !info.isDirectory()) return `${file} is not a plain ${kind}.`;
  if (info.uid !== process.getuid?.() || info.mode & 0o022) return `${file} must belong to you and be writable by you alone.`;
  return undefined;
}

/** The configuration, or why there is none: `reason` is absent when nobody set one up. */
export async function readStudioConfig(root = bridgeRoot()): Promise<{ config?: StudioConfig; reason?: string }> {
  const file = studioConfigFile(root);
  try { await lstat(file); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { reason: `${file} could not be read.` };
  }
  // Stopping a job relies on SIGTERM and process groups.
  if (process.platform === "win32") return { reason: "The studio does not run on Windows." };
  const problem = await guarded(file, "file");
  if (problem) return { reason: problem };
  let raw: unknown;
  try { raw = JSON.parse(await readFile(file, "utf8")); } catch { return { reason: `${file} is not valid JSON.` }; }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { reason: `${file}: ${issue.path.join(".") || "content"}: ${issue.message}` };
  }
  const folder = await guarded(parsed.data.jobs, "folder") ?? await guarded(parsed.data.output, "folder");
  return folder ? { reason: folder } : { config: parsed.data };
}
