// Reviewing one request of a project: its files, comments on their lines, and
// one Send. The draft is kept by the Hook on that computer, per request, so it
// is there again after a restart. Nothing goes out without the press on Send,
// and the Hook sends only what the host does not have yet.
import { hookGet, hookPost } from "../api.js";
import { CHANGES_CSS } from "../changes/styles.js";
import { openByDefault } from "../changes/diff-choice.js";
import { escapeHtml, hunkHeader } from "../changes/util.js";
import { el } from "../dom.js";
import { words } from "../git-words.js";
import { parsePatch } from "../patch.js";
import { countOf } from "../text.js";
import { age } from "../time.js";

/** What may be given: one's own request takes comments and nothing else. */
export const verdicts = (look, host) => look.own ? [] : [["comment", "Comment"], ["approve", "Approve"], ["changes", host?.kind === "gitlab" ? "Request changes" : "Ask for changes"]];

/** The line above Send and its button, for what would go out. */
export function sendWords(draft, look, host) {
  const waiting = draft.notes.filter((note) => !note.sent).length, partly = draft.notes.some((note) => note.sent) || !!draft.sending;
  const title = `Review · ${waiting ? countOf(waiting, "comment") : "no comments"}`;
  const asksWords = draft.verdict === "changes" && look.changesNeedWords && !draft.body.trim() && !draft.notes.some((note) => note.line === null && !note.sent);
  const several = draft.notes.some((note) => note.maybe && !note.sent);
  const empty = !waiting && !draft.body.trim() && draft.verdict === "comment" && !partly;
  return { title, ask: draft.verdict === "changes" && look.changesNeedWords ? "What should change?" : "A word about it, if you like", button: partly ? "Send the rest" : draft.verdict === "approve" && !waiting && !draft.body.trim() ? "Approve" : "Send review", disabled: empty || asksWords || several || look.phone === false,
    why: look.phone === false ? "Your phone says yes to every review, and no phone is paired with this computer. Pair one in the Phren app. What you write is kept here."
      : several ? "Pick the line for each comment that fits more than one."
      : look.own ? `This ${words(host).request.long} is yours, so somebody else has to approve it. Your comments go out as one review.`
      : asksWords ? `${words(host).name} wants a sentence here when you ask for changes.`
      : draft.verdict === "approve" ? "Approving does not merge it." : "" };
}

/** The button on a request in the project's list. */
export const reviewLabel = (waiting, own) => waiting ? "Go on" : own ? "View" : "Review";

/** Whether anything was written. */
const written = (draft) => !!draft.notes.length || !!draft.body.trim() || draft.verdict !== "comment" || !!draft.sending;

/**
 * The saved draft `theirs` with what changed on this screen since `base`, the
 * one it started from. Words typed on both sides all stay: a changed comment
 * stands beside the other version as a new one.
 */
export function mergeDraft(base, mine, theirs, newId = () => crypto.randomUUID()) {
  const was = new Map((base?.notes ?? []).map((note) => [note.id, note])), now = new Map(mine.notes.map((note) => [note.id, note]));
  const draft = { ...theirs, notes: theirs.notes.filter((note) => note.sent || now.has(note.id) || was.get(note.id)?.body !== note.body).map((note) => ({ ...note })) };
  let doubled = false;
  for (const note of mine.notes) {
    const old = was.get(note.id), there = draft.notes.find((item) => item.id === note.id);
    if (note.sent || (old && old.body === note.body) || there?.body === note.body) continue;
    if (there && !there.sent && old && there.body === old.body) { there.body = note.body; continue; }
    const { sent: _sent, ...own } = note;
    draft.notes.push({ ...own, id: there ? newId() : note.id });
    doubled ||= !!there;
  }
  const from = base?.body ?? "", typed = mine.body !== from && mine.body.trim() !== theirs.body.trim();
  if (typed) { draft.body = theirs.body === from ? mine.body : [theirs.body.trim(), mine.body].filter(Boolean).join("\n\n"); doubled ||= theirs.body !== from && !!theirs.body.trim(); }
  if (mine.verdict !== (base?.verdict ?? "comment")) draft.verdict = mine.verdict;
  // Nothing saved yet: what is written here keeps its commit and its account.
  if (!theirs.rev && written(draft)) Object.assign(draft, { headSha: mine.headSha, account: mine.account });
  return { draft, doubled };
}

const CSS = `${CHANGES_CSS}
.rv{display:grid;grid-template-columns:minmax(180px,260px) minmax(0,820px);gap:24px;align-items:start;color:var(--text)}
.rv-side{position:sticky;top:0;display:flex;flex-direction:column;gap:2px;max-height:100%;overflow:auto}.rv-side .section-label{margin:14px 0 6px}
.rv-back{align-self:flex-start;border:0;background:none;padding:0;color:var(--accent);font:inherit;font-size:12.5px;cursor:pointer}
.rv-file{display:flex;gap:8px;align-items:center;border:0;border-radius:7px;background:none;color:var(--text-2);font:12.5px "JetBrains Mono",ui-monospace,Menlo,monospace;text-align:left;padding:6px 8px;cursor:pointer}.rv-file:hover{background:var(--raised)}
.rv-file span:first-child{flex:1;min-width:0;overflow-wrap:anywhere}.rv-file .rv-count{color:var(--accent);font-family:system-ui,sans-serif;font-size:12px;white-space:nowrap}.rv-file .rv-seen{color:var(--done)}
.rv-title{font-size:15px;font-weight:600;margin:0}.rv-title a{color:inherit;text-decoration:none}.rv-title a:hover{color:var(--accent)}
.rv-meta{display:flex;flex-wrap:wrap;gap:8px;color:var(--muted);font-size:12.5px;margin:6px 0 12px}.rv-meta code{margin-left:auto;font-family:"JetBrains Mono",ui-monospace,Menlo,monospace;color:var(--text-2)}
.rv .chg-file-h{padding-right:10px}.rv-tick{border:1px solid var(--border);border-radius:7px;background:none;color:var(--text-2);font:12px system-ui,sans-serif;padding:3px 9px;cursor:pointer}.rv-tick[aria-pressed="true"]{color:var(--done)}
.rv-note{margin:8px 12px 10px 44px;padding:9px 12px;border:1px solid color-mix(in srgb,var(--accent) 35%,var(--border));border-radius:8px;background:color-mix(in srgb,var(--accent) 9%,var(--card));font:13px/1.45 system-ui,sans-serif;color:var(--text)}
.rv-note.theirs{border-color:var(--border);background:var(--card)}.rv-note.loose{margin:8px 0}
.rv-note-h{display:flex;align-items:center;gap:10px;font-size:12px;color:var(--muted);margin-bottom:3px;overflow-wrap:anywhere}.rv-note-h span:first-child{flex:1}.rv-note:not(.theirs) .rv-note-h span:first-child{color:var(--accent)}.rv-note.theirs .rv-note-h span:first-child{color:var(--text);font-weight:600}
.rv-note-h button,.rv-more{border:0;background:none;padding:0;color:var(--accent);font:12px system-ui,sans-serif;cursor:pointer}.rv-note-h .sent{color:var(--done)}
.rv-note-text{white-space:pre-wrap;overflow-wrap:anywhere}.rv-why{color:var(--muted);font-size:12.5px;margin-top:6px}
.rv textarea{display:block;box-sizing:border-box;width:100%;padding:8px 10px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;font:13px/1.45 system-ui,sans-serif;resize:vertical}
.rv-edit-row{display:flex;gap:8px;margin-top:8px}.rv-send{margin-top:18px}.rv-send h3{font-size:13px;margin:0 0 10px}
.rv-choices{display:flex;flex-wrap:wrap;gap:18px;margin:0 0 10px;padding:0;border:0;font-size:13px}.rv-choices label{display:flex;align-items:center;gap:7px;cursor:pointer}.rv-choices input{accent-color:var(--accent-solid);margin:0}
.rv-go{display:block;width:100%;margin-top:12px;border:0;border-radius:9px;padding:9px;background:var(--accent-solid);color:var(--on-accent);font:600 13px system-ui,sans-serif;cursor:pointer}.rv-go:disabled{opacity:.5;cursor:default}
.rv-card{border:1px solid var(--border);border-radius:10px;background:var(--card);padding:14px 16px;margin:0 0 14px;font-size:13px}.rv-card h3{margin:0 0 8px;font-size:13px}.rv-card.warn h3{color:var(--waiting)}.rv-card p{margin:0 0 8px;overflow-wrap:anywhere}.rv-card code{font-family:"JetBrains Mono",ui-monospace,Menlo,monospace}
.rv-ask{margin-top:12px;border:1px solid color-mix(in srgb,var(--accent) 45%,var(--border));border-radius:10px;background:var(--card);padding:14px 16px;font-size:13px}.rv-ask p{margin:6px 0;overflow-wrap:anywhere}.rv-ask .trains-btn{margin-top:6px}
.rv-as{margin-top:8px;color:var(--muted);font-size:12.5px;text-align:center}
.rv-drop{display:flex;gap:12px;align-items:center;margin-top:10px;font-size:12.5px;color:var(--muted)}.rv-drop button{border:0;background:none;padding:0;color:var(--muted);font:inherit;cursor:pointer;text-decoration:underline}
@container (max-width:760px){.rv{grid-template-columns:minmax(0,1fr)}.rv-side{position:static}}
.rv-wrap{container-type:inline-size;width:100%}
`;
function injectStyle() {
  if (document.getElementById("rv-style")) return;
  const style = document.createElement("style");
  style.id = "rv-style"; style.textContent = CSS; document.head.append(style);
}

const press = (label, cls, onclick) => { const node = el("button", cls, label); node.type = "button"; node.addEventListener("click", onclick); return node; };
const short = (sha) => sha.slice(0, 7);

/** `place`: { computer, project, remote, number, host }. `onClose(changed)` leaves the page. */
export function openReview(container, place, { onClose, onCount }) {
  injectStyle();
  const { computer, host } = place, terms = words(host).request, route = `/v1/projects/${encodeURIComponent(place.project)}/git/review`;
  const seenKey = (sha) => `phren.review.seen.${place.remote}.${place.number}.${sha}`;
  const empty = () => ({ rev: 0, verdict: "comment", body: "", notes: [], headSha: state.look.headSha, account: state.look.account });
  // `saved` is the draft as the Hook last gave it, `draft` the one on screen.
  const state = { look: null, draft: null, saved: null, error: "", busy: "", edit: null, open: null, seen: new Set(), partly: "", beside: false, sent: null, dropping: false, stale: false, asking: null };
  /** The commit it was written on, when the branch is at another; the account, when another is signed in. */
  const moved = () => state.draft.headSha !== state.look.headSha ? state.draft.headSha : "";
  const other = () => state.draft.account !== state.look.account;
  let gone = false, saving = Promise.resolve(), bodyTimer = null;
  const root = el("div", "rv-wrap");
  container.append(root);

  // Fields stay the same elements over every redraw, so nothing typed is lost.
  const body = el("textarea"); body.rows = 2; body.maxLength = 20_000; body.setAttribute("aria-label", "The review's own text");
  body.addEventListener("input", () => { state.draft.body = body.value; clearTimeout(bodyTimer); bodyTimer = setTimeout(() => void save(), 700); drawSend(); });
  const field = el("textarea"); field.rows = 3; field.maxLength = 10_000;
  field.addEventListener("input", () => { if (state.edit) { state.edit.text = field.value; root.querySelector(".rv-save").disabled = !field.value.trim(); } });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Escape") { event.stopPropagation(); state.edit = null; draw(); }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && field.value.trim()) { event.preventDefault(); keep(); }
  });

  const say = (error) => error?.body?.error || error?.message || String(error);
  function take(answer) {
    const { draft, ...look } = answer;
    state.look = look;
    put(draft ?? empty());
    if (look.own) state.draft.verdict = "comment";
    try { state.seen = new Set(JSON.parse(localStorage.getItem(seenKey(look.headSha)) || "[]")); } catch { state.seen = new Set(); }
    state.open ??= openByDefault(look.files);
    for (const note of state.draft.notes) state.open.add(note.path);
    count();
  }
  /** The Hook's draft, with what was typed here since `base`. */
  function put(theirs, base = state.saved) {
    const met = state.draft ? mergeDraft(base, state.draft, theirs) : { draft: structuredClone(theirs), doubled: false };
    state.saved = structuredClone(theirs); state.draft = met.draft; state.beside = met.doubled || state.beside;
    if (!written(state.draft)) Object.assign(state.draft, { headSha: state.look.headSha, account: state.look.account });
    if (body.value !== state.draft.body) body.value = state.draft.body;
  }
  const count = () => onCount?.(state.draft.notes.filter((note) => !note.sent).length || (written(state.draft) ? 1 : 0));

  async function load() {
    const during = state.busy; state.busy ||= "load"; draw();
    try { const answer = await hookGet(computer, route, { number: String(place.number), expectedRemote: place.remote }); if (gone) return; take(answer); state.error = ""; state.stale = false; }
    catch (error) { if (gone) return; state.error = say(error); }
    state.busy = during; draw();
    // Left while the phone was asked: this page takes the waiting up again.
    if (!during && state.look?.confirm && state.draft?.rev) { state.asking = state.look.confirm; void send(true); }
  }

  /** What is on screen, kept by the Hook. One write after another; each carries the draft it was made on.
   * Another `headSha` or `account` than the draft's is the person's step to the new commit, or to the account signed in now. */
  function save(step = {}) {
    clearTimeout(bodyTimer); bodyTimer = null;
    return saving = saving.then(async () => {
      if (gone && !state.draft) return false;
      const base = structuredClone(state.draft), { verdict, body: text, notes, rev, headSha, account } = base;
      try {
        const answer = await hookPost(computer, route, { number: place.number, expectedRemote: place.remote, action: "save",
          draft: { headSha, account, ...step, verdict, body: text, rev, notes: notes.map(({ id, path, side, body: words, text: line, from, at }) => ({ id, path, side, body: words, text: line, from, ...(at === undefined ? {} : { at }) })) } });
        if (answer.ok === false) {
          // It had arrived already: what was changed here since stays, as further words.
          if (answer.reason === "sent") { put(answer.draft); state.beside = false; state.partly = answer.message; count(); void save(); }
          else { await load(); state.error ||= answer.message; }
          return false;
        }
        put(answer.draft ?? empty(), base);
        state.error = ""; state.stale = false; count();
        if ((answer.headSha && answer.headSha !== state.look.headSha) || (answer.account !== undefined && answer.account !== state.look.account)) await load();
        return true;
      } catch (error) { state.error = `Not kept yet: ${say(error)}`; state.stale = error?.status === 409; return false; }
      finally { if (!gone) draw(); }
    });
  }

  function write(at) { state.edit = at; field.value = at.text; field.setAttribute("aria-label", `Comment on ${at.path}, line ${at.line}`); draw(); field.focus(); }
  function keep() {
    const { id, path, side, line, from, read } = state.edit, text = field.value.trim(), old = state.draft.notes.find((note) => note.id === id);
    if (old) old.body = text; else state.draft.notes.push({ id: crypto.randomUUID(), path, side, line, body: text, text: read, from });
    state.edit = null; draw(); void save();
  }
  /** The person's pick, of the lines the comment could stand on. */
  const settleAt = (note, at) => { note.at = at; void save(); };
  const remove = (note) => { state.draft.notes = state.draft.notes.filter((item) => item.id !== note.id); draw(); void save(); };

  /** The card comes off the phone; the waiting Send says so itself. A yes that came first counts. */
  async function cancel() {
    try { await hookPost(computer, route, { number: place.number, expectedRemote: place.remote, action: "cancel" }); } catch { /* the phone's two minutes end it */ }
  }
  async function send(resumed = false) {
    if (state.busy) return;
    let asked = false; // the phone is asked although the answer to the press got lost
    state.busy = "send"; state.error = ""; state.unsent = false; draw();
    try {
      if (!resumed && (!await save() || !state.draft.rev)) return;
      // One press, asked about again until the phone has answered: the Hook keeps it, so nothing is asked or sent twice.
      const ask = { number: place.number, expectedRemote: place.remote, action: "send", rev: state.draft.rev, headSha: state.draft.headSha, press: crypto.randomUUID(), ...(resumed ? { resume: true } : {}) };
      let answer, lost = 0, begun = resumed;
      do {
        try { answer = await hookPost(computer, route, ask, { signal: AbortSignal.timeout(180_000) }); lost = 0; }
        catch (error) { if (!begun || error?.status || ++lost > 3) throw error; await new Promise((resolve) => setTimeout(resolve, 1000)); continue; }
        if (gone) return;
        begun = true;
        if (answer.reason !== "confirm" && answer.reason !== "working") break;
        // Drawn once per step, so that Cancel stays under the pointer.
        const asking = answer.reason === "confirm" ? answer.confirm : null;
        if (asking?.title !== state.asking?.title) { state.asking = asking; drawSend(); }
        await new Promise((resolve) => setTimeout(resolve, 250));
      } while (!gone);
      if (gone) return;
      if (answer.draft) put(answer.draft);
      if (answer.ok) { const { sent, ...rest } = answer; state.draft = null; take(rest); state.beside = false; state.sent = sent; state.partly = ""; root.scrollIntoView?.({ block: "start" }); }
      else if (answer.reason === "moved" || answer.reason === "account") await load();
      else if (answer.reason === "lines") { await load(); state.error = answer.message; }
      else if (answer.reason === "over") await load();
      else if (answer.reason === "cancelled") state.error = "";
      else if (answer.reason === "partly" || answer.reason === "unknown") { state.partly = answer.message; count(); }
      else { state.error = answer.message.replace(/ Nothing was done\./, " Your review is kept here."); state.unsent = true; }
    } catch (error) {
      // Whether it went out is the Hook's to say: a draft that is gone was sent, one that stands was not, or not all of it.
      const before = state.draft, author = state.look.author;
      await load();
      asked = !state.error && !!state.look.confirm;
      if (asked) { /* go on waiting */ }
      else if (state.error || state.draft.rev) state.error ||= say(error);
      else state.sent = { ...before, author };
    }
    finally { state.busy = ""; state.asking = null; if (!gone) draw(); }
    if (asked && !gone) { state.asking = state.look.confirm; void send(true); }
  }

  async function drop() {
    state.dropping = false;
    try { await saving; await hookPost(computer, route, { number: place.number, expectedRemote: place.remote, action: "discard" }); state.edit = null; state.draft = empty(); state.saved = empty(); state.beside = false; state.partly = ""; state.sent = null; await load(); }
    catch (error) { state.error = say(error); draw(); }
  }

  // ---- drawing --------------------------------------------------------------
  const box = (cls, title, ...parts) => { const card = el("div", `rv-card ${cls}`); card.append(el("h3", "", title), ...parts.map((part) => typeof part === "string" ? el("p", "", part) : part)); return card; };
  function noteCard(note, loose = false) {
    const card = el("div", `rv-note${loose ? " loose" : ""}`), top = el("div", "rv-note-h");
    top.append(el("span", "", loose ? `${note.path} · line ${note.from.line} at ${short(note.from.sha)}` : `Line ${note.line}`));
    if (note.sent) top.append(el("span", "sent", "Sent"));
    else {
      const edit = press("Edit", "", () => write({ id: note.id, path: note.path, side: note.side, line: note.line, text: note.body, read: note.text, from: note.from })), del = press("Delete", "", () => remove(note));
      edit.disabled = del.disabled = state.busy === "send";
      top.append(el("span", "", "Draft"), ...(other() ? [] : [edit, del]));
    }
    card.append(top, state.edit?.id === note.id ? editor() : el("div", "rv-note-text", note.body));
    if (loose && !note.sent && note.maybe) {
      const row = el("div", "rv-edit-row");
      row.append(...note.maybe.map((line) => press(`Line ${line}`, "trains-btn", () => settleAt(note, line))), press("No line", "trains-btn ghost", () => settleAt(note, null)));
      for (const button of row.children) button.disabled = !!state.busy;
      card.append(el("div", "rv-why", `This line stands in ${note.maybe.length} places now. Which one do you mean? Without a line the comment goes into the review’s own text, with the file’s name.`), row);
    } else if (loose && !note.sent) card.append(el("div", "rv-why", "This comment has no line any more. It is sent in the review’s own text, with the file’s name."));
    return card;
  }
  function editor() {
    const wrap = el("div"), row = el("div", "rv-edit-row"), ok = press("Keep comment", "trains-btn rv-save", keep);
    ok.disabled = !field.value.trim();
    row.append(ok, press("Cancel", "trains-btn ghost", () => { state.edit = null; draw(); }));
    wrap.append(field, row);
    return wrap;
  }
  function theirs(remark) {
    const card = el("div", "rv-note theirs"), top = el("div", "rv-note-h");
    top.append(el("span", "", `@${remark.author}`), el("span", "", age(remark.at)));
    card.append(top, el("div", "rv-note-text", remark.body));
    return card;
  }

  function fileBox(file) {
    const wrap = el("section", "chg-file"), top = el("div", "chg-file-h"), open = state.open.has(file.path);
    wrap.dataset.path = file.path;
    const name = press("", "chg-file-name", () => { if (open) state.open.delete(file.path); else state.open.add(file.path); draw(); });
    name.setAttribute("aria-expanded", String(open));
    name.append(el("span", "chg-file-chev", "›"), el("span", "", file.oldPath ? `${file.oldPath} → ${file.path}` : file.path));
    const stat = el("span", "chg-stat"); stat.append(el("span", "chg-adds", `+${file.additions}`), el("span", "chg-dels", `−${file.deletions}`));
    const seen = state.seen.has(file.path), tick = press(seen ? "✓ Read" : "Mark read", "rv-tick", () => {
      if (seen) state.seen.delete(file.path); else { state.seen.add(file.path); state.open.delete(file.path); }
      try { localStorage.setItem(seenKey(state.look.headSha), JSON.stringify([...state.seen])); } catch { /* a mark only */ }
      draw();
    });
    tick.setAttribute("aria-pressed", String(seen)); tick.title = seen ? "Mark as not read" : "Mark this file as read";
    top.append(name, stat, tick); wrap.append(top);
    if (!open) return wrap;
    const diff = el("div", "chg-diff");
    if (!file.patch) diff.append(el("div", "chg-diff-label", "No text to show: a binary file, only moved, or too large"));
    for (const hunk of file.patch ? parsePatch(file.patch) : []) {
      const header = hunkHeader(hunk); if (header) diff.append(el("div", "chg-hunk", header));
      for (const line of hunk.lines) {
        // An unchanged line counts as the new side's, as the Hook has it.
        const side = line.kind === "del" ? "old" : "new", number = side === "old" ? line.oldLine : line.newLine;
        const row = el("div", `chg-line${line.kind === "context" ? "" : ` ${line.kind}`}`), gutter = press(String(number), "ln chg-note-gutter", () => write({ path: file.path, side, line: number, text: "", read: line.text.slice(0, 2000), from: { line: number, sha: state.look.headSha } }));
        gutter.setAttribute("aria-label", `Comment on ${file.path}, line ${number}${side === "old" ? " before" : ""}`);
        gutter.disabled = !!state.busy || !!moved() || other() || state.look.state !== "open" || !!state.edit?.text;
        const code = el("div", "code"); code.innerHTML = escapeHtml(line.text);
        row.append(gutter, el("span", "mark", { add: "+", del: "−" }[line.kind] ?? " "), code);
        diff.append(row);
        const here = (item) => item.path === file.path && item.side === side && item.line === number;
        diff.append(...state.look.remarks.filter((item) => here(item) && !state.draft.notes.some((note) => note.sent && here(note) && note.body.trim() === item.body.trim())).map(theirs), ...moved() ? [] : state.draft.notes.filter(here).map((note) => noteCard(note)));
        if (state.edit && !state.edit.id && here(state.edit)) { const card = el("div", "rv-note"); card.append(editor()); diff.append(card); }
      }
    }
    wrap.append(diff);
    return wrap;
  }

  function dropRow() {
    const row = el("div", "rv-drop");
    if (state.dropping) row.append(el("span", "", "Delete what you wrote here?"), press("Delete", "", () => void drop()), press("Keep it", "", () => { state.dropping = false; draw(); }));
    else { const link = press("Delete this draft", "", () => { state.dropping = true; draw(); }); link.disabled = state.busy === "send"; row.append(link); }
    return row;
  }
  /** Instead of the button while the phone is asked. */
  function askBox() {
    const card = el("div", "rv-ask"), stop = press("Cancel", "trains-btn", () => { stop.disabled = true; void cancel(); });
    card.setAttribute("role", "status");
    card.append(el("strong", "", "Confirm on your phone"), ...(state.asking.title ? [el("p", "", state.asking.title)] : []), el("p", "rv-why", "Open Phren on your phone. Nothing is sent until you say yes there."), stop);
    return card;
  }
  const sendBox = el("section", "rv-send");
  function drawSend() {
    const { look, draft } = state, text = sendWords(draft, look, host), busy = state.busy === "send";
    const focused = document.activeElement === body;
    const parts = [el("h3", "", text.title)], choices = verdicts(look, host);
    if (choices.length) {
      const set = el("fieldset", "rv-choices"); set.setAttribute("aria-label", "What the review says");
      for (const [value, label] of choices) {
        const row = el("label"), input = el("input"); input.type = "radio"; input.name = "rv-verdict"; input.value = value; input.checked = draft.verdict === value; input.disabled = busy;
        input.addEventListener("change", () => { draft.verdict = value; drawSend(); void save(); });
        row.append(input, document.createTextNode(label)); set.append(row);
      }
      parts.push(set);
    }
    body.disabled = busy; body.placeholder = text.ask;
    parts.push(body);
    if (text.why) parts.push(el("div", "rv-why", text.why));
    if (state.asking) parts.push(askBox());
    else { const go = press(busy ? "Sending…" : text.button, "rv-go", () => void send()); go.disabled = busy || text.disabled || !!state.edit; parts.push(go); }
    if (look.account) parts.push(el("div", "rv-as", `Goes out as @${look.account}`));
    if (draft.rev) parts.push(dropRow());
    sendBox.replaceChildren(...parts);
    if (focused) body.focus();
  }

  function draw() {
    if (gone) return;
    const back = press(`‹ ${terms.plural[0].toUpperCase()}${terms.plural.slice(1)}`, "rv-back", close), { look, draft } = state;
    if (!look) { root.replaceChildren(back, el("div", `trains-note${state.error ? " failed" : ""}`, state.error || "Reading the files…"), ...(state.error ? [press("Try again", "trains-btn", () => void load())] : [])); return; }
    const focused = document.activeElement === field, [from, to] = [field.selectionStart, field.selectionEnd];
    const page = el("div", "rv"), side = el("nav", "rv-side"), main = el("div", "rv-main");
    side.setAttribute("aria-label", "Files");
    side.append(back, el("h3", "section-label", `Files · ${state.seen.size} of ${look.files.length} read`));
    for (const file of look.files) {
      const row = press("", "rv-file", () => { state.open.add(file.path); draw(); root.querySelector(`.chg-file[data-path="${CSS_escape(file.path)}"]`)?.scrollIntoView({ block: "start" }); }), notes = draft.notes.filter((note) => note.path === file.path && note.line !== null).length;
      row.append(el("span", "", file.path), ...(notes ? [el("span", "rv-count", countOf(notes, "note"))] : []), ...(state.seen.has(file.path) ? [el("span", "rv-seen", "✓")] : []));
      side.append(row);
    }
    const title = el("h2", "rv-title"), link = el("a", "", `${terms.ref}${look.number}  ${look.title}`);
    if (/^https?:\/\//.test(look.url)) { link.href = look.url; link.target = "_blank"; link.rel = "noopener noreferrer"; }
    title.append(link);
    const meta = el("div", "rv-meta"); meta.append(el("span", "", look.own ? "yours" : `@${look.author}`), el("span", "", `${look.head} → ${look.base}`), el("span", "", computer), el("code", "", short(look.headSha)));
    main.append(title, meta);
    if (state.error) main.append(box("warn", state.unsent ? "Nothing was sent" : "That did not work", state.error, ...(state.stale ? [press("Load again", "trains-btn", () => void load().then(() => { if (!state.error && JSON.stringify(state.draft) !== JSON.stringify(state.saved)) void save(); }))] : [])));
    if (state.beside) main.append(box("warn", "Two versions", "What you typed here was also changed elsewhere, or had been sent. Both are kept: delete what you do not need.", press("All right", "trains-btn", () => { state.beside = false; draw(); })));
    if (state.sent) main.append(sentBox(state.sent));
    if (look.state !== "open") main.append(box("warn", `This ${terms.long} is ${look.state}`, draft.notes.length ? "Your comments are kept here, and can no longer be sent." : "There is nothing left to review."));
    else if (other()) main.append(otherBox());
    else if (moved()) main.append(movedBox());
    else if (draft.sending) main.append(partlyBox());
    const loose = moved() ? [] : draft.notes.filter((note) => note.line === null);
    if (loose.length) main.append(el("h3", "section-label", `${countOf(loose.length, "comment")} without ${loose.length === 1 ? "its" : "their"} line`), ...loose.map((note) => noteCard(note, true)));
    main.append(...look.files.map(fileBox));
    if (look.truncated) main.append(el("div", "rv-why", `${words(host).name} did not send every file. Open it there to see the rest.`));
    if (look.state === "open" && !moved() && !other()) { drawSend(); main.append(sendBox); }
    page.append(side, main);
    root.replaceChildren(page);
    if (focused && field.isConnected) { field.focus({ preventScroll: true }); field.setSelectionRange(from, to); }
  }

  function otherBox() {
    const { draft, look } = state, them = `@${draft.account}`, me = `@${look.account}`;
    return draft.sending ? box("warn", `Written as ${them}`, `${computer} is signed in as ${me} now, and a part of this review may have gone out as ${them}. Sign in as ${them} to send the rest.`, dropRow())
      : box("warn", `Written as ${them}`, `${computer} is signed in as ${me} now. Nothing was sent, and what you wrote is kept.`, press(`Go on as ${me}`, "rv-go", () => void save({ account: look.account })), dropRow());
  }
  function movedBox() {
    const notes = state.draft.notes.filter((note) => !note.sent).length, text = el("p"), code = (sha) => el("code", "", short(sha));
    text.append("You reviewed ", code(moved()), ". The branch is at ", code(state.look.headSha), " now.");
    return box("warn", "The branch changed", text, notes ? `${notes === 1 ? "Your comment is" : notes === 2 ? "Both comments are" : `All ${notes} comments are`} kept. Check ${notes === 1 ? "its line" : "their lines"} on the new commit before sending.` : "What you wrote is kept.",
      press("Review new changes", "rv-go", () => void save({ headSha: state.look.headSha })));
  }
  function partlyBox() {
    const all = state.draft.notes, sent = all.filter((note) => note.sent).length;
    return box("warn", all.length ? `${sent} of ${countOf(all.length, "comment")} ${sent === 1 ? "was" : "were"} sent` : "The review was not sent", ...(state.partly ? [state.partly] : []),
      ...(state.draft.sending.said ? [`Sent already: “${state.draft.sending.said}”`] : []),
      "The rest is kept here. Before it is sent, the request is read again, so nothing goes out twice.");
  }
  function sentBox(sent) {
    const said = { comment: "Commented", approve: "Approved", changes: "Requested changes" }[sent.verdict];
    return box("", `Review sent to @${sent.author}`, `${said} · ${short(sent.headSha)}`, ...(sent.body ? [sent.body] : []), ...sent.notes.map((note) => { const p = el("p"); p.append(el("code", "", `${note.path}${note.line ? `:${note.line}` : ""}`), el("div", "rv-note-text", note.body)); return p; }));
  }

  // A comment still in its field is kept too: leaving is no reason to lose what was typed.
  const typed = () => !!state.edit?.text.trim() && state.edit.text.trim() !== state.draft.notes.find((note) => note.id === state.edit.id)?.body;
  async function close() {
    let kept = true;
    if (typed()) { keep(); kept = await saving; }
    else if (bodyTimer) kept = await save();
    if (!kept && !gone) return; // the page says why; a second press leaves

    onClose();
  }
  void load();
  return { place, destroy() { if (typed()) keep(); else if (bodyTimer) void save(); gone = true; clearTimeout(bodyTimer); root.remove(); } };
}
const CSS_escape = (text) => globalThis.CSS?.escape ? globalThis.CSS.escape(text) : text.replace(/["\\]/g, "\\$&");
