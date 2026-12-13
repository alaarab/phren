import { watchFile, unwatchFile } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { bridgeRoot } from "../bridge/protocol.js";

// install atomically replaces installed.json even on same-version builds.
// Reload the registration modules and their local schema imports together.
// Keep SDK, zod and the running store/index singletons shared.
export function watchToolUpdates(entry: string, reload: () => Promise<void>) {
  const marker = path.join(bridgeRoot(), "installed.json");
  const roots = ["tools/", "bridge/"].map(dir => new URL(dir, entry).href);
  let generation = 0;
  let pending = Promise.resolve();
  const refresh = async () => {
    const suffix = "?phrenTools=" + ++generation;
    const hook = registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if ((context.parentURL === entry || context.parentURL?.endsWith(suffix)) &&
            roots.some(root => result.url.startsWith(root)) && result.url.endsWith(".js")) {
          return { ...result, url: result.url + suffix };
        }
        return result;
      },
    });
    try { await reload(); } finally { hook.deregister(); }
  };
  watchFile(marker, { persistent: false, interval: 500 }, stat => {
    if (stat.isFile()) pending = pending.then(refresh).catch(error => console.error("MCP tool refresh failed", error));
  });
  return () => unwatchFile(marker);
}
