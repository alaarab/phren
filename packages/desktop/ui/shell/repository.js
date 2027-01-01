// A repository needs a host as well as an owner and name.
import { placeOf } from "./place.js";

/** @returns {{host: string, path: string} | null} null when the text names no repository */
export function repositoryOf(value) {
  const text = String(value ?? "").trim().toLowerCase();
  const web = /^https?:\/\/(?:[^/@]*@)?([^/]+)\/([^?#]+)/.exec(text) ?? /^([^/\s:]+\.[^/\s]+)\/([^/\s]+\/[^\s?#]+)$/.exec(text);
  if (!web) return null;
  const path = web[2].split(/\/(?:-\/)?(?:pulls?|merge_requests)\//)[0].replace(/\/+$/, "").replace(/\.git$/, "");
  return /^[^/\s]+\/[^\s]+$/.test(path) ? { host: web[1].replace(/^www\./, ""), path } : null;
}

export const sameRepository = (a, b) => Boolean(a && b && a.path === b.path && a.host && a.host === b.host);

/** Freeze the checkout that supplied an answer. It is known by its remote even when its host could not be read. */
export function releaseSource(at, git) {
  if (!git) return null;
  const repo = repositoryOf(git.remote || git.host?.webUrl || git.pulls?.[0]?.url || git.current?.url);
  if (!repo) return null;
  const source = { ...placeOf(at), ...repo };
  return Object.freeze({ ...source, key: JSON.stringify(source) });
}

/** A missing link can inherit a known checkout. A conflicting link cannot. */
export const belongsTo = (source, pull) => Boolean(source && (!pull.url || sameRepository(source, repositoryOf(pull.url))));
