import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { BridgeError, type Json } from "./protocol.js";
import type { BrowserHost } from "./browser-host.js";

/**
 * The Hook's own browser answers this computer only: a linked computer reaches
 * it by dispatching a task to an agent here (docs/browser-agent.md).
 */
export function requireLocal(request: Pick<IncomingMessage, "headers">): void {
  if (request.headers?.["x-phren-origin"] === "peer") throw new BridgeError(403, "The browser answers only this computer. Dispatch a task to an agent here instead.");
}

const hostAction = z.object({ action: z.enum(["start", "stop"]) }).strict();

export async function browserHostRoute(host: BrowserHost | undefined, method: string, request: Pick<IncomingMessage, "headers">, data: Json | undefined): Promise<unknown> {
  requireLocal(request);
  if (!host) throw new BridgeError(503, "The browser host is unavailable.");
  if (method === "GET") return { host: host.status() };
  const { action } = hostAction.parse(data ?? {});
  if (action === "start") await host.start(); else await host.stop();
  return { host: host.status() };
}
