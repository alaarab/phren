// Code index client. Resolves which project's index a session uses and reads
// that index through the Hook, per "Code index and search (phase 1c)".

import { hookGet, hookPost } from "./api.js";
import { repositories } from "./shell/resources.js";
import { store } from "./shell/store.js";

const lookups = new Map(); // computer + "\0" + repository -> { at, settled, result: Promise<{ project, available }> }
const NONE = { project: null, available: false };
// A repository with no index yet may be registered or indexed any minute, so that answer is asked again.
const NONE_MS = 60_000;
const CACHE_LIMIT = 128;

function remember(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
}

async function lookUp(computer, repository, force) {
  const { repos } = await repositories.read(computer, { force });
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
    const lookup = { at: Date.now(), settled: null, result: lookUp(computer, repository, Boolean(hit)) };
    remember(lookups, key, lookup);
    try { return lookup.settled = await lookup.result; }
    catch (error) { if (lookups.get(key) === lookup) lookups.delete(key); throw error; }
  } catch {
    return NONE;
  }
}

const CACHE_MS = 30_000;

/** A read-through view of one project's code index. */
export function makeIndex(computer, project) {
  const cache = new Map(); // field + path -> { value, at }, oldest first

  async function cached(path, field, load) {
    const cutoff = Date.now() - CACHE_MS;
    for (const [key, item] of cache) {
      if (item.at > cutoff) break;
      cache.delete(key);
    }
    const key = field + path;
    const hit = cache.get(key);
    if (hit) return hit.value;
    const entry = { value: load(), at: Date.now() };
    remember(cache, key, entry);
    try { return await entry.value; }
    catch (error) { if (cache.get(key) === entry) cache.delete(key); throw error; }
  }

  return {
    fileReferences: (path) =>
      cached(path, "refs", () => hookGet(computer, "/v1/code/file-references", { project, path })),
    outline: (path) =>
      cached(path, "outline", () => hookGet(computer, "/v1/code/outline", { project, path })),
    definition: (name) => hookGet(computer, "/v1/code/definition", { project, name }),
    references: (name) => hookGet(computer, "/v1/code/references", { project, name, limit: 200 }),
    search: (q) => hookGet(computer, "/v1/code/search", { project, q, limit: 50 }),
    invalidate: (path) => { cache.delete("refs" + path); cache.delete("outline" + path); },
  };
}
