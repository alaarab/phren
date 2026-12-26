import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps the temporary desktop Playwright link out of source control", () => {
  const cwd = fileURLToPath(new URL("../../../", import.meta.url));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 5000 }).trim();
  expect(git("ls-files", "--", "packages/ui")).toBe("");
  expect(git("check-ignore", "packages/ui")).toBe("packages/ui");
});
