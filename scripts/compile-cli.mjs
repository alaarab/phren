import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

export function compileCli(root, outDir) {
  const require = createRequire(path.join(root, "package.json"));
  const compiler = path.join(path.dirname(require.resolve("typescript/package.json")), "bin", "tsc");
  execFileSync(process.execPath, [compiler, "-p", path.join(root, "packages/cli/tsconfig.json"), "--outDir", outDir], {
    cwd: root, stdio: "inherit",
  });
}
