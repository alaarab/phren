// Color for code in the chat: a command and its output on a tool card, fenced code in a reply.
// Same token kinds and colors as the phone (CodeHighlighting.swift). Text is only split into
// spans, never changed, so copying and find in chat see what was there.
import { el as h } from "../dom.js";

const words = (text) => new Set(text.split(" "));
const C_LIKE = words("abstract as async await break case catch class const continue default delete do else enum export extends false final finally fn for from func function guard if impl implements import in init instanceof interface internal is let match mod module mut namespace new nil null of package private protected protocol pub public readonly return self static struct super switch this throw throws trait true try type typeof undefined unsafe use using var void where while yield");
const PYTHON = words("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self");
const SHELL = words("if then elif else fi for while until do done case esac in function select time");
const DATA = words("true false null yes no on off");

const NUMBER = String.raw`\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?)\b`;
const QUOTED = String.raw`"(?:\\[\s\S]|[^"\\])*"?|'(?:\\[\s\S]|[^'\\\n])*'?`;
// Groups: 1 comment, 2 string, 3 number, 4 word.
const code = (comment, string = QUOTED) => new RegExp(`(${comment})|(${string})|(${NUMBER})|([A-Za-z_$][\\w$]*)`, "g");
const FAMILIES = {
  c: { scan: code(String.raw`\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)`, `${QUOTED}|\`(?:\\\\[\\s\\S]|[^\`\\\\])*\`?`), keywords: C_LIKE },
  python: { scan: code("#[^\\n]*", String.raw`"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|${QUOTED}`), keywords: PYTHON },
  data: { scan: code("(?<![^\\s])#[^\\n]*"), keywords: DATA },
};
const LANGUAGES = {};
for (const [family, names] of Object.entries({
  c: "js mjs cjs jsx ts tsx mts javascript typescript swift kt kotlin java rs rust go c h cc cpp hpp cs csharp php scala dart css scss wgsl glsl koob",
  python: "py python rb ruby", data: "json jsonc json5 yaml yml toml ini conf", shell: "sh bash zsh shell console fish", diff: "diff patch",
})) for (const name of names.split(" ")) LANGUAGES[name] = family;

/** The color family of a language name or file extension; "" when its text stays plain. */
export const familyOf = (name) => LANGUAGES[String(name ?? "").toLowerCase()] ?? "";

/** @returns {{ kind: string, text: string }[]} `text` in pieces; joined they are `text` again */
export function tokens(text, family) {
  if (family === "shell") return shellTokens(text);
  if (family === "diff") {
    return text.split(/(?<=\n)/).map((line) => ({ text: line,
      kind: /^(\+\+\+|---|diff |index )/.test(line) ? "comment" : line[0] === "+" ? "attribute" : line[0] === "-" ? "keyword" : line.startsWith("@@") ? "function" : "" }));
  }
  const rules = FAMILIES[family];
  if (!rules) return [{ kind: "", text }];
  const out = [];
  let end = 0;
  for (const match of text.matchAll(rules.scan)) {
    const [whole, comment, string, number, word] = match;
    const after = match.index + whole.length;
    const kind = comment ? "comment" : string ? (family === "data" && /^\s*:/.test(text.slice(after, after + 8)) ? "attribute" : "string")
      : number ? "number" : !word ? "" : rules.keywords.has(word) ? "keyword"
      : text[after] === "(" ? "function" : family === "c" && /^[A-Z][a-z]/.test(word) ? "type" : "";
    if (!kind) continue;
    if (match.index > end) out.push({ kind: "", text: text.slice(end, match.index) });
    out.push({ kind, text: whole });
    end = after;
  }
  if (end < text.length) out.push({ kind: "", text: text.slice(end) });
  return out;
}

// 1 comment, 2 heredoc, 3 string, 4 variable, 5 operator, 6 word, 7 space.
const SHELL_SCAN = /((?<![^\s;(&|])#[^\n]*)|(<<-?\s*(['"]?)(\w+)\3[^\n]*(?:\n[\s\S]*?(?:\n[\t ]*\4(?=\n|$)|$))?)|("(?:\\[\s\S]|[^"\\])*"?|'[^']*'?)|(\$\{[^}]*\}?|\$\w+|\$[?!#@*$])|(;;|&&|\|\||\$\(|[0-9]?>>?&?[0-9-]?|[;|&()<`\n])|((?:\\[\s\S]|[^\s;|&()<>`"'$\\])+|[\\$])|([^\S\n]+)/g;

// What a heredoc holds goes to the program before it: a shell, Python, or a file with a name.
function heredocFamily(before) {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const named = /[\w./~-]+\.([A-Za-z]{1,10})(?=\s|$)(?!.*\.[A-Za-z]{1,10}(?:\s|$))/.exec(line);
  return /\b(ba|z)?sh\b/.test(line) ? "shell" : /\bpython[\d.]*\b/.test(line) ? "python" : /\bnode\b/.test(line) ? "c" : named ? familyOf(named[1]) : "";
}

// A heredoc inside heredocs deeper than this is one string: each level reads its text again.
const DEEPEST = 3;
function heredocTokens(whole, before, level) {
  if (level >= DEEPEST) return [{ kind: "string", text: whole }];
  const [open] = /^<<-?\s*(['"]?)\w+\1/.exec(whole);
  const first = whole.indexOf("\n"), family = heredocFamily(before);
  const line = { kind: "punctuation", text: open };
  if (first < 0) return [line, ...(whole.length > open.length ? shellTokens(whole.slice(open.length), false, level + 1) : [])];
  const last = whole.lastIndexOf("\n");
  const closed = last > first && /^[\t ]*\w+$/.test(whole.slice(last + 1)) && whole.slice(last + 1).trim() === open.replace(/^<<-?\s*|['"]/g, "");
  const body = whole.slice(first + 1, closed ? last : undefined);
  return [line, ...shellTokens(whole.slice(open.length, first), false, level + 1), { kind: "", text: "\n", step: true },
    ...(family === "shell" ? shellTokens(body, true, level + 1) : family ? tokens(body, family) : body ? [{ kind: "string", text: body }] : []),
    ...(closed ? [{ kind: "", text: "\n", step: true }, { kind: "punctuation", text: whole.slice(last + 1) }] : [])];
}

// `step`: a break between two steps; `depth`: +1 opens a bracket or loop, -1 closes one.
function shellTokens(text, command = true, level = 0) { // command: the next word is a command's name
  const out = [];
  for (const match of text.matchAll(SHELL_SCAN)) {
    const [whole, comment, heredoc, , , string, variable, operator, word] = match;
    let kind = "";
    if (comment) kind = "comment";
    else if (heredoc) { out.push(...heredocTokens(whole, text.slice(Math.max(0, match.index - 400), match.index), level)); command = false; continue; }
    else if (string) { kind = "string"; command = false; }
    else if (variable) { kind = "type"; command = false; }
    else if (operator) { kind = "punctuation"; if (!/[<>]/.test(operator) && operator !== ")") command = true; }
    else if (word) {
      if (SHELL.has(word) && (command || word === "in")) { kind = "keyword"; command = word !== "for" && word !== "case" && word !== "in"; }
      else if (command && /^\w+=/.test(word)) kind = "type";
      else if (command) { kind = "function"; command = false; }
      else if (/^--?[A-Za-z]/.test(word)) kind = "attribute";
      else if (/^~?\.{0,2}\/|\w\/\w/.test(word)) kind = "number";
    }
    const token = { kind, text: whole };
    if (operator && [";", "&&", "||", "\n"].includes(whole)) token.step = true;
    if (operator === "(" || operator === "$(" || (kind === "keyword" && OPENS.has(word))) token.depth = 1;
    if (operator === ")" || (kind === "keyword" && CLOSES.has(word))) token.depth = -1;
    out.push(token);
  }
  return out;
}

const OPENS = new Set(["if", "for", "while", "until", "case", "select"]);
const CLOSES = new Set(["fi", "done", "esac"]);

/** A command's steps, one line each: split after `;`, `&&`, `||` and line ends that stand outside quotes, brackets and loops. */
export function commandSteps(text) {
  const steps = [[]];
  let depth = 0;
  for (const token of shellTokens(text)) {
    const own = steps.at(-1);
    if (!own.length && !token.text.trim()) continue; // the break itself shows here
    own.push(token);
    depth = Math.max(0, depth + (token.depth ?? 0));
    if (token.step && depth === 0) steps.push([]);
  }
  return steps.filter((step) => step.length);
}

function paint(into, pieces) {
  for (const { kind, text } of pieces) into.append(kind ? h("span", `cc-${kind}`, text) : document.createTextNode(text));
}

/** Put `text` into `el`, colored as `family`. */
export function colorInto(el, text, family) {
  el.replaceChildren();
  paint(el, tokens(text, family));
}

/** Put a shell command into `el`, one step per line. */
export function commandInto(el, text) {
  el.replaceChildren();
  for (const step of commandSteps(text)) {
    const line = h("div", "cc-step");
    paint(line, step.at(-1).text === "\n" ? step.slice(0, -1) : step);
    el.append(line);
  }
}

/** What a command's output is written in: a diff or JSON by its look, else the one kind of file the command names. */
export function outputFamily(output, command = "", path = "") {
  const byPath = familyOf(path.split(".").pop());
  if (byPath) return byPath;
  if (/^(diff --git |@@ -\d|--- \S+\n\+\+\+ )/m.test(output)) return "diff";
  if (/^\s*[[{][\s\S]*[\]}]\s*$/.test(output) && /"\s*:|^\s*\[/.test(output)) return "data";
  if (!/\b(cat|sed|head|tail|git show|bat|grep|rg)\b/.test(command)) return "";
  const named = new Set([...command.matchAll(/[\w/*]\.([A-Za-z]{1,10})\b/g)].map((match) => familyOf(match[1])).filter(Boolean));
  return named.size === 1 ? [...named][0] : "";
}
