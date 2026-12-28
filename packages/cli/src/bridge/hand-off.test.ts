import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hookRequest } from "./client.js";
import { hookPeers, optionalHookPeers, peerRequest } from "./peers.js";
import { handOff, listLiveSessions, moveSession, notLinkedComputers } from "./hand-off.js";

vi.mock("./client.js", () => ({ hookRequest: vi.fn() }));
// This computer's names are synthetic so the real hostname never matters.
vi.mock("./computer-names.js", () => ({ localNames: () => ["Desk.example.net", "Desk"] }));
vi.mock("./peers.js", async original => ({ ...await original<typeof import("./peers.js")>(), hookPeers: vi.fn(), peerRequest: vi.fn(), optionalHookPeers: vi.fn() }));
// The real peers unless a test says otherwise.
beforeEach(async () => {
  const actual = await vi.importActual<typeof import("./peers.js")>("./peers.js");
  vi.mocked(hookPeers).mockImplementation(actual.hookPeers);
  vi.mocked(peerRequest).mockImplementation(actual.peerRequest);
  vi.mocked(optionalHookPeers).mockImplementation(actual.optionalHookPeers);
});
vi.mock("./grants.js", () => ({ findGrant: vi.fn(), grantLabel: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it("resolves an existing session and delivers one prompt through its live target", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }] }] }).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ session: target.session, text: "Review the tests" })).toEqual({ ok: true, delivered: true, target });
  expect(vi.mocked(hookRequest).mock.calls).toEqual([
    ["/v1/workspaces", undefined], ["/v1/hand-off", { target, text: "Review the tests", deliveryId: expect.any(String) }],
  ]);
});

it.each([false, true])("moves a session with the trusted MCP caller class even outside a terminal (agent %s)", async agent => {
  const target = { server: "default", workspace: "wC9", tab: "wC9:t1", pane: "wC9:p1", source: "claude",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const other = { ...target, pane: "wC9:p2", session: "bbbbbbbb-1111-4111-8111-111111111111" };
  const move = { id: "50000000-0000-4000-8000-000000000005", state: "handing-off" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target: other }, { target }] }] }).mockResolvedValueOnce({ ok: true, move });
  expect(await moveSession({ pane: "wC9:p1", harness: "codex", model: "gpt-6.1-sol", wait: false }, { agent })).toEqual({ ok: true, move, settled: false });
  expect(vi.mocked(hookRequest).mock.calls[1]).toEqual(["/v1/sessions/move", { target, to: { harness: "codex", model: "gpt-6.1-sol" }, ...(agent ? { origin: "agent" } : {}) }]);
});

it("names the target by its project folder, from the overview it already read", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ label: "Studio", children: [{ target, cwd: "/home/sam/DesignStudio" }] }] })
    .mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ session: target.session, text: "Rebase first" })).toEqual({ ok: true, delivered: true, target, label: "DesignStudio" });
  expect(vi.mocked(hookRequest).mock.calls).toHaveLength(2);
});

it.each([
  { ok: true },
  { ok: true, deliveryUncertain: true },
  { ok: true, delivered: true, deliveryUncertain: true },
  { ok: true, unsubmitted: true },
  { ok: true, delivered: true, submitted: false, state: "typed" },
])("does not report transport-only or uncertain replies as delivered: %j", async result => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }] }] }).mockResolvedValueOnce(result);
  expect(await handOff({ session: target.session, text: "Review the tests" })).toEqual({
    ok: false, delivered: false, target, deliveryUncertain: true,
    ...("submitted" in result ? { submitted: false, state: "typed" } : {}),
    ...("unsubmitted" in result ? { unsubmitted: true } : {}),
  });
  expect(vi.mocked(hookRequest).mock.calls.filter(call => call[0] === "/v1/hand-off")).toHaveLength(1);
});

// hooks.yaml must be mode 0600; Windows files carry no POSIX mode bits, so the
// privacy refusal comes before the parse error this test reads. The Hook supports macOS and Linux only.
it.skipIf(process.platform === "win32")("lists local sessions and says why enrolled computers were skipped when hooks.yaml is broken", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "phren-live-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  try {
    await writeFile(path.join(root, "hooks.yaml"), "version: 2\ncomputers: []\n", { mode: 0o600 });
    vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "Desk" } }).mockResolvedValueOnce({ groups: [] }).mockRejectedValueOnce(new Error("No usage."));
    const live = await listLiveSessions({ store: null });
    expect(live).toMatchObject({ sessions: [], unreachable: [], notLinked: [], enrolled: 0 });
    expect(live.peerError).toMatch(/^hooks\.yaml is invalid at version: /);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

it("lists registered computers that are not linked and how long each session has been idle", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "phren-live-")), store = path.join(root, "store");
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  vi.useFakeTimers({ now: new Date("2026-09-22T12:00:00.000Z"), toFake: ["Date"] });
  try {
    await writeFile(path.join(root, "hooks.yaml"), "version: 1\ncomputers: []\n", { mode: 0o600 });
    await mkdir(store);
    await writeFile(path.join(store, "machines.yaml"), "Desk.local: personal\nDevbox: work\n");
    const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
    vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "Desk" } }).mockResolvedValueOnce({ groups: [{ label: "phren",
      children: [{ agent: "claude", agentStatus: "idle", cwd: "/home/sam/phren", target, lastChangedAt: "2026-09-22T11:55:00.000Z" },
        { agent: "claude", agentStatus: "working", backgroundTasks: 5, cwd: "/home/sam/phren", target, account: { id: "work" } }] }] })
      .mockResolvedValueOnce({ accounts: [
        { source: "claude", account: { id: "default", label: "Personal", key: "claude:a" }, windows: [{ id: "five_hour", name: "5-hour", usedPercent: 100, resetsAt: "2026-09-22T14:00:00.000Z" }] },
        { source: "claude", account: { id: "work", label: "Work", key: "claude:b" }, windows: [{ id: "five_hour", name: "5-hour", usedPercent: 30, resetsAt: "2026-09-22T13:30:00.000Z" },
          { id: "seven_day", name: "7-day", usedPercent: 60, resetsAt: "2026-09-25T12:00:00.000Z" }] }] });
    const live = await listLiveSessions({ store });
    expect(live.sessions).toMatchObject([{ computer: "Desk", project: "phren", status: "idle", idleFor: 300 }, { status: "working", backgroundTasks: 5 }]);
    // Each Claude session shows its own account's room; every account on the computer is listed too.
    expect(live.sessions.map(session => session.quota)).toEqual([
      { fiveHour: { leftPercent: 0, resetsAt: "2026-09-22T14:00:00.000Z", resetsIn: "2h 0m" } },
      { fiveHour: { leftPercent: 70, resetsAt: "2026-09-22T13:30:00.000Z", resetsIn: "1h 30m" }, week: { leftPercent: 40, resetsAt: "2026-09-25T12:00:00.000Z", resetsIn: "3d 0h" } }]);
    expect(live.claudeAccounts?.map(row => [row.computer, row.account, row.label])).toEqual([["Desk", "default", "Personal"], ["Desk", "work", "Work"]]);
    expect(live.sessions[0]).not.toHaveProperty("backgroundTasks");
    expect(live.notLinked).toEqual([{ name: "Devbox" }]);
    expect(live.enrolled).toBe(0);
  } finally { vi.useRealTimers(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

it("names workers in the conductor's workspace by their own tab, never as the conductor", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "phren-live-"));
  vi.stubEnv("PHREN_BRIDGE_HOME", root);
  try {
    const tab = (id: string, extra: Record<string, unknown>) => ({ id, agent: "claude", cwd: "/home/sam/Projects", ...extra });
    vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "Desk" } }).mockResolvedValueOnce({ groups: [{ label: "Conductor", children: [
      tab("w2:t1", { label: "1", role: "conductor" }), tab("w2:t2", { label: "phone-fixes" }), tab("w2:t3", { label: "3" }),
    ] }, { label: "Workers", children: [tab("w3:t1", { label: "1" })] }]  }).mockResolvedValueOnce({ accounts: [] });
    const live = await listLiveSessions({ store: null });
    expect(live.sessions.map(session => [session.label, session.role])).toEqual([
      ["Conductor", "conductor"], ["phone-fixes", undefined], [undefined, undefined], ["Workers", undefined],
    ]);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

it("counts a computer linked under any of its names: hostname label, Bonjour name or a peer's address", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "phren-names-"));
  try {
    await writeFile(path.join(store, "machines.yaml"), "Desk.example.net: home\nDesk: home\ndevbox-host: home\nWork-Laptop: work\n");
    expect(notLinkedComputers(store, "Desk.example.net", ["Devbox", "devbox-host"])).toEqual([{ name: "Work-Laptop" }]);
  } finally { await rm(store, { recursive: true, force: true }); }
});

it("matches registered names by first label, whatever domain DHCP or Bonjour added", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "phren-names-"));
  try {
    await writeFile(path.join(store, "machines.yaml"), "Desk: home\nDesk.local: home\ndesk.lan: home\nDevbox.example.net: home\nLAPTOP.local: work\n");
    // Desk is this computer (its local names) under three names; Devbox is a peer known by its bare name.
    expect(notLinkedComputers(store, "Desk-Mini", ["devbox"])).toEqual([{ name: "LAPTOP.local" }]);
  } finally { await rm(store, { recursive: true, force: true }); }
});

it("collapses one unlinked computer registered under several names into one entry with its aliases", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "phren-names-"));
  try {
    await writeFile(path.join(store, "machines.yaml"), "Devbox.example.net: home\nDevbox: home\ndevbox.local: home\nWork-Laptop: work\n");
    expect(notLinkedComputers(store, "Desk", [])).toEqual([
      { name: "Devbox", aliases: ["devbox.local", "Devbox.example.net"] },
      { name: "Work-Laptop" },
    ]);
  } finally { await rm(store, { recursive: true, force: true }); }
});

it("counts a peer as linked through any name or alias its Hook reports", async () => {
  const store = await mkdtemp(path.join(tmpdir(), "phren-names-"));
  try {
    await writeFile(path.join(store, "machines.yaml"), "Devbox.local: home\ndevbox-host.example.net: home\n");
    expect(notLinkedComputers(store, "Desk", ["Build", "10.0.0.8", "Devbox", "DEVBOX-HOST"])).toEqual([]);
  } finally { await rm(store, { recursive: true, force: true }); }
});

it("hands off by session only to a session of the requested account, counting a row without one as default", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const overview = (account?: { id: string }) => ({ groups: [{ children: [{ target, ...(account ? { account: { ...account, label: "x", key: "k" } } : {}) }] }] });
  vi.mocked(hookRequest).mockResolvedValueOnce(overview({ id: "work" })).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ session: target.session, account: "work", text: "Go" })).toMatchObject({ ok: true });
  vi.mocked(hookRequest).mockReset().mockResolvedValueOnce(overview({ id: "work" }));
  await expect(handOff({ session: target.session, account: "default", text: "Go" })).rejects.toMatchObject({ status: 409, details: { code: "account_mismatch" } });
  vi.mocked(hookRequest).mockReset().mockResolvedValueOnce(overview()).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ session: target.session, account: "default", text: "Go" })).toMatchObject({ ok: true });
  expect(vi.mocked(hookRequest).mock.calls.filter(call => call[0] === "/v1/hand-off")).toHaveLength(1);
  await expect(handOff({ session: target.session, account: "../x", text: "Go" })).rejects.toThrow();
});

it("attributes exact target selection to the MCP hand_off tool in the release notes", async () => {
  const notes = await readFile(new URL("../../../../CHANGELOG.md", import.meta.url), "utf8");
  expect(notes).toMatch(/MCP[^\n]*`hand_off`[^\n]*exact target/);
  expect(notes).not.toMatch(/`phren hand-off --account`[^\n]*exact target/);
});

it("checks a split tab's exact pane, session and account before sending", async () => {
  const target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const split = { groups: [{ id: "w1", children: [{ id: target.tab }] }] };
  const inspect = (sessionId: string) => vi.mocked(hookRequest).mockResolvedValueOnce(split).mockResolvedValueOnce({
    groupId: "w1", childId: target.tab, panes: [
      { id: "p2", sessionId: target.session, agent: "claude" },
      { id: "p1", sessionId, agent: "claude", account: { id: "work" }, cwd: "/sample" },
    ],
  });
  inspect(target.session);
  await expect(handOff({ target, account: "default", text: "Go" })).rejects.toMatchObject({ status: 409, details: { code: "account_mismatch" } });
  inspect("bbbbbbbb-1111-4111-8111-111111111111");
  await expect(handOff({ target, account: "work", text: "Go" })).rejects.toMatchObject({ status: 404 });
  expect(vi.mocked(hookRequest).mock.calls.filter(([route]) => route === "/v1/hand-off")).toHaveLength(0);
  inspect(target.session).mockResolvedValueOnce({ delivered: true, ok: true });
  expect(await handOff({ target, account: "work", text: "Go" })).toMatchObject({ delivered: true, target, label: "sample" });
  expect(hookRequest).toHaveBeenCalledWith("/v1/workspaces/panes?server=default&groupId=w1&childId=w1%3At1", undefined);
  expect(hookRequest).toHaveBeenLastCalledWith("/v1/hand-off", { target, text: "Go", deliveryId: expect.any(String) });
});

it("checks the account of the exact hand-off target before sending", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude", session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const overview = { groups: [{ label: "Demo", children: [
    { target: { ...target, pane: "p2" }, account: { id: "work" } }, { target },
  ] }] };
  vi.mocked(hookRequest).mockResolvedValueOnce(overview);
  await expect(handOff({ target, account: "work", text: "Go" })).rejects.toMatchObject({ status: 409, details: { code: "account_mismatch" } });
  expect(vi.mocked(hookRequest).mock.calls.map(([route]) => route)).toEqual(["/v1/workspaces?server=default"]);
  vi.mocked(hookRequest).mockResolvedValueOnce(overview).mockResolvedValueOnce({ delivered: true, ok: true });
  expect(await handOff({ target, account: "default", text: "Go" })).toMatchObject({ delivered: true, target, label: "Demo" });
  expect(hookRequest).toHaveBeenLastCalledWith("/v1/hand-off", { target, text: "Go", deliveryId: expect.any(String) });
});

it("hands off to a computer named by an alias, and to this computer by its own name", async () => {
  const target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex", session: "00000001-1111-4111-8111-111111111111" };
  const devbox = { name: "Devbox", address: "devbox.example", username: "sam", port: 22, hostKey: "unused", server: "default" };
  vi.mocked(hookPeers).mockResolvedValue([devbox]);
  vi.mocked(optionalHookPeers).mockResolvedValue({ peers: [devbox] });
  vi.mocked(peerRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }] }] }).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ computer: "devbox.example", session: target.session, text: "hi" })).toMatchObject({ delivered: true });
  expect(vi.mocked(peerRequest).mock.calls.map(call => call[0].name)).toEqual(["Devbox", "Devbox"]);
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }] }] }).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ computer: "Desk.local", session: target.session, text: "hi" })).toMatchObject({ delivered: true });
  expect(vi.mocked(hookRequest).mock.calls.map(call => call[0])).toContain("/v1/hand-off");
});

it("hands off to this computer by its own name when no computer is enrolled", async () => {
  const target = { server: "default", workspace: "w1", tab: "w1:t1", pane: "w1:p1", source: "codex", session: "00000001-1111-4111-8111-111111111111" };
  const missing = Object.assign(new Error("Configure peers and verified host keys in the Hook's hooks.yaml first."), { status: 409 });
  vi.mocked(hookPeers).mockRejectedValue(missing);
  vi.mocked(optionalHookPeers).mockResolvedValue({ peers: [] });
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }] }] }).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ computer: "Desk.local", session: target.session, text: "hi" })).toMatchObject({ delivered: true });
  await expect(handOff({ computer: "Devbox", session: target.session, text: "hi" })).rejects.toThrow("hooks.yaml first");
});

vi.mock("./terminal.js", async original => ({ ...await original<object>(), terminalPaneFromEnv: async () => undefined }));

it("passes immediate replacement and the conductor caller to a peer and reads the interruption receipt", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const origin = { ...target, pane: "p2", source: "claude" };
  const peer = { name: "Desk", server: "default" } as Awaited<ReturnType<typeof hookPeers>>[number];
  vi.mocked(hookPeers).mockResolvedValue([peer]);
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target: origin }] }] }).mockResolvedValueOnce({ computer: { name: "Laptop" } });
  const input = { computer: peer.name, session: target.session, deliveryId: "urgent-001" };
  const receipt = { ok: true, deliveryId: input.deliveryId, interrupted: true, interruptedAt: "2026-12-12T12:00:00.000Z" };
  vi.mocked(peerRequest).mockImplementation(async (_, route) => route.startsWith("/v1/workspaces") ? { groups: [{ children: [{ target }] }] }
    : route.endsWith("/status") ? { ...receipt, state: "delivered", delivered: true } : { ...receipt, state: "interrupted", queued: true });
  const options = { bypassConductor: true, caller: origin };
  expect(await handOff({ ...input, text: "Pause", mode: "now", replaceQueued: true }, options)).toMatchObject({ ...receipt, state: "interrupted", delivered: false });
  expect(peerRequest).toHaveBeenLastCalledWith(peer, "/v1/hand-off", { target, deliveryId: input.deliveryId, origin, originComputer: "Laptop", text: "Pause", mode: "now", replaceQueued: true });
  expect(await handOff({ ...input, status: true }, options)).toMatchObject({ ...receipt, state: "delivered", delivered: true });
  expect(peerRequest).toHaveBeenLastCalledWith(peer, "/v1/hand-off/status", { target, deliveryId: input.deliveryId });
});

it("keeps headless jobs under their own local or linked lead and counts running jobs once", async () => {
  const workers = ["queued", "running", "done", "failed", "orphan"].map((state, i) => ({
    id: String(i).repeat(32), state, label: state, provider: "codex", model: "gpt-6.3-astra", resumable: i > 0,
    ...(i === 0 ? { position: 2 } : { session: "cccccccc-3333-4333-8333-333333333333" }),
  }));
  const overview = { groups: [{ children: [{ agent: "claude", agentStatus: "working", backgroundTasks: 2, workers }] }] };
  vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "Desk" } }).mockResolvedValueOnce(overview)
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ peers: [{ peer: { name: "Mini" }, answers: [
      { route: "/v1/workspaces?fleet=1", data: overview }, { route: "/v1/health", data: { computer: { name: "Mini" } } },
    ] }] });
  vi.mocked(peerRequest).mockResolvedValue({});
  const live = await listLiveSessions({ store: null });
  expect(live.working).toBe(4);
  expect(live.sessions).toHaveLength(2);
  for (const [index, computer] of ["Desk", "Mini"].entries()) {
    expect(live.sessions[index]).toMatchObject({ computer, local: index === 0,
      workers: workers.map(worker => ({ ...worker, computer })) });
  }
});

it("asks the peer for the fleet view including detached workers and omitting stale shells", async () => {
  const dispatch = "60000000-0000-4000-8000-000000000001";
  const children = [...Array.from({ length: 5 }, () => ({ agent: "claude" })),
    { agent: "codex", dispatch, headless: true, agentStatus: "working" }];
  vi.mocked(hookRequest).mockImplementation(async route => {
    if (!route.startsWith("/v1/peers/read")) return {};
    const fleet = new URL(route, "http://local").searchParams.getAll("route").includes("/v1/workspaces?fleet=1");
    return { peers: [{ peer: { name: "Remote" }, answers: [
      { route: fleet ? "/v1/workspaces?fleet=1" : "/v1/workspaces", data: { groups: [{ children: fleet ? children : [{ agent: "shell" }] }] } },
      { route: "/v1/health", data: {} }, { route: "/v1/usage?sources=claude&accounts=all", data: {} },
    ] }] };
  });
  const result = await listLiveSessions({ store: null });
  expect(result.sessions.filter(row => row.agent === "claude")).toHaveLength(5);
  expect(result.sessions.some(row => row.agent === "shell")).toBe(false);
  expect(result.sessions[5]).toMatchObject({ dispatch, headless: true, computer: "Remote", local: false });
  expect(result.working).toBe(1);
});

it.each([true, false])("uses the local registry name for sessions and Claude accounts (Hook fanout %s)", async fanout => {
  const { readPeers } = await import("./peer-fanout.js");
  vi.mocked(optionalHookPeers).mockResolvedValue({ peers: [], registryNames: ["Mini", "Mac"] });
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "Mac.example.net" } })
    .mockResolvedValueOnce({ groups: [{ children: [{ agent: "claude", target }] }] })
    .mockResolvedValueOnce({ accounts: [{ source: "claude", account: { id: "default", label: "Personal", key: "claude:a" }, windows: [] }] });
  if (fanout) vi.mocked(hookRequest).mockResolvedValueOnce(await readPeers([]));
  expect(await listLiveSessions({ store: null })).toMatchObject({
    sessions: [{ computer: "Mini" }], claudeAccounts: [{ computer: "Mini" }],
  });
});

it("resolves a split conversation once and refuses a duplicate on another pane", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "claude",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  const inspect = (duplicate: boolean) => vi.mocked(hookRequest)
    .mockResolvedValueOnce({ groups: [{ id: "w1", children: [{ id: "t1", agentPaneCount: 2 },
      ...(duplicate ? [{ target: { ...target, pane: "p3", tab: "t2" } }] : [])] }] })
    .mockResolvedValueOnce({ groupId: "w1", childId: "t1", panes: [
      { id: "p1", sessionId: target.session, agent: "claude", account: { id: "work" } },
      { id: "p2", sessionId: "bbbbbbbb-1111-4111-8111-111111111111", agent: "claude" },
    ] });
  inspect(false).mockResolvedValueOnce({ ok: true, delivered: true });
  expect(await handOff({ session: target.session, account: "work", text: "Go" })).toMatchObject({ delivered: true, target });
  inspect(true);
  await expect(handOff({ session: target.session, text: "Go" })).rejects.toMatchObject({ status: 409 });
  expect(vi.mocked(hookRequest).mock.calls.filter(([route]) => route === "/v1/hand-off")).toHaveLength(1);
});

it("refuses ambiguous conversation ids before sending", async () => {
  const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex",
    session: "aaaaaaaa-1111-4111-8111-111111111111" };
  vi.mocked(hookRequest).mockResolvedValueOnce({ groups: [{ children: [{ target }, { target: { ...target, pane: "p2", tab: "t2" } }] }] });
  await expect(handOff({ session: target.session, text: "Go" })).rejects.toMatchObject({ status: 409 });
  expect(hookRequest).toHaveBeenCalledTimes(1);
});

it("matches quota by login across aliases and withholds it after a login change", async () => {
  vi.mocked(hookRequest).mockResolvedValueOnce({ computer: { name: "local" } })
    .mockResolvedValueOnce({ groups: [{ children: [
      { agent: "claude", account: { id: "work", key: "claude:old" } },
      { agent: "claude", account: { id: "alias", key: "claude:new" } },
    ] }] }).mockResolvedValueOnce({ accounts: [
      { source: "claude", account: { id: "work", key: "claude:new" }, windows: [{ id: "five_hour", name: "5-hour", usedPercent: 30 }] },
    ] });
  const live = await listLiveSessions({ store: null });
  expect(live.sessions.map(row => row.quota?.fiveHour?.leftPercent)).toEqual([undefined, 70]);
  expect(JSON.stringify(live)).not.toContain("claude:new");
});
