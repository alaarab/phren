import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitHostsFile } from "./git-host-auth.js";
import { accountRoute } from "./git-accounts.js";
import { hostJson } from "./git-host-http.js";

/** The phone signed it itself, so it is asked nothing. */
const owner = { signed: true };

let dir: string;
const domain = "gitlab.example";
const kind = "gitlab";
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "git-accounts-"));
  for (const key of ["PHREN_BRIDGE_HOME", "GH_CONFIG_DIR", "GLAB_CONFIG_DIR"]) vi.stubEnv(key, dir);
  for (const key of ["GITLAB_TOKEN", "GL_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITBOY_TOKEN", "PHREN_GITLAB_CLIENT_ID"]) vi.stubEnv(key, "");
});
afterEach(async () => {
  vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("keeps the old account and adds another privately, rechecks and removes one", async () => {
  await writeFile(gitHostsFile(), JSON.stringify({ hosts: { [domain]: { kind, token: "secret-one", user: "one" } } }), { mode: 0o600 });
  const log = vi.spyOn(console, "error");
  vi.stubGlobal("fetch", vi.fn(async (_, init) => Response.json({ username: new Headers(init.headers).get("private-token")?.split("-")[1] })));
  const added = await accountRoute("add", { domain, kind, token: "secret-two" }, owner);
  const listed = await accountRoute("list", {}, owner);
  expect(listed.accounts).toHaveLength(2);
  expect(listed.accounts).toEqual(expect.arrayContaining(["one", "two"].map(user => expect.objectContaining({ user, domain, kind, state: "connected" }))));
  if (process.platform !== "win32") expect((await stat(gitHostsFile())).mode & 0o777).toBe(0o600);
  const id = added.account.id;
  vi.stubGlobal("fetch", async () => Response.json({ message: "secret-two" }, { status: 401 }));
  const checked = await accountRoute("check", { id }, owner);
  expect(checked.account.state).toBe("sign-in-again");
  expect(JSON.stringify([listed, added, checked, log.mock.calls])).not.toContain("secret-");
  await accountRoute("remove", { id }, owner);
  expect(await readFile(gitHostsFile(), "utf8")).toContain("secret-one");
  expect((await accountRoute("list", {}, owner)).accounts).toHaveLength(1);
});

it("refuses untrusted addresses before use and never follows redirects or echoes a credential", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 307, headers: { location: "https://other.example" } }));
  vi.stubGlobal("fetch", fetch);
  for (const domain of ["a@b.test", "http://gitlab.example", "gitlab.example/path", "gitlab.example:99999", "a.test#x"]) {
    await expect(accountRoute("add", { domain, kind, token: "private" }, owner)).rejects.toThrow();
  }
  await expect(hostJson("http://gitlab.example", { token: "private", scheme: "bearer" })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(hostJson("https://gitlab.example", { token: "private", scheme: "bearer" })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: "manual" }));
});

it.each(["access_denied", "expired_token", "success"])("handles device pending, slowdown and %s", async outcome => {
  expect((await accountRoute("list", {}, owner)).gitlabDevice).toBe(false);
  vi.stubEnv("PHREN_GITLAB_CLIENT_ID", "test-app");
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const replies = [
    { device_code: "private-code", user_code: "ABCD", verification_uri: "https://gitlab.com/oauth/device", expires_in: 100, interval: 5 },
    { error: "authorization_pending" }, { error: "slow_down" },
    outcome === "success" ? { access_token: "private-token" } : { error: outcome }, { username: "sam" },
  ];
  vi.stubGlobal("fetch", async () => {
    const value = replies.shift()!;
    return Response.json(value, { status: "error" in value ? 400 : 200 });
  });
  const start = await accountRoute("device", {}, owner);
  const poll = () => accountRoute("poll", { id: start.id }, owner);
  now += 5000;
  expect(await poll()).toMatchObject({ state: "pending", interval: 5 });
  now += 5000;
  expect(await poll()).toMatchObject({ state: "pending", interval: 10 });
  now += 10000;
  const end = await poll();
  expect(end.state).toBe(outcome === "success" ? "connected" : outcome === "access_denied" ? "refused" : "expired");
  expect(JSON.stringify([start, end])).not.toContain("private-");
});

it("asks once per domain, honors not now, and accepts a later choice", async () => {
  const { discoverHost } = await import("./git-discovery.js");
  const fetch = vi.fn(async () => new Response("", { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  const domain = "code.example";
  expect(await discoverHost(domain)).toMatchObject({ ask: true });
  await accountRoute("host", { domain, kind: "later" }, owner);
  expect(await discoverHost(domain)).toMatchObject({ ask: false, kind: null });
  await accountRoute("host", { domain, kind }, owner);
  expect(await discoverHost(domain)).toMatchObject({ kind });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("lists both gh users without switching the active login", async () => {
  await writeFile(path.join(dir, "hosts.yml"), "github.com:\n  user: sam\n  users:\n    sam:\n      oauth_token: private-sam\n    lee:\n      oauth_token: private-lee\n");
  vi.stubGlobal("fetch", async (_, init) => Response.json({ login: new Headers(init.headers).get("authorization")?.split("-")[1] }));
  const result = await accountRoute("list", {}, owner);
  expect(result.accounts.map((row: { user: string }) => row.user).sort()).toEqual(["lee", "sam"]);
  expect(JSON.stringify(result)).not.toContain("private-");
});

it("uses the first account with access and refuses a stale write after removal", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls } = await import("./git.js");
  const { gitMergeRequest } = await import("./git-publish.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://gitlab.example/team/app.git");
  const writes: string[] = [];
  vi.stubGlobal("fetch", async (url, init) => {
    const token = new Headers(init.headers).get("private-token")!;
    if (url.endsWith("/user")) return Response.json({ username: token.split("-")[1] });
    if (init.method === "PUT") { writes.push(token); return Response.json({ state: "merged" }); }
    return token === "secret-two" ? Response.json([]) : Response.json({}, { status: 404 });
  });
  for (const token of ["secret-one", "secret-two"]) await accountRoute("add", { domain, kind, token }, owner);
  const list = await gitPulls(dir);
  expect(list.account).toMatchObject({ user: "two" });
  const expectedAccount = (list.account as { id: string }).id;
  await gitMergeRequest(dir, { number: 2, expectedAccount });
  await accountRoute("remove", { id: expectedAccount }, owner);
  await expect(gitMergeRequest(dir, { number: 2, expectedAccount })).rejects.toMatchObject({ status: 409 });
  expect(writes).toEqual(["secret-two"]);
});

it("handles a configured Enterprise server without gh or forwarding redirects", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls } = await import("./git.js");
  const { gitMergeRequest } = await import("./git-publish.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  const probes = await import("./probe-processes.js");
  const publish = await import("./git-publish.js");
  const exec = probes.execProbe;
  vi.spyOn(probes, "execProbe").mockImplementation(async (file, args, options) => {
    if (file === "gh") throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return exec(file, args, options);
  });
  vi.spyOn(publish, "runCombined").mockResolvedValue({ missing: true, code: null, output: "", timedOut: false });
  const domain = "code.example:8443";
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://code.example:8443/team/app.git");
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url, init) => {
    expect(init.redirect).toBe("manual");
    expect(new URL(url).host).toBe(domain);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer private-token");
    calls.push(init.method);
    if (url.endsWith("/user")) return Response.json({ login: "sam" });
    if (url.endsWith("/merge")) return Response.json({ merged: true });
    return Response.json([]);
  });
  const { account } = await accountRoute("add", { kind: "github", domain, token: "private-token" }, owner);
  expect(await gitPulls(dir)).toMatchObject({ available: true, account: { id: account.id } });
  expect(await gitMergeRequest(dir, { number: 7, expectedAccount: account.id })).toMatchObject({ ok: true });
  expect(calls).toContain("PUT");
});

it("does not send a saved token after changing just the API port", async () => {
  const { resolveHostToken, writeHostToken } = await import("./git-host-auth.js");
  await writeHostToken(domain, kind, "private-token", "sam", undefined, false, "https://gitlab.example:8443");
  expect(await resolveHostToken(kind, domain, { origin: "https://gitlab.example:8444" })).toBeUndefined();
  expect(await resolveHostToken(kind, domain, { origin: "https://gitlab.example:8443" })).toMatchObject({ user: "sam" });
});

it("disconnects and reconnects one gh login locally, without changing gh", async () => {
  const config = "github.com:\n  user: sam\n  users:\n    sam:\n      oauth_token: private-sam\n    lee:\n      oauth_token: private-lee\n";
  await writeFile(path.join(dir, "hosts.yml"), config);
  vi.stubGlobal("fetch", async (_, init) => Response.json({ login: new Headers(init.headers).get("authorization")?.split("-")[1] }));
  const { accounts } = await accountRoute("list", {}, owner);
  await accountRoute("remove", { id: accounts[0].id }, owner);
  expect((await accountRoute("list", {}, owner)).accounts).toHaveLength(1);
  await accountRoute("add", { domain: "github.com", kind: "github", user: "sam" }, owner);
  expect((await accountRoute("list", {}, owner)).accounts).toHaveLength(2);
  expect(await readFile(path.join(dir, "hosts.yml"), "utf8")).toBe(config);
});

it("pins comments and approvals to the reviewed account", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitFeedback } = await import("./git-feedback.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://gitlab.example/team/app.git");
  const writes: string[][] = [];
  vi.stubGlobal("fetch", async (url, init) => {
    const token = new Headers(init.headers).get("private-token")!;
    if (url.endsWith("/user")) return Response.json({ username: token.split("-")[1] });
    writes.push([url.split("/").at(-1), token]);
    return Response.json({});
  });
  await accountRoute("add", { domain, kind, token: "secret-one" }, owner);
  const { account } = await accountRoute("add", { domain, kind, token: "secret-two" }, owner);
  const data = { number: 7, expectedRemote: "gitlab.example/team/app", expectedAccount: account.id, expectedHeadSha: "a".repeat(40) };
  await gitFeedback(dir, { ...data, action: "comment", body: "Nice" });
  await gitFeedback(dir, { ...data, action: "approve" });
  await accountRoute("remove", { id: account.id }, owner);
  await expect(gitFeedback(dir, { ...data, action: "approve" })).rejects.toMatchObject({ status: 409 });
  expect(writes).toEqual([["notes", "secret-two"], ["approve", "secret-two"]]);
});

it("posts form data to a fake GitLab, keeps the device code on the Hook and uses Bearer on success", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const form = new URLSearchParams(raw);
    const validClient = form.get("client_id") === "test-app";
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/oauth/authorize_device" && validClient && form.get("scope") === "api") {
      response.end(JSON.stringify({ device_code: "private-code", user_code: "1234ABCD", verification_uri: "https://gitlab.com/oauth/device", expires_in: 90 }));
    } else if (request.url === "/oauth/token" && validClient && form.get("device_code") === "private-code"
      && form.get("grant_type") === "urn:ietf:params:oauth:grant-type:device_code") {
      response.end(JSON.stringify({ access_token: "private-access" }));
    } else if (request.url === "/api/v4/user" && request.headers.authorization === "Bearer private-access") {
      response.end(JSON.stringify({ username: "sam" }));
    } else { response.statusCode = 400; response.end("{}"); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening", { signal: AbortSignal.timeout(3000) });
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fake server.");
    const request = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe("https://gitlab.com");
      expect(init.redirect).toBe("manual");
      return request("http://127.0.0.1:" + address.port + new URL(url).pathname, init);
    });
    vi.stubEnv("PHREN_GITLAB_CLIENT_ID", "test-app");
    const start = await accountRoute("device", {}, owner);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6000);
    const end = await accountRoute("poll", { id: start.id }, owner);
    expect(end).toMatchObject({ state: "connected", account: { user: "sam", source: "saved" } });
    expect(JSON.stringify([start, end])).not.toContain("private-");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("suggests what a server says it is from one anonymous answer, and leaves the choice to the person", async () => {
  const { discoverHost } = await import("./git-discovery.js");
  const fetch = vi.fn(async () => new Response(null, { headers: { "x-gitlab-meta": "{}" } }));
  vi.stubGlobal("fetch", fetch);
  const domain = "forge.example";
  expect(await discoverHost(domain)).toEqual({ kind: null, ask: true, suggested: kind });
  await accountRoute("host", { domain, shown: true }, owner);
  expect(await discoverHost(domain)).toEqual({ kind: null, ask: false, suggested: kind });
  await accountRoute("host", { domain, kind: "gitboy" }, owner);
  expect(await discoverHost(domain)).toEqual({ kind: "gitboy", ask: false });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("https://forge.example/", expect.objectContaining({ redirect: "manual", credentials: "omit", method: "HEAD" }));
});

it.skipIf(process.platform === "win32")("selects the gh user who can read and sends only that identity on merge", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls } = await import("./git.js");
  const { gitMergeRequest } = await import("./git-publish.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://github.com/team/app.git");
  await writeFile(path.join(dir, "hosts.yml"), "github.com:\n  user: sam\n  users:\n    sam: {}\n    lee: {}\n");
  await writeFile(path.join(dir, "gh"), `#!/bin/sh
case "$1 $2" in
  "auth token") echo "test-$6" ;;
  "pr list") test "$GH_TOKEN" = "test-lee" || { echo "HTTP 404" >&2; exit 1; }; echo '[]' ;;
  "pr view") echo 'null' ;;
  "pr merge") test "$GH_TOKEN" = "test-lee" || exit 1 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const value = await gitPulls(dir);
  expect(value.account).toMatchObject({ user: "lee" });
  expect(await gitMergeRequest(dir, { number: 3, expectedAccount: (value.account as { id: string }).id })).toMatchObject({ ok: true });
  expect(JSON.stringify(value)).not.toContain("test-lee");
});

it("preserves additional and Enterprise accounts across a legacy rewrite", async () => {
  const { writeHostToken, listHostTokens } = await import("./git-host-auth.js");
  await writeHostToken(domain, kind, "secret-one", "one");
  await writeHostToken(domain, kind, "secret-two", "two");
  await writeHostToken("code.example", "github", "secret-three", "three");
  const file = gitHostsFile();
  const { hosts } = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ hosts: { [domain]: hosts[domain] } }));
  expect((await listHostTokens())).toHaveLength(3);
  if (process.platform !== "win32") expect((await stat(file + ".accounts")).mode & 0o777).toBe(0o600);
});

it("retries saving an approved device without redeeming the code twice", async () => {
  vi.stubEnv("PHREN_GITLAB_CLIENT_ID", "test-app");
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const replies = [
    Response.json({ device_code: "private-code", user_code: "ABCD", verification_uri: "https://gitlab.com/oauth/device", expires_in: 100 }),
    Response.json({ access_token: "private-token" }), new Response(null, { status: 503 }), Response.json({ username: "sam" }),
  ];
  const fetch = vi.fn(async (_url: string) => replies.shift()!);
  vi.stubGlobal("fetch", fetch);
  const { id } = await accountRoute("device", {}, owner);
  now += 5000;
  expect(await accountRoute("poll", { id }, owner)).toEqual({ state: "pending", interval: 5 });
  now += 5000;
  expect(await accountRoute("poll", { id }, owner)).toMatchObject({ state: "connected", account: { user: "sam" } });
  expect(fetch.mock.calls.map(args => String(args[0])).filter(url => url.endsWith("/oauth/token"))).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("starts only the two original gh commands for one login and resolves only the selected login for many", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls, invalidatePulls } = await import("./git.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://github.com/team/app.git");
  const config = "github.com:\n  user: sam\n  users:\n    sam: {}\n";
  const starts = path.join(dir, "starts");
  await writeFile(path.join(dir, "hosts.yml"), config);
  await writeFile(path.join(dir, "gh"), `#!/bin/sh
echo "$1 $2 $6" >> "$GH_CONFIG_DIR/starts"
case "$1 $2" in
  "auth token") echo "test-$6" ;;
  "pr list") echo '[]' ;;
  "pr view") echo 'null' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  expect((await gitPulls(dir)).account).toMatchObject({ user: "sam" });
  expect((await readFile(starts, "utf8")).trim().split("\n")).toHaveLength(2);
  await writeFile(path.join(dir, "hosts.yml"), config + "    lee: {}\n");
  invalidatePulls(dir);
  expect((await gitPulls(dir)).account).toMatchObject({ user: "sam" });
  expect(await readFile(starts, "utf8")).not.toContain("auth token lee");
});

it.each([
  ["gitlab.example", "https://api.example:8443/api/v4"],
  ["gitlab.example:9443", "https://gitlab.example/api/v4"],
])("uses a legacy key only at main's API destination for %s", async (remote, api) => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls } = await import("./git.js");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  git("init", "-q", "-b", "topic");
  git("remote", "add", "origin", "https://" + remote + "/team/app.git");
  if (remote === domain) git("config", "--global", "phren.gitlab.example.api", api);
  await writeFile(gitHostsFile(), JSON.stringify({ hosts: { [domain]: { kind, token: "legacy-key", user: "sam" } } }), { mode: 0o600 });
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url, init) => {
    if (new Headers(init.headers).get("private-token") === "legacy-key") calls.push(url);
    return Response.json(url.endsWith("/user") ? { username: "sam" } : []);
  });
  expect(await gitPulls(dir)).toMatchObject({ available: true, account: { user: "sam" } });
  expect((await accountRoute("list", {}, owner)).accounts[0].address).toBe(new URL(api).host);
  expect(calls.length).toBeGreaterThan(1);
  expect(calls.every(url => url.startsWith(api + "/"))).toBe(true);
});

it("does not try or remember a second login after a transient read failure", async () => {
  const { writeHostToken, currentAccount } = await import("./git-host-auth.js");
  const { listWithAccount } = await import("./git-selection.js");
  const { hostInfo } = await import("./git-hosts.js");
  const host = hostInfo(kind, { domain, remote: "origin", source: "url", webUrl: "https://gitlab.example/team/app" });
  for (const user of ["one", "two"]) await writeHostToken(domain, kind, "private-" + user, user);
  const read = vi.fn(async () => ({ available: currentAccount.getStore()?.user === "two", reason: "failed", pulls: [], current: null }));
  expect(await listWithAccount(dir, host, read)).toMatchObject({ available: false });
  expect(read).toHaveBeenCalledTimes(1);
  expect(await listWithAccount(dir, host, async () => ({ available: true, pulls: [], current: null }))).toMatchObject({ account: { user: "one" } });
});

it.skipIf(process.platform === "win32")("returns the host refusal without the selected or environment keys", async () => {
  const { hostInfo, providerFor } = await import("./git-hosts.js");
  const { currentAccount } = await import("./git-host-auth.js");
  vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
  vi.stubEnv("GITLAB_TOKEN", "private-env");
  await writeFile(path.join(dir, "gh"), `#!/bin/sh
test "$1" = --version && exit 0
echo "review required by policy $GH_TOKEN $GITLAB_TOKEN" >&2
exit 1
`, { mode: 0o700 });
  const host = hostInfo("github", { domain: "github.com", webUrl: "https://github.com/team/app", source: "url", remote: "origin" });
  const provider = providerFor(host)!;
  await currentAccount.run({ kind: "github", domain: "github.com", origin: "https://github.com", source: "cli", token: "private-selected", id: "id" }, async () => {
    for (const result of [await provider.open(dir, "topic", false, host), await provider.merge(dir, { number: 7, method: "merge" }, host)]) {
      expect(result.message).toContain("review required by policy");
      expect(JSON.stringify(result)).not.toContain("private-");
    }
  });
});

it.skipIf(process.platform === "win32")("keeps Enterprise check runs and reviews through the selected gh login", async () => {
  const { hostInfo, providerFor } = await import("./git-hosts.js");
  const { currentAccount } = await import("./git-host-auth.js");
  vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
  vi.stubGlobal("fetch", async () => Response.json([]));
  await writeFile(path.join(dir, "gh"), `#!/bin/sh
test "$GH_HOST" = code.example && test "$GH_ENTERPRISE_TOKEN" = private-selected || exit 1
if test "$2" = list; then echo '[]'; else
echo '{"number":7,"headRefName":"topic","isDraft":true,"reviewDecision":"CHANGES_REQUESTED","mergeStateStatus":"BLOCKED","statusCheckRollup":[{"name":"build","status":"COMPLETED","conclusion":"FAILURE"}]}'
fi
`, { mode: 0o700 });
  const host = hostInfo("github", { domain: "code.example", webUrl: "https://code.example/team/app", source: "url", remote: "origin" });
  const result = await currentAccount.run({ kind: "github", domain: "code.example", origin: "https://code.example", source: "cli", token: "private-selected", id: "id" },
    () => providerFor(host)!.list(dir, "topic", host));
  expect(result.current).toMatchObject({ draft: true, reviewDecision: "CHANGES_REQUESTED", mergeState: "BLOCKED", checkRuns: [{ name: "build", state: "failing" }] });
});

it("keeps unknown and empty entries intact while updating a valid account", async () => {
  const { writeHostToken, listHostTokens } = await import("./git-host-auth.js");
  const odd = { "future.example": { kind: "future", token: "future-key", version: 2 }, "empty.example": { kind, token: "" } };
  await writeFile(gitHostsFile(), JSON.stringify({ hosts: { ...odd, [domain]: { kind, token: "private-old", user: "sam" } } }), { mode: 0o600 });
  expect(await listHostTokens()).toHaveLength(1);
  await writeHostToken(domain, kind, "private-new", "sam");
  expect(JSON.parse(await readFile(gitHostsFile(), "utf8")).hosts).toMatchObject(odd);
});

it("waits for a concurrent account writer and merges its changes", async () => {
  const { writeHostToken, listHostTokens } = await import("./git-host-auth.js");
  const { tryFileLock } = await import("../governance/locks.js");
  const release = tryFileLock(gitHostsFile())!;
  const writer = writeHostToken(domain, kind, "private-two", "two");
  const competing = async () => {
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      await writeFile(gitHostsFile(), JSON.stringify({ hosts: { [domain]: { kind, token: "private-one", user: "one" } } }), { mode: 0o600 });
    } finally { release(); }
  };
  await Promise.all([writer, competing()]);
  expect(await listHostTokens()).toHaveLength(2);
});

it("keeps both programs' saved accounts when writers overlap", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { listHostTokens } = await import("./git-host-auth.js");
  const module = new URL("./git-host-auth.ts", import.meta.url).href;
  const program = `import { writeHostToken } from ${JSON.stringify(module)};
    for (let i = 0; i < 5; i++) {
      const user = process.argv[1] + i;
      await writeHostToken("gitlab.example", "gitlab", "private-" + user, user);
    }`;
  await Promise.all(["first", "second"].map(prefix => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", program, prefix], { timeout: 15000, env: { ...process.env, PHREN_BRIDGE_HOME: dir } })));
  expect(await listHostTokens()).toHaveLength(10);
}, 20000);

it("redacts environment keys from HTTP host diagnostics and distinguishes rate limits", async () => {
  vi.stubEnv("GH_TOKEN", "private-env");
  vi.stubGlobal("fetch", async () => Response.json({ message: "required job: docs private-env private-choice" }, { status: 422 }));
  const call = () => hostJson("https://gitlab.example/api/v4/test", { token: "private-choice", scheme: "private-token" });
  await expect(call()).rejects.toMatchObject({ message: expect.stringContaining("required job: docs") });
  await expect(call()).rejects.toMatchObject({ message: expect.not.stringContaining("private-") });
  vi.stubGlobal("fetch", async () => Response.json({ message: "rate limit exceeded" }, { status: 403 }));
  await expect(call()).rejects.toMatchObject({ reason: "failed" });
});

it.skipIf(process.platform === "win32")("scopes glab and environment logins to the owner's configured API", async () => {
  const { credentials } = await import("./git-host-auth.js");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  vi.stubEnv("GITLAB_HOST", domain);
  vi.stubEnv("GITLAB_TOKEN", "private-env");
  vi.stubEnv("PATH", dir + path.delimiter + process.env.PATH);
  await writeFile(path.join(dir, "global"), '[phren "gitlab.example"]\n api = https://api.example:8443/api/v4\n');
  await writeFile(path.join(dir, "glab"), '#!/bin/sh\necho private-cli\n', { mode: 0o700 });
  await writeFile(path.join(dir, "config.yml"), "hosts:\n  gitlab.example: {}\n");
  const rows = await credentials(kind, domain, { origin: "https://api.example:8443" });
  expect(rows.map(row => row.source)).toEqual(["environment", "cli"]);
  expect(await credentials(kind, domain, { origin: "https://api.example:9443" })).toEqual([]);
  expect(await credentials(kind, domain, { origin: "https://gitlab.example" })).toEqual([]);
});

// Stop just after the first rename, before any second file can be changed.
async function interruptSave(operation: () => Promise<unknown>) {
  const protocol = await import("./protocol.js");
  const atomic = protocol.atomic;
  vi.spyOn(protocol, "atomic").mockImplementationOnce(async (...args) => {
    await atomic(...args);
    throw new Error("interrupted");
  });
  await expect(operation()).rejects.toThrow("interrupted");
}

it.each([true, false])("keeps exactly the replacement after interruption with browser sign-in %s", async browser => {
  const { credentials, writeHostToken } = await import("./git-host-auth.js");
  const file = gitHostsFile();
  const replace = (token: string, oauth: boolean) => writeHostToken(domain, kind, token, "sam", file, false, "https://" + domain, oauth);
  await replace("private-old", !browser);
  await interruptSave(() => replace("private-new", browser));
  const read = async () => (await credentials(kind, domain, { cli: false })).map(row => row.token);
  expect(await read()).toEqual(["private-new"]);
  await writeHostToken("other.example", kind, "private-other", "lee");
  expect(await read()).toEqual(["private-new"]);
  for (const path of [file, file + ".accounts"]) expect(await readFile(path, "utf8")).not.toContain("private-old");
});

it("does not revive a shadowed legacy login when removal is interrupted", async () => {
  const { credentials, removeSaved, writeHostToken } = await import("./git-host-auth.js");
  const file = gitHostsFile();
  await writeFile(file, JSON.stringify({ hosts: { [domain]: { kind, user: "sam", token: "private-old" } } }), { mode: 0o600 });
  await writeFile(file + ".accounts", JSON.stringify({ hosts: {}, others: [
    { domain, kind, user: "sam", token: "private-new", oauth: true, origin: "https://" + domain },
    { domain, kind, user: "lee", token: "private-other" },
  ] }), { mode: 0o600 });
  const read = () => credentials(kind, domain, { cli: false });
  const selected = (await read()).find(row => row.oauth)!;
  await interruptSave(() => removeSaved(selected));
  expect((await read()).map(row => row.user)).toEqual(["lee"]);
  await writeHostToken("other.example", kind, "private-another", "alex");
  expect(await readFile(file, "utf8")).not.toContain("private-old");
  expect((await read()).map(row => row.user)).toEqual(["lee"]);
});

it("keeps the removed key hidden across an interrupted sign-in after removal", async () => {
  const { credentials, writeHostToken, removeSaved } = await import("./git-host-auth.js");
  const replace = (token: string, browser: boolean) => writeHostToken(domain, kind, token, "sam", gitHostsFile(), false, "https://" + domain, browser);
  const read = () => credentials(kind, domain, { cli: false });
  await replace("private-old", false);
  await interruptSave(() => replace("private-browser", true));
  const [browser] = await read();
  await interruptSave(() => removeSaved(browser));
  expect(await read()).toEqual([]);
  await interruptSave(() => replace("private-latest", false));
  expect((await read()).map(row => row.token)).toEqual(["private-latest"]);
});

it("adds an account at the API address the owner configured, and finds it there", async () => {
  const { credentials } = await import("./git-host-auth.js");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
  await writeFile(path.join(dir, "global"), '[phren "gitlab.example"]\n api = https://api.example:8443/git/api/v4\n');
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { asked.push(url); return Response.json({ username: "sam" }); });
  expect((await accountRoute("add", { domain, kind, token: "private-one" }, owner)).account).toMatchObject({ address: "api.example:8443", state: "connected" });
  expect((await accountRoute("list", {}, owner)).accounts).toMatchObject([{ user: "sam", state: "connected" }]);
  expect(new Set(asked)).toEqual(new Set(["https://api.example:8443/git/api/v4/user"]));
  expect(await credentials(kind, domain, { origin: "https://api.example:8443" })).toHaveLength(1);
});

it("leaves short environment values alone in a host's answer", async () => {
  vi.stubEnv("SOME_KEY", "1");
  vi.stubGlobal("fetch", async () => Response.json({ sha: "1f2e3d1" }));
  expect((await hostJson("https://gitlab.example/api/v4/test", { scheme: "bearer" })).json).toEqual({ sha: "1f2e3d1" });
});

describe("a browser sign-in after its two hours", () => {
  let now: number, renewals: string[], answer: () => Response;
  const user = (init: RequestInit) => new Headers(init.headers).get("authorization")?.replace("Bearer ", "");
  const signIn = async () => {
    vi.stubEnv("PHREN_GITLAB_CLIENT_ID", "test-app");
    now = Date.now(); renewals = [];
    vi.spyOn(Date, "now").mockImplementation(() => now);
    answer = () => Response.json({ access_token: "private-second", refresh_token: "private-refresh-2", expires_in: 7200 });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith("authorize_device")) return Response.json({ device_code: "private-code", user_code: "ABCD", verification_uri: "https://gitlab.com/oauth/device", expires_in: 100 });
      if (url.endsWith("/user")) return user(init) === (now < first ? "private-first" : "private-second") ? Response.json({ username: "sam" }) : Response.json({}, { status: 401 });
      const fields = init.body as URLSearchParams;
      if (fields.get("grant_type") !== "refresh_token") return Response.json({ access_token: "private-first", refresh_token: "private-refresh-1", expires_in: 7200 });
      expect(fields.get("client_id")).toBe("test-app");
      renewals.push(fields.get("refresh_token")!);
      return answer();
    });
    const first = now + 7_200_000;
    const { id } = await accountRoute("device", {}, owner);
    now += 5000;
    return (await accountRoute("poll", { id }, owner)).account as { id: string };
  };
  const list = async () => (await accountRoute("list", {}, owner)).accounts as { id: string; state: string }[];

  it("renews the token once for everybody who asks, and stays the same account", async () => {
    const { id } = await signIn();
    expect(await list()).toMatchObject([{ id, state: "connected" }]);
    expect(renewals).toEqual([]);
    now += 7_300_000;
    const all = await Promise.all([list(), list(), accountRoute("check", { id }, owner)]);
    expect(all.slice(0, 2)).toMatchObject([[{ id, state: "connected" }], [{ id, state: "connected" }]]);
    expect(all[2]).toMatchObject({ account: { id, state: "connected" } });
    expect(renewals).toEqual(["private-refresh-1"]);
    expect(JSON.stringify(all)).not.toContain("private-");
    const file = await readFile(gitHostsFile() + ".accounts", "utf8");
    expect(file).toContain("private-refresh-2");
    expect(file).not.toContain("private-refresh-1");
  });

  it("keeps a renewed token that could not be saved, and saves it with the next call", async () => {
    const protocol = await import("./protocol.js");
    await signIn();
    now += 7_300_000;
    vi.spyOn(protocol, "atomic").mockRejectedValueOnce(new Error("disk full"));
    expect(await list()).toMatchObject([{ state: "connected" }]);
    expect(await readFile(gitHostsFile() + ".accounts", "utf8")).toContain("private-refresh-1");
    expect(await list()).toMatchObject([{ state: "connected" }]);
    expect(await readFile(gitHostsFile() + ".accounts", "utf8")).toContain("private-refresh-2");
    expect(renewals).toEqual(["private-refresh-1"]);
  });

  it("asks to sign in again when GitLab refuses, and says unreachable when it does not answer", async () => {
    await signIn();
    now += 7_300_000;
    answer = () => new Response(null, { status: 503 });
    expect(await list()).toMatchObject([{ state: "unreachable" }]);
    answer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
    expect(await list()).toMatchObject([{ state: "sign-in-again" }]);
  });
});
