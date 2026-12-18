import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commandLookup } from "./browser-credentials.js";

let dir: string, script: string;
beforeAll(() => {
  mkdirSync(".scratch", { recursive: true });
  dir = mkdtempSync(path.resolve(".scratch/browser-credentials-"));
  script = path.join(dir, "manager.cjs");
  // A stand-in password manager: answers by host, and prints a secret on stderr when it fails.
  writeFileSync(script, `const [host, account] = process.argv.slice(2);
if (host === "shop.example") console.log(JSON.stringify({ username: account || "sam", password: "pw-" + host }));
else if (host === "broken.example") { console.error("token=SUPERSECRET"); process.exit(3); }
else if (host === "garbled.example") console.log("not json");
else console.log(JSON.stringify({ error: "no entry for " + host }));
`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("commandLookup", () => {
  const lookup = () => commandLookup({ command: [process.execPath, script, "{host}", "{account}"], timeoutSeconds: 10 });

  it("passes the page's host and the account to the command and returns its login", async () => {
    expect(await lookup()({ host: "shop.example", url: "https://shop.example/login" })).toEqual({ username: "sam", password: "pw-shop.example" });
    expect(await lookup()({ host: "shop.example", url: "https://shop.example/login", account: "work" })).toEqual({ username: "work", password: "pw-shop.example" });
  });

  it.each([
    ["other.example", "The password manager has no login for other.example: no entry for other.example"],
    ["broken.example", "The password manager command exited with code 3."],
    ["garbled.example", "The password manager command did not print {\"username\", \"password\"} as JSON."],
  ])("explains a failed lookup for %s without echoing its stderr", async (host, message) => {
    const error = await lookup()({ host, url: `https://${host}/` }).catch(caught => caught as Error);
    expect((error as Error).message).toBe(message);
    expect((error as Error).message).not.toContain("SUPERSECRET");
  });
});
