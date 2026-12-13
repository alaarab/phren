import { z } from "zod";
import { hookRequest } from "./client.js";
import { sessionId } from "./protocol.js";

export const stopSchema = {
  session: sessionId.optional().describe("Local conversation id from live_sessions."),
  dispatch: z.string().uuid().optional().describe("Dispatch id on the sending computer, including a remote worker."),
};

export async function stopSession(input: unknown) {
  const data = z.object(stopSchema).strict().refine(row => !!row.session !== !!row.dispatch,
    "Name exactly one session or dispatch.").parse(input);
  const result = await hookRequest("/v1/sessions/stop", data, undefined, 30_000);
  return { ...result, ok: result.closed === true || result.gone === true };
}
