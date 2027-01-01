import { describe, expect, it } from "vitest";
// @ts-expect-error browser module
import { commandSteps, familyOf, outputFamily, tokens } from "../ui/chat/code-color.js";

type Token = { kind: string; text: string };
const joined = (pieces: Token[]) => pieces.map((t) => t.text).join("");
const steps = (command: string) => commandSteps(command).map((step: Token[]) => joined(step).trim());
const kinds = (text: string, family: string) => Object.fromEntries(tokens(text, family).filter((t: Token) => t.kind).map((t: Token) => [t.text, t.kind]));

describe("colored code in the chat", () => {
  it("puts each step of a command on its own line, and nothing inside quotes, loops or brackets", () => {
    expect(steps("mkdir -p ~/a; cd ~/a && git status || echo 'no; not here'\nls | head -3"))
      .toEqual(["mkdir -p ~/a;", "cd ~/a &&", "git status ||", "echo 'no; not here'", "ls | head -3"]);
    expect(steps("for f in a b; do cat $f; done; echo $(pwd; ls)")).toEqual(["for f in a b; do cat $f; done;", "echo $(pwd; ls)"]);
    expect(steps("cat > x <<'E'\none; two && three\nE\necho end")).toEqual(["cat > x <<'E'", "one; two && three", "E", "echo end"]);
  });
  it("never loses a character", () => {
    for (const text of ["a \\; b $ { \\", "echo \"open", "x='1' y=$((2+3)) >&2 2>/dev/null &", "git log --format='%h' -- a/b.ts # why\n"])
      expect(joined(tokens(text, "shell"))).toBe(text);
    for (const [text, family] of [["const a = `x ${y}` // z\n'open", "c"], ["def f(x): return \"\"\"a", "python"], ["{\"a\": 1}", "data"], ["+a\n-b\n", "diff"]])
      expect(joined(tokens(text, family))).toBe(text);
  });
  it("names commands, flags, paths and strings", () => {
    expect(kinds("FOO=1 git log --oneline ~/Projects/x 'a b' | head", "shell")).toMatchObject({
      "FOO=1": "type", git: "function", "--oneline": "attribute", "~/Projects/x": "number", "'a b'": "string", "|": "punctuation", head: "function" });
    expect(kinds("export const n = max(1); // why", "c")).toEqual({ export: "keyword", const: "keyword", max: "function", 1: "number", "// why": "comment" });
  });
  it("reads an output's language from its look or the one kind of file the command names", () => {
    expect(outputFamily("diff --git a/x b/x\n", "git diff")).toBe("diff");
    expect(outputFamily('{"a":1}', "curl x")).toBe("data");
    expect(outputFamily("export const a = 1;", "sed -n 1,20p ui/shell/launch.js | head")).toBe("c");
    expect(outputFamily("x", "cat a.py b.ts")).toBe(""); // two kinds: no guess
    expect(outputFamily("total 4", "ls a.ts")).toBe("");
    expect([familyOf("TypeScript"), familyOf("text"), familyOf(null)]).toEqual(["c", "", ""]);
  });

  it("colors what a heredoc holds as what reads it, and loses no character", () => {
    const remote = "ssh box 'bash -s' <<'E' | head -3\ncd ~/app; git log\nE\necho done";
    const kinds = (text: string) => tokens(text, "shell") as Array<{ kind: string; text: string }>;
    expect(kinds(remote).filter((t) => t.kind === "function").map((t) => t.text)).toEqual(["ssh", "head", "cd", "git", "echo"]);
    expect(commandSteps(remote).map((step: Array<{ text: string }>) => step.map((t) => t.text).join("").trim())).toEqual(["ssh box 'bash -s' <<'E' | head -3", "cd ~/app;", "git log", "E", "echo done"]);
    const python = "python3 - <<'P'\nimport os; print(1)\nP";
    expect(kinds(python).some((t) => t.kind === "keyword" && t.text === "import")).toBe(true);
    expect(commandSteps(python)).toHaveLength(3);
    for (const text of [remote, python, "cat > a.json <<E\n{}", "cat <<E", "cat <<E\nE", "a <<E\n\nx\nE"]) expect(kinds(text).map((t) => t.text).join("")).toBe(text);
  });

  it("stays quick and whole with heredocs inside heredocs without end", () => {
    for (const text of ["<<A ".repeat(16_000), "bash <<A\n".repeat(7_000), "bash <<E\nls; x\nE\n".repeat(3_000)]) {
      const from = performance.now();
      expect(tokens(text, "shell").map((t: { text: string }) => t.text).join("")).toBe(text);
      expect(performance.now() - from).toBeLessThan(2_000);
    }
  });
});
