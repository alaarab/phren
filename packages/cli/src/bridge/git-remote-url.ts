/**
 * Reading a git remote's URL: no imports, so the prompt hook's citation check can use it without loading the
 * git-host providers (and through them most of the Hook). `git-hosts.ts` re-exports all of it.
 */

export type HostKind = "github" | "gitlab" | "gitboy";
export const HOST_KINDS: readonly HostKind[] = ["github", "gitlab", "gitboy"];

/** `git@host:owner/repo.git`, `ssh://git@host:2222/owner/repo.git`,
 * `https://user@host/owner/repo` → the domain and the repository path. */
export function parseRemoteUrl(url: string): { domain: string; path: string } | null {
  const text = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(text);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { domain: scp[1].toLowerCase(), path: clean(scp[2]) };
  try {
    const parsed = new URL(text);
    if (!["http:", "https:", "ssh:", "git:", "git+ssh:", "ssh+git:"].includes(parsed.protocol) || !parsed.hostname) return null;
    return { domain: (parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.host : parsed.hostname).toLowerCase(), path: clean(parsed.pathname) };
  } catch { return null; }
}

function clean(path: string): string {
  return path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
}

/** The kind a domain implies on its own: the public hosts by name, a
 * self-hosted one when its first label says so (`gitlab.example.com`). */
export function kindFromDomain(domain: string): HostKind | null {
  if (domain === "github.com" || domain.endsWith(".github.com") || domain.endsWith(".ghe.com")) return "github";
  if (domain === "gitlab.com") return "gitlab";
  const first = domain.split(".")[0];
  if (first === "gitlab") return "gitlab";
  if (first === "gitboy") return "gitboy";
  if (first === "github") return "github";
  return null;
}
