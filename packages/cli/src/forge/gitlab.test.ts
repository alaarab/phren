import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { issueBriefBlock } from "../bridge/dispatch-issue.js";
import { splitIssueRef } from "../cli/issues.js";
import { makeTempDir } from "../test-helpers.js";
import { parseRepo, providerFor } from "./issues.js";
import { forgeKind } from "./repositories.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const repo = "gitlab.com/example/sub/widgets";
const ref = { repo, number: 4 };
const url = `https://${repo}/-/issues/4`;
const project = "https://gitlab.com/api/v4/projects/example%2Fsub%2Fwidgets";

it("keeps nested namespaces in URLs, shorthand and merge request instructions", async () => {
  expect(parseRepo("example/sub/widgets", "gitlab.com")).toBe(repo);
  expect(parseRepo(url)).toBe(repo);
  expect(splitIssueRef(url)).toEqual({ repo: `https://${repo}`, number: 4 });
  expect(() => parseRepo("github.com/example/sub/widgets")).toThrow();
  const brief = await issueBriefBlock(ref);
  expect(brief).toContain(url);
  expect(brief).toContain(`Merge requests against ${repo} say Closes #4.`);
});

it("uses GitLab iids, descriptions, notes, claim labels and numeric assignees", async () => {
  vi.stubEnv("GITLAB_TOKEN", "fixture");
  vi.stubEnv("GITLAB_HOST", "gitlab.com");
  const user = { id: 12, username: "alex" };
  const row = { iid: 4, id: 123, state: "opened", title: "", description: "", labels: [] as string[], assignees: [] as typeof user[] };
  const calls: string[] = [];
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const route = `${init.method} ${input.replace(project, "")}`;
    calls.push(route);
    if (route === "GET https://gitlab.com/api/v4/user") return Response.json(user);
    if (route === "GET ") return Response.json({ visibility: "private" });
    if (route === "POST /labels" && body.name === "phren:claim-lock:4") return Response.json({ id: 73 });
    if (route === "DELETE /labels/73") return new Response(null, { status: 204 });
    if (route === "POST /issues/4/notes" && body.body === "Done") return Response.json({ id: 91 });
    if (route.startsWith("GET /issues?state=opened&")) return Response.json([row]);
    if (route === "POST /issues" || route === "PUT /issues/4") {
      row.title = body.title ?? row.title;
      row.description = body.description ?? row.description;
      if (body.labels !== undefined) row.labels = body.labels.split(",").filter(Boolean);
      if (body.add_labels) row.labels.push(body.add_labels);
      if (body.remove_labels) row.labels = row.labels.filter(label => label !== body.remove_labels);
      if (body.assignee_ids) row.assignees = body.assignee_ids.includes(user.id) ? [user] : [];
      if (body.state_event === "close") row.state = "closed";
      if (body.state_event === "reopen") row.state = "opened";
    } else if (route !== "GET /issues/4") return new Response(null, { status: 404 });
    return Response.json(row);
  });
  vi.stubGlobal("fetch", fetch);
  const provider = await providerFor(repo);
  expect(await provider.create({ repo, title: "Fix", body: "Notes", checklist: ["Test"], labels: ["bug"] }))
    .toMatchObject({ number: 4, url, title: "Fix", checklist: [{ text: "Test", done: false }] });
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ "PRIVATE-TOKEN": "fixture" });
  expect(await provider.list({ repos: [repo] })).toMatchObject([{ number: 4, state: "open" }]);
  expect(await provider.edit(ref, { checklistChanges: { done: [1], added: [] } })).toMatchObject({ checklist: [{ done: true }] });
  expect((await provider.get(ref)).body).toContain("Notes");
  expect((await provider.claim(ref, "example")).claimedBy).toEqual({ user: "alex", computer: "example" });
  expect(await provider.claim(ref, "example", true)).toMatchObject({ labels: ["bug"], assignees: [] });
  expect(calls.filter(route => route === "DELETE /labels/73")).toHaveLength(2);
  expect(await provider.comment(ref, "Done")).toEqual({ url: `${url}#note_91` });
  expect((await provider.close(ref)).state).toBe("closed");
  expect((await provider.edit(ref, { state: "open" })).state).toBe("open");
});

it("uses built-ins before the store map, then caches anonymous probes including failures", async () => {
  const temp = makeTempDir("forge-map-");
  try {
    mkdirSync(path.join(temp.path, ".config"), { recursive: true });
    writeFileSync(path.join(temp.path, ".config", "forges.json"), JSON.stringify({ forges: {
      "github.com": "gitlab", "gitboy.example.com": "github", "gitlab.com": "github",
      "gitlab.example.com": "gitboy", "code.example.com": "gitlab", "enterprise.example.com": "github",
      "work.example.com": "gitboy",
    } }));
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ version: "17.0" }))
      .mockResolvedValueOnce(Response.json({ message: "unknown" }));
    vi.stubGlobal("fetch", fetch);
    for (const [host, kind] of Object.entries({
      "github.com": "github", "gitboy.example.com": "gitboy", "gitlab.com": "gitlab", "gitlab.example.com": "gitlab",
      "code.example.com": "gitlab", "enterprise.example.com": "github", "work.example.com": "gitboy",
    })) expect(await forgeKind(host, temp.path)).toBe(kind);
    expect(fetch).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      expect(await forgeKind("source.example.com", temp.path)).toBe("gitlab");
      await expect(forgeKind("other.example.com", temp.path)).rejects.toMatchObject({ code: "invalid" });
    }
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toBe("https://source.example.com/api/v4/version");
    expect(fetch.mock.calls[0][1]?.headers).not.toHaveProperty("PRIVATE-TOKEN");
  } finally {
    temp.cleanup();
  }
});
