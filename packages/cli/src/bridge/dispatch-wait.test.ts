import { describe, expect, it } from "vitest";
import { workerTurnKey } from "./dispatch-returns.js";
import { waitForDispatch } from "./dispatch-wait.js";
import { BridgeError, type Json } from "./protocol.js";

const id = "40000000-0000-4000-8000-000000000001";
const other = "40000000-0000-4000-8000-000000000002";
const target = { server: "default", workspace: "w1", tab: "t1", pane: "p1", source: "codex", session: "s1" };
const at = "2026-11-08T10:00:00.000Z";

function run(request: (route: string, data?: Json) => Promise<Json>): Promise<{ code: number; lines: Json[] }> {
  const lines: Json[] = [];
  return waitForDispatch(id, { timeoutMs: 2_000, intervalMs: 1, jitter: false, out: line => lines.push(line), request })
    .then(code => ({ code, lines }));
}

describe("dispatch wait", () => {
  it("follows the peer observation when the local pane is missing", async () => {
    let reads = 0;
    const { code, lines } = await run(async route => {
      if (route.includes("?id=")) return { computerId: "here", dispatches: [{ id, target, computerId: "peer",
        worker: { state: "working" }, ...(reads++ ? { returned: { state: "done", at, reply: "finished" } } : {}) }] };
      if (route.includes("peek")) return { returns: [] };
      return { workers: [{ state: "gone" }] };
    });
    expect(code).toBe(0);
    expect(lines.map(line => line.state)).toEqual(["running", "done"]);
  });
  it("ends a closed dispatch without following the next worker in its pane", async () => {
    let probes = 0;
    const { code, lines } = await run(async route => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target, closedAt: at, worker: { state: "working" } }] };
      if (route.startsWith("/v1/dispatch/returns?")) return { returns: [] };
      probes++;
      return { workers: [{ state: "gone" }] };
    });
    expect({ code, probes }).toEqual({ code: 1, probes: 0 });
    expect(lines.at(-1)).toMatchObject({ state: "gone", final: true });
  });

  it("prints running, needs_you and the final done line with prs, and acknowledges only this dispatch", async () => {
    const acked: Json[] = [];
    let reads = 0;
    const { code, lines } = await run(async (route, data) => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
      if (route.startsWith("/v1/dispatch/returns?")) {
        reads++;
        if (reads === 1) return { returns: [{ id: other, state: "failed", error: "other worker", at }] };
        if (reads === 2) return { returns: [{ id: other, state: "failed", error: "other worker", at }, { id, state: "needs-you", question: "Which branch?", at }] };
        return { returns: [{ id: other, state: "failed", error: "other worker", at },
          { id, state: "done", reply: "All checks passed", prs: [{ url: "https://gitboy.example.com/a/b/pulls/1", repo: "a/b", branch: "agent/42", tests: "passing" }], at }] };
      }
      if (route === "/v1/dispatch/returns/ack") { acked.push(data ?? {}); return { ok: true }; }
      return { workers: [{ state: "idle" }] };
    });
    expect(code).toBe(0);
    expect(lines.map(line => line.state)).toEqual(["running", "needs_you", "done"]);
    expect(lines[1]).toMatchObject({ dispatch: id, state: "needs_you", question: "Which branch?" });
    expect(lines.at(-1)).toMatchObject({ dispatch: id, state: "done", final: true, final_reply: "All checks passed",
      prs: [{ url: "https://gitboy.example.com/a/b/pulls/1", repo: "a/b", branch: "agent/42", tests: "passing" }] });
    expect(acked).toEqual([{ dispatch: id, at }]);
  });

  it("leaves a replacement unread when an older Hook refuses the timestamp", async () => {
    const acked: Json[] = [];
    let pending = "A";
    const { code, lines } = await run(async (route, data) => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
      if (route.startsWith("/v1/dispatch/returns?")) return { returns: [{ id, state: "done", reply: pending, at }] };
      if (route !== "/v1/dispatch/returns/ack") return { workers: [{ state: "idle" }] };
      acked.push(data ?? {});
      if (data?.at) {
        pending = "B";
        throw new BridgeError(400, "Unrecognized key: at");
      }
      pending = "";
      return { ok: true };
    });
    expect(code).toBe(0);
    expect(lines.at(-1)).toMatchObject({ final_reply: "A" });
    expect(acked).toEqual([{ dispatch: id, at }]);
    expect(pending).toBe("B");
  });

  it.each(["here", "peer"])("settles a confirmed reread of the same Stop on %s", async computerId => {
    let reads = 0;
    const acked: Json[] = [];
    const endedAt = "2026-11-08T09:59:59.000Z";
    const turn = workerTurnKey({ endedAt, stopSeq: 2 });
    const result = { state: "done", at, reply: "finished" };
    const { code } = await run(async (route, data) => {
      if (route.includes("?id=")) {
        reads++;
        const worker = computerId === "here" ? { state: "done", since: at }
          : { state: reads === 1 ? "working" : "done", since: new Date(Date.parse(at) + reads * 1000).toISOString() };
        return { computerId: "here", dispatches: [{ id, target, computerId, worker, returned: { ...result, turn } }] };
      }
      if (route.includes("peek")) return { returns: [{ id, ...result }] };
      if (route.endsWith("/ack")) { acked.push(data!); return {}; }
      return { workers: [reads === 1 ? { state: "working" } : { state: "done", completed: true, endedAt, stopSeq: 2 }] };
    });
    expect(code).toBe(0);
    expect(reads).toBe(2);
    expect(acked).toEqual([{ dispatch: id, at }]);
  });

  it("matches a Stop whose key reaches the receipt after the peek", async () => {
    const endedAt = "2026-11-08T09:59:59.000Z";
    const result = { id, state: "done", at };
    let probes = 0;
    const { code } = await run(async route => {
      if (route.includes("?id=")) return { dispatches: [{ id, target,
        returned: probes ? { ...result, turn: workerTurnKey({ endedAt, stopSeq: 2 }) } : undefined }] };
      if (route.includes("peek")) return { returns: [result] };
      if (route.endsWith("/ack")) return {};
      return { workers: [++probes === 1 ? { state: "working" } : { state: "done", endedAt, stopSeq: 2 }] };
    });
    expect(code).toBe(0);
    expect(probes).toBe(2);
  });

  it("requires the same Stop sequence before settling a completed idle probe", async () => {
    const endedAt = "2026-11-08T09:59:59.000Z";
    const returned = { state: "done", at, turn: workerTurnKey({ endedAt, stopSeq: 2 }) };
    let probes = 0;
    const { code } = await run(async route => {
      if (route.includes("?id=")) return { dispatches: [{ id, target, returned }] };
      if (route.includes("peek")) return { returns: [] };
      return { workers: [++probes === 1 ? { state: "working" }
        : { state: "idle", completed: true, endedAt, stopSeq: probes === 2 ? 3 : 2 }] };
    });
    expect(code).toBe(0);
    expect(probes).toBe(3);
  });

  it("checks local workers through health on older Hooks", async () => {
    let probes = 0;
    const acked: Json[] = [];
    const later = new Date(Date.parse(at) + 1000).toISOString();
    const { code } = await run(async (route, data) => {
      if (route.includes("?id=")) return { dispatches: [{ id, target, computerId: "here" }] };
      if (route === "/v1/health") return { computer: { id: "here" } };
      if (route.includes("peek")) return { returns: [{ id, state: "done", at: probes ? later : at }] };
      if (route.endsWith("/ack")) { acked.push(data!); return {}; }
      return { workers: [{ state: probes++ ? "done" : "working" }] };
    });
    expect(code).toBe(0);
    expect(probes).toBe(2);
    expect(acked).toEqual([{ dispatch: id, at: later }]);
  });

  it("holds the old reply until the live worker's next return arrives", async () => {
    const second = new Date(Date.parse(at) + 2000).toISOString();
    const acked: Json[] = [];
    let reads = 0;
    const { code, lines } = await run(async (route, data) => {
      if (route.includes("?id=")) return { dispatches: [{ id, target, worker: { state: "done" } }] };
      if (route.includes("peek")) return { returns: [++reads < 3 ? { id, state: "done", at, reply: "A" }
        : { id, state: "failed", at: second, error: "B failed" }] };
      if (route.endsWith("/ack")) acked.push(data!);
      return { workers: [{ state: reads === 1 ? "working" : "done" }] };
    });
    expect(code).toBe(1);
    expect(lines).toMatchObject([{ state: "running" }, { state: "failed", final: true, error: "B failed" }]);
    expect(acked).toEqual([{ dispatch: id, at: second }]);
  });
  it("waits for a newer working turn before accepting a terminal return", async () => {
    const first = { state: "done", at, reply: "A", read: false };
    const since = new Date(Date.parse(at) + 1000).toISOString();
    const second = { state: "failed", at: new Date(Date.parse(at) + 2000).toISOString(), error: "B failed", read: false };
    const acked: Json[] = [];
    let reads = 0;
    const { code, lines } = await run(async (route, data) => {
      if (route.includes("?id=")) return { dispatches: [{ id, target, worker: { state: "working", since }, returned: ++reads === 1 ? first : second }] };
      if (route.endsWith("/ack")) acked.push(data!);
      if (route.includes("peek")) return { returns: [{ id, ...first }] };
      return { workers: [{ state: "idle" }] };
    });
    expect(code).toBe(1);
    expect(lines).toMatchObject([{ state: "running" }, { state: "failed", final: true, error: "B failed" }]);
    expect(acked).toEqual([{ dispatch: id, at: second.at }]);
  });

  it.each(["list", "peek", "workers", "ack", "sleep"])("limits each step and rejects a late %s", async late => {
    let clock = 0;
    const budgets: number[] = [], lines: Json[] = [];
    const code = await waitForDispatch(id, {
      timeoutMs: 100, now: () => clock, out: line => lines.push(line),
      sleep: async ms => { budgets.push(ms); clock += ms; },
      request: async (route, _data, _options, timeout) => {
        const step = route.includes("?id=") ? "list" : route.includes("peek") ? "peek" : route.endsWith("/ack") ? "ack" : "workers";
        budgets.push(timeout!);
        clock += late === step ? 101 : 20;
        if (step === "list") return { dispatches: [{ id, target }] };
        if (step === "peek") return { returns: late === "sleep" ? [] : [{ id, at, state: "done" }] };
        return { workers: [{ state: "idle" }] };
      },
    });
    expect(code).toBe(124);
    expect(lines.filter(line => line.final)).toEqual([{ dispatch: id, state: "timeout", final: true }]);
    expect(budgets).toEqual([100, 80, 60, 40].slice(0, late === "list" ? 1 : late === "peek" ? 2 : late === "workers" ? 3 : 4));
  });

  it("ends failed and gone with exit 1", async () => {
    const failed = await run(async route => route === `/v1/dispatch?id=${id}`
      ? { dispatches: [{ id, target }] }
      : route.startsWith("/v1/dispatch/returns?") ? { returns: [{ id, state: "failed", error: "tests failed", at }] } : { ok: true });
    expect(failed.code).toBe(1);
    expect(failed.lines.at(-1)).toMatchObject({ state: "failed", final: true, error: "tests failed" });

    const gone = await run(async route => route === `/v1/dispatch?id=${id}`
      ? { dispatches: [{ id, target }] }
      : route.startsWith("/v1/dispatch/returns?") ? { returns: [] } : { workers: [{ state: "gone" }] });
    expect(gone.code).toBe(1);
    expect(gone.lines.at(-1)).toMatchObject({ state: "gone", final: true });
  });

  it("times out with exit 124 and says an unknown id failed after its grace period", async () => {
    const lines: Json[] = [];
    const code = await waitForDispatch(id, { intervalMs: 1, jitter: false, timeoutMs: 1, out: line => lines.push(line),
      request: async route => route === `/v1/dispatch?id=${id}` ? { dispatches: [{ id, target }] } : { returns: [] } });
    expect(code).toBe(124);
    expect(lines.at(-1)).toMatchObject({ dispatch: id, state: "timeout", final: true });

    const unknownLines: Json[] = [];
    const unknown = await waitForDispatch(id, { intervalMs: 1, jitter: false, graceMs: 1, out: line => unknownLines.push(line),
      request: async () => ({ dispatches: [] }) });
    expect(unknown).toBe(1);
    expect(unknownLines.at(-1)).toMatchObject({ state: "failed", final: true, error: "unknown dispatch" });
  });

  it("keeps a pending targetless receipt running past ten minutes and ends only on the Hook's terminal return", async () => {
    let clock = Date.parse("2026-11-08T10:10:00.000Z");
    let reads = 0;
    const lines: Json[] = [];
    const code = await waitForDispatch(id, { intervalMs: 1, jitter: false, now: () => clock,
      sleep: async ms => { clock += ms; }, out: line => lines.push(line),
      request: async route => {
        if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, state: "launching", createdAt: "2026-11-08T10:00:00.000Z" }] };
        if (route.startsWith("/v1/dispatch/returns?")) {
          reads++;
          return { returns: reads < 3 ? [] : [{ id, state: "failed", error: "launch interrupted", at: new Date(clock).toISOString() }] };
        }
        return { ok: true };
      } });
    expect(code).toBe(1);
    expect(lines.slice(0, -1).every(line => line.state === "running" && line.final !== true)).toBe(true);
    expect(lines.at(-1)).toMatchObject({ state: "failed", final: true, error: "launch interrupted" });
  });

  it("counts every polled route's failures toward one unavailability deadline", async () => {
    const failedWith = async (request: (route: string) => Promise<Json>) => {
      const lines: Json[] = [];
      const code = await waitForDispatch(id, { intervalMs: 1, jitter: false, unavailableMs: 1, out: line => lines.push(line), request });
      expect(code).toBe(1);
      expect(lines.at(-1)).toMatchObject({ state: "failed", final: true, error: expect.stringContaining("unavailable") });
    };
    await failedWith(async route => {
      if (route === `/v1/dispatch?id=${id}`) throw new Error("list down");
      return { returns: [] };
    });
    await failedWith(async route => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
      if (route.startsWith("/v1/dispatch/returns?")) throw new Error("peek down");
      return { workers: [{ state: "working" }] };
    });
    await failedWith(async route => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
      if (route.startsWith("/v1/dispatch/returns?")) return { returns: [] };
      throw new Error("workers down");
    });
  });

  it("emits running after a historical needs_you return once the worker resumes", async () => {
    let clock = 0;
    let reads = 0;
    const lines: Json[] = [];
    const code = await waitForDispatch(id, { intervalMs: 1, jitter: false, now: () => clock,
      sleep: async ms => { clock += ms; }, out: line => lines.push(line),
      request: async route => {
        if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
        if (route.startsWith("/v1/dispatch/returns?")) {
          reads++;
          if (reads < 3) return { returns: [{ id, state: "needs-you", question: "Q?", at: new Date(0).toISOString() }] };
          return { returns: [{ id, state: "done", reply: "done", at: new Date(clock).toISOString() }] };
        }
        return { workers: [{ state: reads <= 1 ? "idle" : "working" }] };
      } });
    expect(code).toBe(0);
    expect(lines.map(line => line.state)).toEqual(["needs_you", "running", "done"]);
  });

  it("reports a waiting return and keeps following until the worker is done", async () => {
    let reads = 0;
    const { code, lines } = await run(async route => {
      if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
      if (route.startsWith("/v1/dispatch/returns?")) {
        reads++;
        if (reads < 3) return { returns: [{ id, state: "waiting", waitingOn: "ci", waitingFor: "Waiting on CI for #940.", at }] };
        return { returns: [{ id, state: "done", reply: "CI passed; pushed.", at: new Date(Date.parse(at) + 1000).toISOString() }] };
      }
      if (route === "/v1/dispatch/returns/ack") return { ok: true };
      return { workers: [{ state: "idle" }] };
    });
    expect(code).toBe(0);
    expect(lines[0]).toMatchObject({ dispatch: id, state: "waiting", waitingOn: "ci", waitingFor: "Waiting on CI for #940." });
    expect(lines[0].final).toBeUndefined();
    expect(lines.map(line => line.state)).toEqual(["waiting", "done"]);
  });

  it("keeps following a waiting return from before the worker resumed", async () => {
    let clock = 1;
    let reads = 0;
    const lines: Json[] = [];
    const code = await waitForDispatch(id, { intervalMs: 1, jitter: false, now: () => clock,
      sleep: async ms => { clock += ms; }, out: line => lines.push(line),
      request: async route => {
        if (route === `/v1/dispatch?id=${id}`) return { dispatches: [{ id, target }] };
        if (route.startsWith("/v1/dispatch/returns?")) {
          reads++;
          if (reads < 3) return { returns: [{ id, state: "waiting", waitingOn: "ci", waitingFor: "Waiting on CI.", at: new Date(0).toISOString() }] };
          return { returns: [{ id, state: "done", reply: "CI passed; pushed.", at: new Date(clock).toISOString() }] };
        }
        return { workers: [{ state: "working" }] };
      } });
    expect(code).toBe(0);
    expect(lines.map(line => line.state)).toEqual(["running", "done"]);
  });
});

it("finds a later page of unread returns and acknowledges only the requested result", async () => {
  const pages: string[] = [], acknowledgements: Json[] = [];
  const { code, lines } = await run(async (route, data) => {
    if (route.includes("?id=")) return { dispatches: [{ id, target }] };
    if (route.includes("peek")) {
      pages.push(route);
      if (route.endsWith("&offset=1")) return { returns: [{ id, at, state: "done", reply: "Ready" }] };
      return { returns: [{ id: other, at, state: "done" }], next: 1 };
    }
    if (route.endsWith("/ack")) { acknowledgements.push(data!); return {}; }
    return { workers: [{ state: "gone" }] };
  });
  expect(code).toBe(0);
  expect(lines.at(-1)).toMatchObject({ state: "done", final_reply: "Ready" });
  expect(pages).toHaveLength(2);
  expect(acknowledgements).toEqual([{ dispatch: id, at }]);
});

it.each([true, false])("bounds a displaced transcript completion (matching key %s)", async matches => {
  let probes = 0, clock = Date.parse(at) + 1000;
  const lines: Json[] = [], acknowledgements: Json[] = [];
  const returned = { state: "done", at, reply: "finished", read: false, turn: workerTurnKey({ reply: "finished" }) };
  const code = await waitForDispatch(id, {
    now: () => clock, sleep: async ms => { clock += ms; if (clock > Date.parse(at) + 60_000) throw Error("wait exceeded one minute"); },
    jitter: false, out: line => lines.push(line), request: async (route, data) => {
      if (route.includes("?id=")) return { dispatches: [{ id, target, returned }] };
      if (route.includes("peek")) return { returns: [] };
      if (route.endsWith("/ack")) { acknowledgements.push(data!); return {}; }
      return { workers: [++probes === 1 ? { state: "working" } : { state: "idle", completed: true, reply: matches ? "finished" : "different" }] };
    },
  });
  expect(code).toBe(matches ? 0 : 1);
  expect(acknowledgements).toEqual(matches ? [{ dispatch: id, at }] : []);
  if (matches) expect(probes).toBe(2);
  else expect(lines.at(-1)).toMatchObject({ final: true, state: "failed", lastReturn: { at, state: "done" } });
});

it("bounds a permanently working dispatch even without an explicit timeout", async () => {
  let clock = 0;
  const lines: Json[] = [];
  const code = await waitForDispatch(id, {
    now: () => clock, sleep: async () => {
      if (clock) throw Error("wait exceeded seven days");
      clock = 7 * 24 * 60 * 60 * 1000;
    },
    out: line => lines.push(line),
    request: async route => {
      if (route.includes("?id=")) return { dispatches: [{ id, target }] };
      if (route.includes("peek")) return { returns: [] };
      return { workers: [{ state: "working" }] };
    },
  });
  expect(code).toBe(124);
  expect(lines.at(-1)).toMatchObject({ final: true, state: "timeout" });
});
