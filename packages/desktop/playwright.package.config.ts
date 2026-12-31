import { defineConfig } from "@playwright/test";

// The finished app, as people install it. Build it first (scripts/package.mjs), then:
//   PHREN_PACKAGED_APP=<program in the package> playwright test -c packages/desktop/playwright.package.config.ts
export default defineConfig({
  testDir: "./e2e",
  testMatch: "packaged-app.spec.ts",
  workers: 1,
  timeout: 90_000,
  reporter: [["list"]],
  outputDir: "../../coverage/desktop-package",
});
