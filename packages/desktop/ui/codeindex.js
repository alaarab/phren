// Code index client. Resolves which project's index a session uses and reads
// that index through the Hook, per "Code index and search (phase 1c)".

import { hookGet, hookPost } from "./api.js";
import { store } from "./shell/store.js";

const lookups = new Map(); // computer + "\0" + repository -> { at, settled, result: Promise<{ project, available }> }
const NONE = { project: null, available: false };
// A repository with no index yet may be registered or indexed any minute, so that answer is asked again.
const NONE_MS = 60_000;

async function lookUp(computer, repository) {
  const { repos } = await hookGet(computer, "/v1/projects/repos");
  const entry = (repos || []).find((r) => r.directory === repository && r.registered);
  if (!entry) return NONE;
  const codeStatus = await hookGet(computer, "/v1/code/status", { project: entry.name });
  return { project: entry.name, available: codeStatus.available === true };
}

/**
 * Resolve the registered project behind a session's repository, once per
 * computer+repository (sessions asking together share the lookup). Pass
 * `repository` when git status was already read. Never throws: any failure is "no index".
 */
export async function resolveProject(computer, target, repository) {
  try {
    // The code index is only reachable when the Hook declares the code module;
    // without it no provider registers and the editor keeps its language kit.
    if ((await store.capabilities(computer)).code !== true) return NONE;
    repository ||= (await hookPost(computer, "/v1/git/status", { target })).repository;
    if (!repository) return NONE;
    const key = `${computer}\0${repository}`;
    const hit = lookups.get(key);
    if (hit && (!hit.settled || hit.settled.available || Date.now() - hit.at < NONE_MS)) return await hit.result;
    const lookup = { at: Date.now(), settled: null, result: lookUp(computer, repository) };
    lookups.set(key, lookup);
    try { return lookup.settled = await lookup.result; }
    catch (error) { lookups.delete(key); throw error; }
  } catch {
    return NONE;
  }
}

const CACHE_MS = 30_000;

/** A read-through view of one project's code index. */
export function makeIndex(computer, project) {
  const cache = new Map(); // path -> { refs?, outline? }, each { value, at }

  async function cached(path, field, load) {
    let entry = cache.get(path);
    if (!entry) { entry = {}; cache.set(path, entry); }
    const hit = entry[field];
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await load();
    entry[field] = { value, at: Date.now() };
    return value;
  }

  return {
    fileReferences: (path) =>
      cached(path, "refs", () => hookGet(computer, "/v1/code/file-references", { project, path })),
    outline: (path) =>
      cached(path, "outline", () => hookGet(computer, "/v1/code/outline", { project, path })),
    definition: (name) => hookGet(computer, "/v1/code/definition", { project, name }),
    references: (name) => hookGet(computer, "/v1/code/references", { project, name, limit: 200 }),
    search: (q) => hookGet(computer, "/v1/code/search", { project, q, limit: 50 }),
    invalidate: (path) => { cache.delete(path); },
  };
}
