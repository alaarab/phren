// What phren's prompt hook handed the agent, in words a person reads: the raw
// block carries tags, ids and bookkeeping comments meant for the agent only.

const HEAD = /^(?:\[([^\]]+)\]\s*(?:\([^)]*\))?\s*)?((?:fb|mem|fid):\S+)?\s*$/;

/** The project a note came from: `[phren/FINDINGS.md]` and `fb:phren/api.md:1a2b` are both phren's. */
function projectOf(file, id) {
  const from = file || (id || "").replace(/^(?:fb|mem):/, "");
  return from.includes("/") ? from.split("/", 1)[0] : "";
}

/** @returns {{ project: string, text: string }[]} the notes inside a `<phren-context>` block, in order */
export function phrenNotes(raw) {
  const text = String(raw ?? "");
  const open = text.indexOf("<phren-context>");
  if (open < 0) return [];
  const start = open + "<phren-context>".length;
  const close = text.indexOf("</phren-context>", start);
  const inner = text.slice(start, close < 0 ? undefined : close)
    .replace(/<!--[\s\S]*?(?:-->|…(?=\n|$)|$)/g, ""); // a note cut short ends inside its comment
  const notes = [];
  let note = null;
  for (const line of inner.split("\n")) {
    const head = line.trim() ? HEAD.exec(line.trim()) : null;
    if (head && (head[1] || head[2])) {
      note = { project: projectOf(head[1], head[2]), lines: [] };
      notes.push(note);
    } else if (line.trim() && !/^\s*◆/.test(line)) {
      if (!note) { note = { project: "", lines: [] }; notes.push(note); }
      note.lines.push(line.replace(/\s+$/, ""));
    }
  }
  return notes.map(({ project, lines }) => ({ project, text: lines.join("\n").replace(/^- /, "") })).filter((n) => n.text);
}

/** The row's one line: how much was handed over, never the tag itself. */
export function phrenNotesTitle(notes) {
  if (!notes.length) return "Phren gave the agent notes";
  return `Phren gave the agent ${notes.length} ${notes.length === 1 ? "note" : "notes"}`;
}
