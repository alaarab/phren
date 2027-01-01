// The two answers under an agent's Result: "Looks good" and "Send back…", with
// the next finished job beside them. Asked from the moment a finished session
// is opened until it is answered or works again (looking at a chat already
// tells the Hook it was seen, which must not take the question away).
import { checked, tellSeen, turnKey, waitingWork } from "./checked.js";
import { projectOf, sessionKind, store } from "./store.js";

const rowKey = (row) => `${row.computer}/${row.child.id}`;
const titleOf = (child) => child.title || child.label || projectOf(child);

/**
 * `sendBack()` puts the cursor in the chat; `openSession(computer, child)` opens the next one.
 * @returns {{ el: HTMLElement, sync(session: {computer:string, child:object}|null, visible: boolean): void }}
 */
export function createResultAnswer({ sendBack, openSession }) {
  const el = document.createElement("div");
  el.className = "bench-answer";
  el.hidden = true;
  const asked = new Map(); // session -> the keys that are answered with it
  let session = null;
  let visible = false;
  let drawn = "";

  const same = (item, row) => item.computer === row.computer && item.target?.session
    && item.target.session === row.child.target?.session && item.target.pane === row.child.target?.pane;

  function note(row) {
    const key = rowKey(row);
    const kind = sessionKind(row.child);
    if (kind === "working" || kind === "needs") { asked.delete(key); return; }
    const keys = waitingWork.items.filter((item) => same(item, row)).map((item) => item.key);
    if (kind === "done") keys.push(turnKey(row));
    const open = keys.filter((id) => !checked.has(id));
    if (open.length) asked.set(key, [...new Set([...(asked.get(key) ?? []), ...open])]);
  }

  function nextDone(row) {
    return store.sessions().find((other) => rowKey(other) !== rowKey(row) && sessionKind(other.child) === "done" && !checked.has(turnKey(other)));
  }

  function button(text, cls, run) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = text;
    b.addEventListener("click", run);
    return b;
  }

  function draw() {
    const row = session && (store.find(session.computer, session.child.id) ?? session);
    if (row) note(row);
    const keys = row && asked.get(rowKey(row));
    if (!visible || !keys) { if (!el.hidden) el.hidden = true; drawn = ""; return; }
    const answered = keys.every((id) => checked.has(id));
    const next = nextDone(row);
    const sig = JSON.stringify([rowKey(row), keys, answered, next && [rowKey(next), titleOf(next.child)]]);
    el.hidden = false;
    if (sig === drawn) return;
    drawn = sig;
    el.replaceChildren();
    if (answered) {
      const done = document.createElement("span");
      done.className = "bench-answer-done";
      done.textContent = "Checked";
      el.append(done);
    } else {
      el.append(
        button("Looks good", "home-act good", () => { const now = store.find(row.computer, row.child.id) ?? row; tellSeen(now); checked.add(...keys); }),
        button("Send back\u2026", "home-act", () => sendBack()),
      );
    }
    if (next) {
      const go = button(`next: ${titleOf(next.child)}`, "bench-answer-next", () => openSession(next.computer, next.child));
      go.title = `Open the next finished job: ${titleOf(next.child)}`;
      el.append(go);
    }
  }
  checked.subscribe(draw);
  waitingWork.subscribe(draw);

  return { el, sync(next, show) { session = next; visible = show; draw(); } };
}
