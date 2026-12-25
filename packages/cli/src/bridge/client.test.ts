import { afterEach, expect, it, vi } from "vitest";
import { makeTempDir } from "../test-helpers.js";
import { hookRequest } from "./client.js";
import { health } from "./transport.js";

afterEach(() => vi.unstubAllEnvs());

it.skipIf(process.platform === "win32")("explains a missing local Hook without losing the socket error code", async () => {
  const tmp = makeTempDir("offline-");
  try {
    vi.stubEnv("PHREN_BRIDGE_HOME", tmp.path);
    for (const request of [health, () => hookRequest("/v1/resources")]) {
      await expect(request()).rejects.toMatchObject({ code: "ENOENT", message: expect.stringContaining("phren bridge install") });
    }
    await expect(hookRequest("/", undefined, { socketPath: tmp.path + "/other.sock" })).rejects.toThrow(/ENOENT/);
  } finally { tmp.cleanup(); }
});
