// Same-origin calls to a computer's Hook through the desktop daemon's /hosts proxy.
// The token cookie is already set; every call names the computer.

const base = (computer) => `/hosts/${encodeURIComponent(computer)}`;

/** A target as URL query parameters (the Hook's GET routes read it this way). */
export function targetQuery(target) {
  return new URLSearchParams(target).toString();
}

// A background read can receive the only host question before a page opens.
const questions = new Set();
async function parse(response, computer) {
  const text = await response.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: text.slice(0, 300) }; }
  if (!response.ok) {
    // A route this Hook does not have yet: callers test the code, people read the sentence.
    const missing = response.status === 404 && /Unknown Phren Hook route/i.test(body.error || "");
    const error = new Error(missing ? "This computer needs a newer Phren for this." : body.error || `Phren on this computer could not answer (${response.status}).`);
    error.status = response.status;
    error.code = missing ? "route-not-found" : body.code;
    error.body = body;
    throw error;
  }
  if (computer && body?.reason === "unknown-host" && body.host?.domain) {
    const key = JSON.stringify([computer, body.host.domain]);
    if (body.ask) questions.add(key);
    body.ask = questions.has(key);
  }
  return body;
}

/** POST a JSON body to a Hook route ("/v1/git/status"). Throws Error{status, code, body} on non-2xx.
 * `signal` gives up a read nobody waits for, freeing its connection; never abort a write. */
export async function hookPost(computer, route, body, { signal } = {}) {
  const result = await parse(await fetch(base(computer) + route, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Phren-Desktop": "1" }, body: JSON.stringify(body), signal,
  }), computer);
  if (route === "/v1/git/accounts/host" && result.ok) questions.delete(JSON.stringify([computer, body.domain]));
  return result;
}

/** `GET /v1/dispatch` lists a Hook's 20 newest receipts unless asked for more (the answer stays under 256 KB). */
export const DISPATCH_LIST = { limit: "200" };

/** GET a Hook route with query parameters (an object). */
export async function hookGet(computer, route, query = {}, { signal } = {}) {
  const search = new URLSearchParams(query).toString();
  return parse(await fetch(base(computer) + route + (search ? `?${search}` : ""), { signal }), computer);
}

/** The largest file a Hook saves (`MAX_FILE_RANGE` in the CLI). */
const MAX_EDIT_BYTES = 4 * 1024 * 1024;

/** Read a whole text file of the session's repository: {text, version, total}.
 * Decodes once over the concatenated bytes as strict UTF-8, so a multi-byte
 * character split across pages survives and invalid bytes surface as a decode
 * error instead of silent U+FFFD. `bom` marks a leading UTF-8 BOM (kept out of
 * `text`); `binary` marks bytes that are not UTF-8 (`text` is then empty).
 * A file the Hook would not save (over 4 MiB) is refused after its first page
 * instead of downloaded; with `preview` that page is the answer, `tooLarge`. */
export async function readRepoFile(computer, target, path, { preview = false } = {}) {
  const chunks = [];
  let offset = 0, version, total = 0, tooLarge = false;
  for (;;) {
    const page = await hookGet(computer, "/v1/files/range", { ...target, path, offset: String(offset), ...(version ? { version } : {}) });
    version = page.version; total = page.total;
    tooLarge = total > MAX_EDIT_BYTES;
    if (tooLarge && !preview) throw Object.assign(new Error(`${path} is over 4 MB, too large to open here.`), { code: "file-too-large" });
    chunks.push(Uint8Array.from(atob(page.data), (c) => c.charCodeAt(0)));
    offset += page.length;
    if (page.eof || page.length === 0 || tooLarge) break;
  }
  const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0; for (const c of chunks) { bytes.set(c, at); at += c.length; }
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let text = "", binary = false;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: tooLarge }); // a cut page may end inside a character
    if (bom) text = text.slice(1);
  } catch { binary = true; }
  return { text, bom, binary, version, total, ...(tooLarge ? { tooLarge } : {}) };
}
