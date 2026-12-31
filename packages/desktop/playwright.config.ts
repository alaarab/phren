import path from "node:path";
import { defineConfig } from "@playwright/test";

// The specs press the default keys, so the person's own Herdr and desktop key files must not count.
// Neither file exists. Workers load this config too.
process.env.HERDR_CONFIG = path.join(import.meta.dirname, "e2e", "no-herdr-config.toml");
process.env.PHREN_DESKTOP_CONFIG = path.join(import.meta.dirname, "e2e", "no-desktop-config.toml");

// The desktop daemon's own smoke test: a fake Hook and the real daemon, in
// process, driven through a headless browser.
export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/docs-capture.spec.ts", "**/packaged-app.spec.ts"], // both have a config of their own
  fullyParallel: false,
  workers: 1,
  timeout: 45_000,
  reporter: [["list"], ["html", { open: "never", outputFolder: "../../coverage/desktop-playwright/report" }]],
  outputDir: "../../coverage/desktop-playwright/test-results",
  use: {
    browserName: "chromium",
    headless: true,
    viewport: { width: 1440, height: 1000 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});
