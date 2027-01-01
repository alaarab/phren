// Which projects there are, and where. A project belongs to its store: every computer holds a synced copy
// of the store, which does not make the project that computer's. A store is the same on two computers when
// its id or its remote address is. Folders and agents only say where a project is checked out or worked on.
// Pure but for `storeDirectories`; tested in src/ui-store-projects.test.ts.
import { hookGet } from "../api.js";
import { REPOS_FRESH_MS, resource } from "./resources.js";

/** Each computer's stores with their projects. A Hook without the route answers null. */
export const storeDirectories = resource((computer) => hookGet(computer, "/v1/store/directory").catch((error) => {
  if (error?.status === 404) return null;
  throw error;
}), REPOS_FRESH_MS);

const lower = (text) => String(text ?? "").toLowerCase();
/** One spelling for a folder and its project: "My Shop", "my-shop" and "myshop". */
const plain = (text) => lower(text).replace(/[\s_-]+/g, "");
const HIDDEN = new Set(["global"]);

/** What a store is known by, strongest first. Never the computer. */
function tokensOf(store) {
  const remote = store.remote?.repository ? `${store.remote.host}/${store.remote.repository}`
    : store.repositoryIdentity?.repository ? `github.com/${store.repositoryIdentity.repository}` : "";
  const known = [store.id && `id:${store.id}`, remote && `repo:${lower(remote)}`].filter(Boolean);
  return known.length ? known : store.name ? [`name:${lower(store.name)}`] : [];
}

/** "gitboy · my-phren" from the remote, else the store's own name. */
function labelOf(store) {
  const repository = store.remote?.repository ?? store.repositoryIdentity?.repository;
  if (!repository) return store.name ?? "";
  const host = store.remote?.host ?? "github.com";
  return `${host.replace(/^www\./, "").replace(/\.[a-z]+(:\d+)?$/i, "")} \u00b7 ${repository.split("/").pop()}`;
}

/**
 * A computer's copy of every project of its stores, the main store's first. `names` are the main store's
 * projects as its files show them, when they were read. A checkout is added to the project it belongs to;
 * a folder that belongs to none is no project.
 * @returns {Array<{name:string, ref:string, computer:string, store:object, main:boolean, shadowed:boolean, storeId?:string, directory?:string, folders:string[], lastSeen?:string}>}
 */
export function projectCopies(computer, { directory = null, names = null, repos = [] } = {}) {
  let stores = (directory?.stores ?? []).filter((store) => store.available !== false)
    .map((store) => ({ ...store, main: store.primary === true || store.role === "primary" }));
  // An older Hook names no stores: what its main store holds still counts.
  if (!stores.length) stores = [{ main: true, unnamed: true, projects: repos.filter((repo) => repo.registered).map((repo) => repo.project ?? repo.name) }];
  stores.sort((a, b) => Number(b.main) - Number(a.main));
  const copies = [];
  for (const store of stores) {
    const facts = { id: store.id ?? null, name: store.name ?? "", tokens: store.unnamed ? [] : tokensOf(store), label: labelOf(store) };
    const listed = store.main && names?.length ? (store.unnamed ? [...names, ...store.projects] : names) : store.projects ?? [];
    const seen = new Set();
    for (const name of listed) {
      if (!name || HIDDEN.has(name) || seen.has(lower(name))) continue;
      seen.add(lower(name));
      const twin = copies.find((copy) => lower(copy.name) === lower(name));
      if (twin) twin.storeId = twin.store.id ?? undefined;
      copies.push({ name, ref: twin ? `${facts.id ?? facts.name}/${name}` : name, computer, store: facts, main: store.main, shadowed: !!twin, storeId: twin ? facts.id ?? undefined : undefined, folders: [] });
    }
  }
  // A worktree says where a project is checked out only when nothing better does.
  for (const repo of [...repos].sort((a, b) => Number(!!a.worktree) - Number(!!b.worktree))) {
    const name = repo.project ?? repo.name;
    const copy = copies.find((one) => lower(one.name) === lower(name)) ?? copies.find((one) => plain(one.name) === plain(name));
    if (!copy || !repo.directory) continue;
    copy.folders.push(repo.directory);
    copy.directory ??= repo.directory;
    if (repo.lastSeen && !(copy.lastSeen > repo.lastSeen)) copy.lastSeen = repo.lastSeen;
  }
  return copies;
}

/** Recognise the stores across computers: gives every copy its `key` (store and name) and its store's label. */
export function joinStores(copies) {
  let groups = [];
  const facts = new Set(copies.map((copy) => copy.store));
  for (const store of facts) {
    if (!store.tokens.length) continue;
    const same = groups.filter((group) => store.tokens.some((token) => group.tokens.has(token)));
    const group = { tokens: new Set([...same.flatMap((one) => [...one.tokens]), ...store.tokens]), stores: [...same.flatMap((one) => one.stores), store] };
    groups = [...groups.filter((one) => !same.includes(one)), group];
  }
  const labels = new Map();
  for (const group of groups) {
    const key = [...group.tokens].sort()[0];
    const label = group.stores.find((store) => store.label.includes("\u00b7"))?.label ?? group.stores[0].label;
    for (const store of group.stores) Object.assign(store, { key, title: label });
    labels.set(key, label);
  }
  // A store without a name is taken for the one most computers have as their main store.
  const mains = new Map();
  for (const copy of copies) if (copy.main && copy.store.key) mains.set(copy.store.key, (mains.get(copy.store.key) ?? 0) + 1);
  const usual = [...mains].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
  for (const store of facts) if (!store.tokens.length) Object.assign(store, { key: usual, title: labels.get(usual) ?? "" });
  for (const copy of copies) copy.key = `${copy.store.key}/${lower(copy.name)}`;
  return { copies, stores: new Set([...facts].map((store) => store.key)).size };
}

/** The project an agent works on: the one whose folder it is in, else the one of its folder's name, in the store its computer puts first. */
export function projectKeyOf(copies, computer, { cwd = "", project = "", inside }) {
  const here = copies.filter((copy) => copy.computer === computer);
  const byName = (list) => list.find((copy) => lower(copy.name) === lower(project) && !copy.shadowed) ?? list.find((copy) => lower(copy.name) === lower(project));
  return (here.find((copy) => copy.folders.some((folder) => inside(cwd, folder))) ?? byName(here) ?? byName(copies.filter((copy) => copy.main)) ?? byName(copies))?.key ?? null;
}

/** A copy as a place (shell/place.js): the main store's goes without a store, so an older Hook is asked as before. */
export const placeOfCopy = (copy) => ({ computer: copy.computer, store: copy.main ? "" : copy.store.id ?? copy.store.name ?? "", project: copy.name });

/** The names of every project, once each, for a field that completes them. */
export function projectNames(copies) {
  const names = new Map();
  for (const copy of copies) if (!names.has(lower(copy.name))) names.set(lower(copy.name), copy.name);
  return [...names.values()].sort((a, b) => a.localeCompare(b));
}

/** One computer per main store, in the given order, with the store's label: what a page that reads stores offers. */
export function mainStores(computers, directoryOf) {
  const out = [];
  const marks = computers.map((computer) => {
    const store = (directoryOf(computer)?.stores ?? []).find((one) => one.primary === true || one.role === "primary");
    return { name: "-", main: true, computer, store: { tokens: store ? tokensOf(store) : [], label: store ? labelOf(store) : "" } };
  });
  joinStores(marks);
  for (const { computer, store } of marks) if (!out.some((one) => one.key === store.key)) out.push({ key: store.key, computer, label: store.title || computer, computers: marks.filter((mark) => mark.store.key === store.key).map((mark) => mark.computer) });
  return out;
}
