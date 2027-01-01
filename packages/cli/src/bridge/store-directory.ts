import { BridgeError } from "./protocol.js";
import * as path from "node:path";
import { resolveAllStores, registeredStoreIdentity, getStoreProjectDirs } from "../store-registry.js";
import { storeRemote, storeRepositoryIdentity } from "./memory-store.js";


function directoryStores(base: string) {
  return resolveAllStores(base, { migrateAttachments: false }).map(store => ({ ...store,
    storeId: store.available === false ? undefined : registeredStoreIdentity(store.path),
  }));
}

function storeProjects(store: ReturnType<typeof directoryStores>[number]): string[] {
  if (store.available === false) return [];
  try {
    return getStoreProjectDirs(store).map(dir => path.basename(dir))
      .filter(project => /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(project)).sort();
  } catch { return []; }
}

/** The directory publishes the store's own id, which can differ from its attachment id. */
export function registeredProjectStore(base: string, id: unknown, project: string) {
  if (typeof id !== "string" || !/^[a-f0-9]{8}$/.test(id)) throw new BridgeError(400, "Choose a valid store id.");
  const stores = directoryStores(base);
  const matches = stores.filter(store => store.storeId === id);
  if (matches.length !== 1) throw new BridgeError(404, "That store is unknown, unavailable or ambiguous on this computer.");
  const [store] = matches;
  if (!storeProjects(store).includes(project)) throw new BridgeError(404, `Project ${project} is not in store ${store.name}.`);
  const ambiguous = stores.some(other => other !== store && storeProjects(other).includes(project));
  return { store, ambiguous };
}

/** The portable store identities used by remote clients to request a pull. */
export async function storeDirectory(base: string) {
  const stores = directoryStores(base);
  return { ok: true, version: 1, stores: await Promise.all(stores.map(async store => {
    const available = store.available !== false;
    const ambiguous = !!store.storeId && stores.filter(entry => entry.storeId === store.storeId).length > 1;
    const repositoryIdentity = available && !ambiguous ? await storeRepositoryIdentity(store.path) : undefined;
    const remote = available ? await storeRemote(store.path) : undefined;
    return {
      id: store.storeId ?? null, name: store.name, role: store.role, primary: store.role === "primary", available,
      // Older phones decode these fields before resolving the store for finding freshness.
      identityReady: !!store.storeId && !ambiguous, ambiguous, metadataWritable: false,
      ...(repositoryIdentity ? { repositoryIdentity } : {}),
      ...(remote ? { remote } : {}),
      projects: storeProjects(store),
    };
  })) };
}
