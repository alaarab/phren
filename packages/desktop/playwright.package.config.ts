import { defineConfig } from "@playwright/test";

// The finished app, as people install it. Build it first: node packages/desktop/scripts/package.mjs
export default defineConfig({
  testDir: "./e2e",
  testMatch: "packaged-app.spec.ts",
  workers: 1,
  timeout: 90_000,
  reporter: [["list"]],
  outputDir: "../../coverage/desktop-package",
});
