import { hookPost } from '../api.js';
import { fingerprint } from './review.js';
export function excerpt(text) {
  let lines = text.replace(/\r\n/g, '\n').split('\n'), hidden = 0;
  const match = /^… (\d+) more lines$/.exec(lines.at(-1));
  if (lines.length > 1 && match) { hidden = Number(match[1]); lines.pop(); }
  while (lines.length > 1 && !lines[0].trim()) lines.shift();
  while (lines.length > 1 && !lines.at(-1).trim()) lines.pop();
  const indent = Math.min(...lines.filter(l => l.trim()).map(l => /^[ \t]*/.exec(l)[0].length), Infinity);
  const shown = lines.slice(0, 12).map(l => {
    const body = l.slice(Math.min(indent, /^[ \t]*/.exec(l)[0].length));
    const chars = [...new Intl.Segmenter(undefined,{granularity:'grapheme'}).segment(body)].map(s => s.segment);
    return chars.length > 200 ? chars.slice(0, 200).join('') + '…' : body;
  });
  const more = Math.max(0, lines.length - 12) + hidden;
  if (more) shown.push(`… ${more} more lines`);
  return shown.join('\n').replace(/^\n+|\n+$/g, '');
}
const LANG = { ts:'ts',tsx:'tsx',js:'js',jsx:'jsx',mjs:'js',swift:'swift',kt:'kotlin',py:'python',rb:'ruby',go:'go',rs:'rust',java:'java',c:'c',h:'c',m:'objc',cpp:'cpp',cs:'csharp',sh:'sh',zsh:'sh',bash:'sh',json:'json',yml:'yaml',yaml:'yaml',toml:'toml',md:'markdown',sql:'sql',html:'html',css:'css',php:'php',dart:'dart',lua:'lua' };
/** One prompt for every comment. A comment that names where it was written (a
 * commit, the last turn) stands under that heading; the phone sends none. */
export function formatNotes(notes) {
  if (!notes.length) return '';
  const order = [...new Set(notes.map(n => n.scope))];
  const ordered = [...notes].sort((a,b) => order.indexOf(a.scope) - order.indexOf(b.scope)
    || (a.path < b.path ? -1 : a.path > b.path ? 1 : a.startLine - b.startLine));
  return [ordered.length === 1 ? 'A note on the code:' : 'Notes on the code:', ...ordered.map((n,i) => {
    const range = n.startLine === n.endLine ? n.startLine : `${n.startLine}-${n.endLine}`;
    const parts = [`${ordered.length > 1 ? `${i+1}. ` : ''}\`${n.path}:${range} (${n.diff.side} side)\``, `checkout: ${n.diff.checkout || 'unknown'}`, `patch: ${n.diff.fingerprint}`];
    const code = excerpt(n.excerpt);
    const fence = '`'.repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map(m => m[0].length + 1)));
    if (code) parts.push(`${fence}${n.language || ''}\n${code}\n${fence}`);
    if (n.note.trim()) parts.push(n.note.trim());
    if (n.scope && n.scope !== ordered[i-1]?.scope) parts.unshift(`${n.scope}\n`);
    return parts.join('\n');
  })].join('\n\n');
}
/** The drafts that belong under this line: same place, same choice, and the line still says the same. */
export function noteAt(notes, { path, line, scope }) {
  return notes.filter(n => n.path === path && n.startLine === (n.diff.side === 'old' ? line.oldLine : line.newLine)
    && (!n.scope || n.scope === scope) && n.excerpt === excerpt(line.text || ''));
}
// Shared by inline patches and centre diff tabs; never writes to the composer.
const drafts = new Map();
export function changeDraftKey(kind, computer, target, worktree, repository) {
  const binding = Object.keys(target || {}).sort().map(key => [key, target[key]]);
  return 'phren.changes.' + kind + '.' + JSON.stringify([computer, binding, worktree, repository]);
}

export function noteDraft(computer, target, worktree, repository) {
  const key = changeDraftKey('notes', computer, target, worktree, repository);
  if (drafts.has(key)) return drafts.get(key);
  const listeners = new Set();
  let stored;
  try { stored = JSON.parse(localStorage.getItem(key) || 'null'); } catch { /* storage unavailable */ }
  // Keep the open form separate: Cancel must still restore the last saved note.
  let editing = stored?.editing;
  function persist() {
    try {
      if (!draft.notes.length && !editing) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify({ notes: draft.notes, delivery: draft.delivery, editing }));
    } catch { /* keep the in-memory draft */ }
  }
  const draft = { notes: Array.isArray(stored?.notes) ? stored.notes : [], busy: false, error: '', delivery: stored?.delivery || null,
    restore() {
      if (!editing || draft.editor) return;
      const saved = editing.index < 0 ? editing.saved : draft.notes[editing.index];
      if (saved) draft.edit(saved, editing.index < 0, editing.text);
    },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    changed() { draft.delivery = null; persist(); for (const fn of listeners) fn(); },
    async add({path, line, side, text, checkout, patch, scope}) {
      if (draft.busy || draft.editor) return;
      const hash = await fingerprint(patch);
      if (draft.busy || draft.editor) return;
      const saved = {path, startLine:line, endLine:line, excerpt:excerpt(text), note:'',
        language:LANG[path.split('.').at(-1).toLowerCase()], diff:{checkout, fingerprint:hash, side}, scope};
      draft.edit(saved, true);
    },
    edit(saved, adding = false, text = saved.note) {
      if (draft.busy || draft.editor) return;
      const sheet = document.createElement('div'); sheet.className = 'chg-code-note-sheet';
      const card = document.createElement('form'); card.className = 'chg-code-note-card';
      card.setAttribute('role','dialog'); card.setAttribute('aria-modal','true'); card.setAttribute('aria-label','Comment on diff line');
      const label = document.createElement('label'); label.textContent = `Comment on ${saved.path}:${saved.startLine} (${saved.diff.side} side)`;
      const input = document.createElement('textarea'); input.value = text; input.rows = 4; input.setAttribute('aria-label',label.textContent); label.append(input);
      const quote = document.createElement('pre'); quote.textContent = saved.excerpt;
      const save = document.createElement('button'); save.type = 'submit'; save.textContent = 'Save comment';
      const cancel = document.createElement('button'); cancel.type = 'button'; cancel.textContent = 'Cancel';
      const before = document.activeElement;
      const close = () => { editing = null; persist(); draft.editor = null; sheet.remove(); if (before?.isConnected) before.focus({preventScroll:true}); };
      const check = () => { save.disabled = !input.value.trim(); };
      cancel.onclick = close;
      input.oninput = () => {
        editing = { index: adding ? -1 : draft.notes.indexOf(saved), saved: adding ? saved : undefined, text: input.value };
        persist(); check();
      };
      card.onsubmit = e => { e.preventDefault(); if (!input.value.trim()) return; saved.note = input.value; if (adding) draft.notes.push(saved); close(); draft.changed(); };
      card.append(label,quote,cancel,save); sheet.append(card); document.body.append(sheet); draft.editor = sheet;
      sheet.onkeydown = e => {
        if (e.key === 'Escape') { e.preventDefault(); close(); }
        if (e.key === 'Tab') {
          const controls = [input,cancel,...(save.disabled ? [] : [save])];
          const at = controls.indexOf(document.activeElement);
          if (e.shiftKey && at === 0) { e.preventDefault(); controls.at(-1).focus(); }
          else if (!e.shiftKey && at === controls.length-1) { e.preventDefault(); input.focus(); }
        }
      };
      check(); input.focus();
    },
    async send() {
      if (draft.busy || draft.editor || !draft.notes.length) return;
      const text = formatNotes(draft.notes);
      const deliveryId = draft.delivery || crypto.randomUUID();
      draft.delivery = deliveryId; draft.busy = true; draft.error = ''; persist();
      for (const fn of listeners) fn();
      try {
        const res = await hookPost(computer, '/v1/prompt', {target, text, deliveryId});
        if (res.ok === false || res.state === 'failed') throw new Error(res.error || res.reason || 'Could not send notes.');
        draft.notes = []; draft.delivery = null; persist();
      } catch (e) { draft.error = e.message; }
      finally { draft.busy = false; for (const fn of listeners) fn(); }
    },
  };
  drafts.set(key, draft);
  return draft;
}
// The centre diff shows the tray without the Changes pane, so the styles live here.
const NOTES_CSS = `.chg-code-note-sheet{position:fixed;inset:0;z-index:1000;background:var(--shade-45);display:grid;place-items:center;padding:24px}.chg-code-note-card{width:min(560px,100%);max-height:90vh;overflow:auto;background:var(--card);border:1px solid var(--border);border-radius:12px;padding:16px;color:var(--text-2)}.chg-code-note-card textarea{display:block;box-sizing:border-box;width:100%;margin-top:8px;padding:8px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:6px;font:inherit}.chg-code-note-card pre{overflow:auto}.chg-code-note-card button{margin-right:8px;padding:6px 12px;border:1px solid var(--border);border-radius:6px;background:var(--raised);color:var(--text-2)}
.chg-notes-tray{flex:none;max-height:45%;overflow:auto;color:var(--text-2);font-size:12px}.chg-notes-tray:not(:empty){padding:10px 12px 12px;border-top:1px solid var(--border)}
.chg-notes-sum{display:flex;justify-content:space-between;margin-bottom:8px;color:var(--text)}.chg-notes-sum span+span{color:var(--muted)}
.chg-notes-send{display:block;width:100%;border:0;border-radius:8px;padding:9px;background:var(--accent-solid);color:var(--on-accent);font:600 13px system-ui,sans-serif;cursor:pointer}.chg-notes-send:disabled{opacity:.5;cursor:default}
.chg-notes-row{padding:2px 0 8px}.chg-note-card{margin:8px 12px 10px 44px;padding:9px 12px;border:1px solid color-mix(in srgb,var(--accent) 35%,var(--border));border-radius:8px;background:color-mix(in srgb,var(--accent) 9%,var(--card));font:13px/1.45 system-ui,sans-serif;color:var(--text)}
.chg-note-h{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted);overflow-wrap:anywhere}.chg-note-line{flex:1;color:var(--accent)}.chg-note-h .chg-card-more{margin:0;padding:0 6px}.chg-note-text{color:var(--text);white-space:pre-wrap;overflow-wrap:anywhere}
.chg-note-actions{display:flex;gap:12px;margin-top:6px}.chg-note-actions button{border:0;padding:2px 0;background:none;color:var(--accent);font:12px system-ui,sans-serif;cursor:pointer}.chg-note-actions button:disabled{opacity:.5;cursor:default}`;
// Edit and Remove for one draft, wherever it stands.
function noteActions(draft, note) {
  const edit = document.createElement('button'); edit.type = 'button'; edit.textContent = 'Edit comment'; edit.disabled = draft.busy; edit.onclick = () => draft.edit(note);
  const remove = document.createElement('button'); remove.type = 'button'; remove.textContent = 'Remove comment'; remove.disabled = draft.busy;
  remove.onclick = () => { draft.notes.splice(draft.notes.indexOf(note),1); draft.changed(); };
  return [edit,remove];
}
/** A draft under its line of the diff. */
export function noteCard(draft, note, { open, toggle }) {
  const card = document.createElement('div'); card.className = 'chg-note-card';
  const head = document.createElement('div'); head.className = 'chg-note-h';
  const where = document.createElement('span'); where.className = 'chg-note-line'; where.textContent = `Line ${note.startLine}`;
  const state = document.createElement('span'); state.textContent = draft.busy ? 'Sending…' : 'Draft';
  const more = document.createElement('button'); more.type = 'button'; more.className = 'chg-card-more'; more.textContent = '⋯';
  more.setAttribute('aria-label', `More for the comment on line ${note.startLine}`); more.setAttribute('aria-expanded', String(open)); more.onclick = toggle;
  head.append(where,state,more);
  const text = document.createElement('div'); text.className = 'chg-note-text'; text.textContent = note.note;
  card.append(head,text);
  if (open) { const row = document.createElement('div'); row.className = 'chg-note-actions'; row.append(...noteActions(draft,note)); card.append(row); }
  return card;
}
/** What waits to be sent. `placed`: the drafts already standing under their line on screen. */
export function notesTray(draft, placed = []) {
  if (!document.getElementById('changes-notes-style')) {
    const style = document.createElement('style'); style.id = 'changes-notes-style'; style.textContent = NOTES_CSS;
    document.head.append(style);
  }
  draft.restore();
  const tray = document.createElement('div'); tray.className = 'chg-notes-tray';
  if (!draft.notes.length) return tray;
  for (const n of draft.notes) {
    if (placed.includes(n)) continue;
    const row = document.createElement('div'); row.className = 'chg-notes-row';
    const where = document.createElement('div'); where.className = 'chg-note-h';
    where.textContent = [`${n.path}:${n.startLine}`, n.diff.side === 'old' ? 'old side' : '', n.scope].filter(Boolean).join(' · ');
    const text = document.createElement('div'); text.className = 'chg-note-text'; text.textContent = n.note;
    const actions = document.createElement('div'); actions.className = 'chg-note-actions'; actions.append(...noteActions(draft,n));
    row.append(where,text,actions); tray.append(row);
  }
  const sum = document.createElement('div'); sum.className = 'chg-notes-sum';
  const count = document.createElement('span'); count.textContent = `${draft.notes.length} ${draft.notes.length === 1 ? 'comment' : 'comments'}`;
  const one = document.createElement('span'); one.textContent = 'One message'; sum.append(count,one);
  const send = document.createElement('button'); send.type = 'button';
  send.className = 'chg-btn commit chg-notes-send'; send.textContent = draft.busy ? 'Sending…' : 'Send to the agent';
  send.disabled = draft.busy; send.onclick = () => draft.send();
  tray.append(sum,send);
  if (draft.error) { const error = document.createElement('div'); error.setAttribute('role','alert'); error.textContent = draft.error; tray.append(error); }
  return tray;
}
