import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/**
 * The credential bridge (docs/browser-agent.md): logins come from the owner's
 * password manager when a page needs one, and only for that page's own host.
 * A provider is a command the owner configures in
 * `<bridge>/browser/credentials.json`, usually a short script around their
 * manager's CLI. Its answer goes into the page's fields and nowhere else:
 * never into a tool result, a log or memory.
 */

export const credentialSchema = z.object({
  username: z.string().max(1000).optional(),
  password: z.string().min(1).max(4096),
  /** A current one-time code, when the entry has one. */
  totp: z.string().regex(/^[0-9]{4,10}$/).optional(),
}).strict();
export type Credential = z.infer<typeof credentialSchema>;

export interface CredentialRequest {
  /** The page's own host: the only site a lookup is ever for. */
  host: string;
  /** Origin and path, without query or fragment. */
  url: string;
  /** Which login, when the manager holds several for the host. */
  account?: string;
}
export type CredentialLookup = (request: CredentialRequest) => Promise<Credential>;

export const credentialConfigSchema = z.object({
  /** argv; `{host}`, `{url}` and `{account}` are replaced inside arguments. Run without a shell. */
  command: z.array(z.string().min(1).max(4096)).min(1).max(32),
  timeoutSeconds: z.number().int().min(1).max(300).default(60),
}).strict();
export type CredentialConfig = z.infer<typeof credentialConfigSchema>;

const MAX_OUTPUT = 64 * 1024;
const plain = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 200);

/**
 * Runs the configured command for one lookup. It prints one JSON object:
 * `{"username", "password", "totp"?}`, or `{"error": "…"}` to say why not.
 * Its stderr is never read back, since a manager may print secrets there.
 */
export function commandLookup(config: CredentialConfig): CredentialLookup {
  return request => new Promise((resolve, reject) => {
    const fill = (arg: string) => arg.replaceAll("{host}", request.host).replaceAll("{url}", request.url).replaceAll("{account}", request.account ?? "");
    const [file, ...args] = config.command.map(fill);
    execFile(file, args, { timeout: config.timeoutSeconds * 1000, maxBuffer: MAX_OUTPUT, windowsHide: true, encoding: "utf8" }, (error, stdout) => {
      let answer: unknown;
      try { answer = JSON.parse(stdout); } catch { answer = undefined; }
      const said = answer && typeof answer === "object" && typeof (answer as { error?: unknown }).error === "string" ? plain((answer as { error: string }).error) : "";
      if (error) {
        const why = (error as NodeJS.ErrnoException).code === "ENOENT" ? "was not found" : error.killed ? `took longer than ${config.timeoutSeconds} s` : `exited with code ${String((error as { code?: unknown }).code ?? "?")}`;
        reject(new Error(`The password manager command ${why}${said ? `: ${said}` : "."}`)); return;
      }
      if (said) { reject(new Error(`The password manager has no login for ${request.host}: ${said}`)); return; }
      const parsed = credentialSchema.safeParse(answer);
      if (!parsed.success) { reject(new Error("The password manager command did not print {\"username\", \"password\"} as JSON.")); return; }
      resolve(parsed.data);
    });
  });
}

/** The configured lookup, or undefined when the owner has set none up. */
export function readCredentialLookup(dir: string): CredentialLookup | undefined {
  const file = path.join(dir, "credentials.json");
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new Error(`Invalid JSON in ${file}.`); }
  const parsed = credentialConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid ${file}: expected {"command": ["program", "arg", "{host}"], "timeoutSeconds"?}.`);
  return commandLookup(parsed.data);
}
