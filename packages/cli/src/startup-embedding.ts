import { debugLog } from "./shared.js";
import { decodeStringRow, queryRows, type SqlJsDatabase } from "./shared/index.js";
import { errorMessage } from "./utils.js";
import type { EmbeddingCache } from "./shared/embedding-cache.js";

export interface EmbeddingWarmupDeps {
  checkOllamaAvailable(): Promise<boolean>;
  embedText(text: string): Promise<number[] | null>;
  getEmbeddingModel(): string;
  getOllamaUrl(): string | null | undefined;
  sleep(ms: number): Promise<void>;
}

export type EmbeddingCacheLike = Pick<EmbeddingCache, "load" | "getDigest" | "get" | "set" | "delete" | "flush">;

/** Throttle delay between embedding requests in the background embed loop. */
const BACKGROUND_EMBED_THROTTLE_MS = 50;

async function loadWarmupDeps(): Promise<EmbeddingWarmupDeps> {
  const { checkOllamaAvailable, embedText, getEmbeddingModel, getOllamaUrl } = await import("./shared/ollama.js");
  return {
    checkOllamaAvailable,
    embedText,
    getEmbeddingModel,
    getOllamaUrl,
    sleep: (ms: number) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

export function startEmbeddingWarmup(
  db: SqlJsDatabase,
  cache: EmbeddingCacheLike,
  deps?: Partial<EmbeddingWarmupDeps>
): { loadPromise: Promise<void>; backgroundPromise: Promise<number> } {
  const loadPromise = cache.load().catch((err: unknown) => {
    debugLog(`Embedding cache startup load failed: ${errorMessage(err)}`);
  });
  const backgroundPromise = backgroundEmbedMissingDocs(db, cache, deps);
  return { loadPromise, backgroundPromise };
}

export async function backgroundEmbedMissingDocs(
  db: SqlJsDatabase,
  cache: EmbeddingCacheLike,
  deps?: Partial<EmbeddingWarmupDeps>
): Promise<number> {
  try {
    const resolved = { ...(await loadWarmupDeps()), ...deps };
    if (!resolved.getOllamaUrl()) return 0;
    if (!await resolved.checkOllamaAvailable()) return 0;
    const rows = queryRows(db, "SELECT path, content FROM docs", []);
    if (!rows) return 0;
    const model = resolved.getEmbeddingModel();
    const docs = rows.map(row => {
      const [docPath, content] = decodeStringRow(row, 2, "backgroundEmbedMissingDocs");
      return { docPath, content, digest: cache.getDigest(docPath, model) };
    });
    let count = 0;
    for (const { docPath, content, digest } of docs) {
      // The queue may have refreshed a later document since the SQL snapshot.
      if (cache.getDigest(docPath, model) !== digest) continue;
      const input = content.slice(0, 8000);
      if (cache.get(docPath, model, input)) continue;
      if (cache.get(docPath, model)) cache.delete(docPath);
      const vec = await resolved.embedText(input);
      // The index queue may have installed a newer vector during the request.
      if (vec && !cache.get(docPath, model)) {
        cache.set(docPath, model, vec, input);
        count++;
        if (count % 10 === 0) await cache.flush();
      }
      await resolved.sleep(BACKGROUND_EMBED_THROTTLE_MS);
    }
    await cache.flush(); // A failed refresh can leave only deletions.
    debugLog(`backgroundEmbedMissingDocs: embedded ${count} new docs`);
    return count;
  } catch (err: unknown) {
    debugLog(`backgroundEmbedMissingDocs error: ${errorMessage(err)}`);
    return 0;
  }
}
