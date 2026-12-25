import { EventEmitter } from "node:events";
import type { RawData, WebSocket } from "ws";
import type {
  Computer,
  ComputerOverview,
  ComputerState,
  CreateOverviewHub,
  HookOverview,
  MergedOverview,
} from "./contract.js";

import { masterKey } from "./hosts.js";

const OVERVIEW_PATH = "/v1/overview?watchApprovals=1&resources=1";
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const STABLE_MS = 60_000; // a socket open this long resets the backoff
const SILENCE_MS = 45_000; // no frame this long terminates and reconnects
const CHANGE_THROTTLE_MS = 200; // coalesce "change" bursts
const CONNECT_TIMEOUT_MS = 20_000; // a connect that never opens counts as a failure

interface Supervisor {
  computer: Computer;
  state: ComputerState;
  error?: string;
  overview?: HookOverview;
  updatedAt?: string;
  resources?: unknown;
  socket?: WebSocket;
  backoffMs: number;
  retryTimer?: NodeJS.Timeout;
  silenceTimer?: NodeJS.Timeout;
  stableTimer?: NodeJS.Timeout;
  stopped: boolean;
  attempt: number;
  identity?: string;
}

/** Truncate a possibly multi-line SSH/hook error to a short single line. */
function short(message?: string): string {
  if (!message) return "";
  const line = message.split("\n").find((l) => l.trim()) ?? message;
  return line.trim().slice(0, 200);
}

/** A host-key mismatch is the one failure we cannot retry away. */
function isHostKeyError(message?: string): boolean {
  return !!message && /host key|REMOTE HOST IDENTIFICATION/i.test(message);
}

/** True when the SSH identity changed enough that the current supervisor is
 * pointing at the wrong machine (a relink after a "verify" state, say). */
function sshChanged(a: Computer, b: Computer): boolean {
  return a.address !== b.address || a.port !== b.port || a.hostKey !== b.hostKey || a.keyFile !== b.keyFile
    || a.username !== b.username || a.server !== b.server || a.wsl !== b.wsl;
}

function frameText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

export const createOverviewHub: CreateOverviewHub = (computers, ws) => {
  const emitter = new EventEmitter();
  const supervisors: Supervisor[] = computers.map((computer) => ({
    computer,
    state: "connecting",
    backoffMs: BASE_BACKOFF_MS,
    stopped: false,
    attempt: 0,
  }));

  let started = false;
  let lastEmit = 0;
  let trailing: NodeJS.Timeout | undefined;

  function build(): MergedOverview {
    return {
      computers: supervisors.map((s): ComputerOverview => {
        const row: ComputerOverview = { computer: s.computer.name, state: s.state };
        if (s.error !== undefined) row.error = s.error;
        if (s.overview !== undefined) row.overview = s.overview;
        if (s.updatedAt !== undefined) row.updatedAt = s.updatedAt;
        if (s.resources !== undefined) row.resources = s.resources;
        return row;
      }),
    };
  }

  // Leading-edge emit plus one trailing emit inside the throttle window.
  function scheduleChange(): void {
    const since = Date.now() - lastEmit;
    if (since >= CHANGE_THROTTLE_MS) {
      lastEmit = Date.now();
      emitter.emit("change", build());
      return;
    }
    if (trailing) return;
    trailing = setTimeout(() => {
      trailing = undefined;
      lastEmit = Date.now();
      emitter.emit("change", build());
    }, CHANGE_THROTTLE_MS - since);
  }

  function clearTimers(sup: Supervisor): void {
    if (sup.retryTimer) clearTimeout(sup.retryTimer);
    if (sup.silenceTimer) clearTimeout(sup.silenceTimer);
    if (sup.stableTimer) clearTimeout(sup.stableTimer);
    sup.retryTimer = sup.silenceTimer = sup.stableTimer = undefined;
  }

  function stopSupervisor(sup: Supervisor): void {
    sup.stopped = true;
    sup.attempt++;
    clearTimers(sup);
    const socket = sup.socket;
    sup.socket = undefined;
    if (socket) socket.terminate();
  }

  function touch(sup: Supervisor): void {
    if (!sup.silenceTimer) return;
    clearTimeout(sup.silenceTimer);
    sup.silenceTimer = setTimeout(() => reconnect(sup), SILENCE_MS);
  }

  function onFrame(sup: Supervisor, data: RawData): void {
    touch(sup);
    let frame: unknown;
    try {
      frame = JSON.parse(frameText(data));
    } catch {
      return;
    }
    if (typeof frame !== "object" || frame === null) return;
    const rec = frame as Record<string, unknown>;
    if (rec.type === "resources") {
      // The Hook's `resources=1` frame: its live load, memory and disk. Kept
      // per computer and re-emitted so Home redraws the Computers block.
      sup.resources = rec.resources;
      scheduleChange();
      return;
    }
    if (rec.type === "heartbeat") {
      if (sup.overview && rec.phren && typeof rec.phren === "object" && !Array.isArray(rec.phren)) {
        // A quiet Hook repeats the same block every 20 s; only news is worth a frame to every window.
        if (JSON.stringify(sup.overview.phren) === JSON.stringify(rec.phren)) return;
        sup.overview = { ...sup.overview, phren: rec.phren as HookOverview["phren"] };
        scheduleChange();
      }
      return;
    }
    if (rec.type !== "overview") return;
    const overview = { ...rec };
    delete overview.type;
    sup.overview = overview as HookOverview;
    sup.updatedAt = new Date().toISOString();
    sup.state = "online";
    sup.error = undefined;
    scheduleChange();
  }

  function attach(sup: Supervisor, socket: WebSocket, attempt: number): void {
    if (sup.stopped || attempt !== sup.attempt) {
      socket.terminate();
      return;
    }
    sup.socket = socket;
    sup.stableTimer = setTimeout(() => {
      sup.backoffMs = BASE_BACKOFF_MS;
    }, STABLE_MS);
    sup.silenceTimer = setTimeout(() => reconnect(sup), SILENCE_MS);

    const finish = (err?: Error): void => {
      if (sup.stopped || attempt !== sup.attempt || sup.socket !== socket) return; // already settled or replaced
      sup.socket = undefined;
      clearTimers(sup);
      fail(sup, err);
    };
    socket.on("message", (data: RawData) => {
      if (!sup.stopped && attempt === sup.attempt && sup.socket === socket) onFrame(sup, data);
    });
    socket.on("close", () => finish());
    socket.on("error", (err: Error) => finish(err));
  }

  function fail(sup: Supervisor, err: unknown): void {
    if (sup.stopped) return;
    const message = err instanceof Error ? err.message : typeof err === "string" ? err : undefined;
    if (isHostKeyError(message)) {
      sup.state = "verify";
      sup.error = short(message);
      scheduleChange();
      return; // never reconnect a computer whose host key did not verify
    }
    sup.state = "offline";
    sup.error = short(message) || "disconnected";
    scheduleChange();
    scheduleReconnect(sup);
  }

  function scheduleReconnect(sup: Supervisor): void {
    if (sup.stopped || sup.state === "verify" || sup.retryTimer) return;
    const delay = sup.backoffMs * (0.5 + Math.random() * 0.5); // jittered, half to full
    sup.backoffMs = Math.min(sup.backoffMs * 2, MAX_BACKOFF_MS);
    sup.retryTimer = setTimeout(() => {
      sup.retryTimer = undefined;
      connect(sup);
    }, delay);
  }

  function connect(sup: Supervisor): void {
    if (sup.stopped || sup.state === "verify") return;
    // A retry of a computer already shown offline stays offline until it answers:
    // each one would otherwise flip its row to "Connecting…" and back.
    if (sup.state !== "offline") {
      sup.state = "connecting";
      scheduleChange();
    }
    const attempt = ++sup.attempt;
    let settled = false;
    const handshake = new AbortController();
    const timer = setTimeout(() => {
      if (settled || attempt !== sup.attempt) return;
      settled = true;
      handshake.abort();
      fail(sup, new Error("Timed out connecting to the Hook."));
    }, CONNECT_TIMEOUT_MS);
    const settle = (run: () => void): void => {
      clearTimeout(timer);
      if (settled || attempt !== sup.attempt) return;
      settled = true;
      run();
    };
    try {
      sup.identity = masterKey(sup.computer);
      ws(sup.computer, `${OVERVIEW_PATH}&server=${encodeURIComponent(sup.computer.server)}`, handshake.signal).then(
        (socket) => { if (settled || attempt !== sup.attempt) { clearTimeout(timer); socket.terminate(); } else settle(() => attach(sup, socket, attempt)); },
        (err: unknown) => settle(() => fail(sup, err)),
      );
    } catch (err) {
      settle(() => fail(sup, err));
    }
  }

  // A silent socket is terminated; its close handler drives the reconnect.
  function reconnect(sup: Supervisor): void {
    const socket = sup.socket;
    if (socket) socket.terminate();
    else fail(sup, undefined);
  }

  return {
    start(): void {
      if (started) return;
      started = true;
      for (const sup of supervisors) connect(sup);
    },
    stop(): void {
      for (const sup of supervisors) stopSupervisor(sup);
      if (trailing) {
        clearTimeout(trailing);
        trailing = undefined;
      }
      emitter.removeAllListeners();
    },
    current: build,
    reconnectAll(): void {
      if (!started) return;
      for (const sup of supervisors) if (!sup.stopped) reconnect(sup);
    },
    setComputers(computers: Computer[]): void {
      const incoming = new Map(computers.map(computer => [computer.name, computer]));
      for (let i = supervisors.length - 1; i >= 0; i--) {
        if (!incoming.has(supervisors[i].computer.name)) {
          stopSupervisor(supervisors[i]);
          supervisors.splice(i, 1);
        }
      }
      const byName = new Map(supervisors.map(sup => [sup.computer.name, sup]));
      for (const computer of computers) {
        const sup = byName.get(computer.name);
        if (!sup) {
          const fresh: Supervisor = { computer, state: "connecting", backoffMs: BASE_BACKOFF_MS, stopped: false, attempt: 0 };
          supervisors.push(fresh);
          if (started) connect(fresh);
          continue;
        }
        if (sshChanged(sup.computer, computer) || (sup.identity !== undefined && sup.identity !== masterKey(computer))) {
          // A different SSH identity: drop the old socket and retry from scratch
          // (this is how a "verify" state clears after a relink).
          stopSupervisor(sup);
          sup.computer = computer;
          sup.state = "connecting";
          sup.error = undefined;
          sup.overview = undefined;
          sup.updatedAt = undefined;
          sup.resources = undefined;
          sup.backoffMs = BASE_BACKOFF_MS;
          sup.stopped = false;
          if (started) connect(sup);
        } else {
          sup.computer = computer;
        }
      }
      scheduleChange();
    },
    on(event, listener): void {
      emitter.on(event, listener);
    },
  };
};
