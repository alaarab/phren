import { BridgeError, MAX_HOOK_RESPONSE_BYTES, objects, type Json } from "./protocol.js";

/** Peeking leaves the ledger untouched, so the next page must advance explicitly.
 * Reserve space for the largest possible next offset and the response envelope. */
export function peekPage(rows: Json[], offset: number): Json {
  let bytes = Buffer.byteLength(JSON.stringify({ returns: [], next: rows.length }));
  const page: Json[] = [];
  for (let i = offset; i < rows.length; i++) {
    bytes += Buffer.byteLength(JSON.stringify(rows[i])) + Number(page.length > 0);
    if (bytes > MAX_HOOK_RESPONSE_BYTES) {
      if (!page.length) throw new BridgeError(413, "This dispatch return is too large.");
      return { returns: page, next: i };
    }
    page.push(rows[i]);
  }
  return { returns: page };
}

/** Old Hooks return one page without a next offset. A wait can stop at its dispatch. */
export async function peekReturns(request: (route: string, body: Json) => Promise<Json>, body: Json, wanted?: string): Promise<Json[]> {
  const rows: Json[] = [];
  let offset = 0;
  for (;;) {
    const reply = await request("/v1/dispatch/returns?peek=1" + (offset ? `&offset=${offset}` : ""), body);
    const page = objects(reply.returns);
    rows.push(...page);
    if (reply.next === undefined || (wanted && page.some(row => row.id === wanted))) return rows;
    if (!page.length || reply.next !== offset + page.length || reply.next > 1024) throw new Error("Invalid dispatch return page.");
    offset = reply.next;
  }
}
