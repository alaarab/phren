import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitHostsFile } from "./git-host-auth.js";
import { accountRoute } from "./git-accounts.js";
import { hostJson } from "./git-host-http.js";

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
  const added = await accountRoute("add", { domain, kind, token: "secret-two" });
  const listed = await accountRoute("list", {});
  expect(listed.accounts).toHaveLength(2);
  expect(listed.accounts).toEqual(expect.arrayContaining(["one", "two"].map(user => expect.objectContaining({ user, domain, kind, state: "connected" }))));
  if (process.platform !== "win32") expect((await stat(gitHostsFile())).mode & 0o777).toBe(0o600);
  const id = added.account.id;
  vi.stubGlobal("fetch", async () => Response.json({ message: "secret-two" }, { status: 401 }));
  const checked = await accountRoute("check", { id });
  expect(checked.account.state).toBe("sign-in-again");
  expect(JSON.stringify([listed, added, checked, log.mock.calls])).not.toContain("secret-");
  await accountRoute("remove", { id });
  expect(await readFile(gitHostsFile(), "utf8")).toContain("secret-one");
  expect((await accountRoute("list", {})).accounts).toHaveLength(1);
});

it("refuses untrusted addresses before use and never follows redirects or echoes a credential", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 307, headers: { location: "https://other.example" } }));
  vi.stubGlobal("fetch", fetch);
  for (const domain of ["a@b.test", "http://gitlab.example", "gitlab.example/path", "gitlab.example:99999", "a.test#x"]) {
    await expect(accountRoute("add", { domain, kind, token: "private" })).rejects.toThrow();
  }
  await expect(hostJson("http://gitlab.example", { token: "private", scheme: "bearer" })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  await expect(hostJson("https://gitlab.example", { token: "private", scheme: "bearer" })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: "manual" }));
});

it.each(["access_denied", "expired_token", "success"])("handles device pending, slowdown and %s", async outcome => {
  expect((await accountRoute("list", {})).gitlabDevice).toBe(false);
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
  const start = await accountRoute("device", {});
  const poll = () => accountRoute("poll", { id: start.id });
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
  await accountRoute("host", { domain, kind: "later" });
  expect(await discoverHost(domain)).toMatchObject({ ask: false, kind: null });
  await accountRoute("host", { domain, kind });
  expect(await discoverHost(domain)).toMatchObject({ kind });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("lists both gh users without switching the active login", async () => {
  await writeFile(path.join(dir, "hosts.yml"), "github.com:\n  user: sam\n  users:\n    sam:\n      oauth_token: private-sam\n    lee:\n      oauth_token: private-lee\n");
  vi.stubGlobal("fetch", async (_, init) => Response.json({ login: new Headers(init.headers).get("authorization")?.split("-")[1] }));
  const result = await accountRoute("list", {});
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
  for (const token of ["secret-one", "secret-two"]) await accountRoute("add", { domain, kind, token });
  const list = await gitPulls(dir);
  expect(list.account).toMatchObject({ user: "two" });
  const expectedAccount = (list.account as { id: string }).id;
  await gitMergeRequest(dir, { number: 2, expectedAccount });
  await accountRoute("remove", { id: expectedAccount });
  await expect(gitMergeRequest(dir, { number: 2, expectedAccount })).rejects.toMatchObject({ status: 409 });
  expect(writes).toEqual(["secret-two"]);
});

it("handles a configured Enterprise server without gh or forwarding redirects", async () => {
  const { execFileSync } = await import("node:child_process");
  const { gitPulls } = await import("./git.js");
  const { gitMergeRequest } = await import("./git-publish.js");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, timeout: 5000 });
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "global"));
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
  const { account } = await accountRoute("add", { kind: "github", domain, token: "private-token" });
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
  const { accounts } = await accountRoute("list", {});
  await accountRoute("remove", { id: accounts[0].id });
  expect((await accountRoute("list", {})).accounts).toHaveLength(1);
  await accountRoute("add", { domain: "github.com", kind: "github", user: "sam" });
  expect((await accountRoute("list", {})).accounts).toHaveLength(2);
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
  await accountRoute("add", { domain, kind, token: "secret-one" });
  const { account } = await accountRoute("add", { domain, kind, token: "secret-two" });
  const data = { number: 7, expectedRemote: "gitlab.example/team/app", expectedAccount: account.id, expectedHeadSha: "a".repeat(40) };
  await gitFeedback(dir, { ...data, action: "comment", body: "Nice" });
  await gitFeedback(dir, { ...data, action: "approve" });
  await accountRoute("remove", { id: account.id });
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
    const start = await accountRoute("device", {});
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6000);
    const end = await accountRoute("poll", { id: start.id });
    expect(end).toMatchObject({ state: "connected", account: { user: "sam", source: "saved" } });
    expect(JSON.stringify([start, end])).not.toContain("private-");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it("identifies a server only from an anonymous answer, without following a redirect", async () => {
  const { discoverHost } = await import("./git-discovery.js");
  const fetch = vi.fn(async () => new Response(null, { headers: { "x-gitlab-meta": "{}" } }));
  vi.stubGlobal("fetch", fetch);
  const domain = "code.example";
  expect(await discoverHost(domain)).toMatchObject({ kind, ask: false });
  expect(await discoverHost(domain)).toMatchObject({ kind, ask: false });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith("https://code.example/", expect.objectContaining({ redirect: "manual", credentials: "omit", method: "HEAD" }));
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
  "pr list") test "$GH_TOKEN" = "test-lee" || exit 1; echo '[]' ;;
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
