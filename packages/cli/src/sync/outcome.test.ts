import { describe, expect, it } from "vitest";
import { firstLine } from "./outcome.js";

const COMMAND = "Command failed: git fetch --quiet -- origin refs/heads/main:refs/remotes/origin/main";

describe("firstLine", () => {
  it("gives Git's own reason instead of the command that failed", () => {
    expect(firstLine(`Fetch failed: ${COMMAND}\nwarning: redirecting\nfatal: unable to access 'https://user:hunter2@example.com/s.git/': Could not resolve host\n`))
      .toBe("Fetch failed: fatal: unable to access 'https://example.com/s.git/': Could not resolve host");
    expect(firstLine(`Command failed: git push --quiet\nTo example.com:s.git\n ! [rejected] main -> main\nerror: failed to push some refs`))
      .toBe("error: failed to push some refs");
  });

  it("prefers what SSH said over Git's generic closing line", () => {
    expect(firstLine(`Fetch failed: ${COMMAND}\nssh: connect to host example.com port 22: Operation timed out\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights`))
      .toBe("Fetch failed: ssh: connect to host example.com port 22: Operation timed out");
    expect(firstLine(`${COMMAND}\nfatal: Could not read from remote repository.`)).toBe("fatal: Could not read from remote repository.");
  });

  it("keeps the first line when no command failure hides a reason", () => {
    expect(firstLine(COMMAND)).toBe(COMMAND);
    expect(firstLine("\nmerge conflict in demo/summary.md\nerror: a later line")).toBe("merge conflict in demo/summary.md");
    expect(firstLine(undefined)).toBe("");
  });
});
