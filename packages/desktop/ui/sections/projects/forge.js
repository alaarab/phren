import { words } from "../../git-words.js";
// The Projects page's Code block: the checkout's host, branch and open pull
// requests with checks and the token connect.
import { el } from "../../dom.js";
import { hookGet } from "../../api.js";
import { hostMark } from "../../changes.js";
import { capitalize, checksWord, fixItPrompt, hostTerms, tokenPage } from "../../git-review.js";
import { openLaunchSheet } from "../../shell/launch.js";
import { belongsTo, releaseSource } from "../../shell/repository.js";
import { store } from "../../shell/store.js";
import { freshProjectGit, rememberProjectGit } from "../../shell/project-pulls.js";
import { age } from "./data.js";

// Open pull requests shown on a project before "N more on <host>".
const FORGE_PULLS = 8;

export function pullRow(pull, terms) {
  const row = el("button", "pj-row");
  const main = el("div", "pj-row-main");
  main.append(el("span", "pj-row-title", `${terms.ref}${pull.number} ${pull.title || ""}`));
  const sub = el("span", "pj-row-sub");
  sub.textContent = [pull.draft ? "Draft" : "", pull.head || "", pull.author ? `@${pull.author}` : ""].filter(Boolean).join(" \u00b7 ");
  main.append(sub);
  const meta = el("span", "pj-row-meta");
  const pill = checksPill(pull.checks);
  if (pill) meta.append(pill);
  const when = age(pull.updated);
  if (when) meta.append(el("span", "", when));
  row.append(main, meta);
  row.title = pull.url || "";
  row.addEventListener("click", () => { if (pull.url) window.open(pull.url, "_blank", "noopener"); });
  return row;
}

/** "Fix it" on the checkout's own pull request: a new agent on its branch with the failing checks. */
function fixFor(source, { host, branch, current: pull, pulls }) {
  if (!branch || pull?.number == null || !belongsTo(source, pull)) return null;
  const listed = pulls?.find((row) => row.number === pull.number);
  if (listed && !belongsTo(source, listed)) return null;
  const { ref } = hostTerms(host);
  const failing = (pull.checkRuns || []).filter((run) => run.state === "failing");
  return Object.freeze({
    source, title: `Fix ${ref}${pull.number}`, headSha: pull.headSha ?? listed?.headSha,
    prompt: fixItPrompt({ ref, number: pull.number, title: pull.title, head: branch, url: pull.url || listed?.url,
      failing: failing.length ? failing : [{ name: "checks", url: pull.pipeline?.url }] }),
  });
}

export function fixButton(shown, { source, title, prompt }) {
  const fix = el("button", "pj-btn pj-fixit", "Fix it");
  fix.title = "Start a new agent on this branch with the failing checks";
  fix.addEventListener("click", shown.action(() => {
    if (fix.isConnected) openLaunchSheet({ project: source.project, computer: source.computer, store: source.store, title, label: title, prompt });
  }));
  return fix;
}

export function checksPill(checks) {
  if (!["passing", "failing", "pending"].includes(checks)) return "";
  return el("span", `pj-checks ${checks}`, checksWord(checks));
}

export function createForge(ctx) {
  const { state, openHostConnect } = ctx;
  const renderDetail = () => ctx.renderDetail();

  /** The project's host, branch and open pull requests with checks, from its
   *  checkout on that computer. A Hook without the route hides the block. */
  async function loadForge({ force = false } = {}) {
    const detail = state.detail;
    const at = ctx.shown.hold(); // the page may be opened again meanwhile: the same place is still shown
    const project = ctx.copyAt(detail);
    if (!project || project.forge?.loading) return;
    // The Hook takes a name for the first store that has it: this one has no checkout of its own there.
    if (project.shadowed) { project.forge = { missing: true }; return; }
    // What is already on screen stays there while it is read again.
    project.forge = { ...project.forge, loading: true };
    renderDetail();
    try {
      // Home's Pull requests card reads the same route: an answer under two minutes old is shared, Refresh asks again.
      const shared = force ? null : freshProjectGit(detail.computer, project.name);
      const [data, capabilities] = await Promise.all([
        shared ?? hookGet(detail.computer, `/v1/projects/${encodeURIComponent(project.name)}/git`),
        store.capabilities(detail.computer),
      ]);
      if (!shared) rememberProjectGit(detail.computer, project.name, data);
      const source = releaseSource(at, data);
      project.forge = { data, source, gitAccounts: !!capabilities.gitAccounts, fix: source && fixFor(source, data), projectHostToken: capabilities.projectHostToken === true };
    } catch (err) {
      const code = err?.body?.code;
      if (code === "no-checkout") project.forge = { missing: true };
      else if (err?.status === 404) project.forge = { hidden: true };
      else project.forge = { error: err?.message ?? String(err) };
    }
    if (at.here()) renderDetail();
  }



  function forgeBlock(project) {
    const forge = project.forge;
    if (!forge || forge.hidden) return null;
    const block = el("section", "pj-block pj-forge");
    const head = el("div", "pj-block-head");
    const res = forge.data;
    const host = res?.host;
    const label = el("h2", "section-label", "Code");
    if (host?.kind && !forge.gitAccounts) label.append(hostMark(host.kind, 14), el("span", "pj-forge-host", host.domain && host.domain !== words(host).publicDomain ? `${host.name} · ${host.domain}` : host.name));
    head.append(label, el("span", "pj-spacer"));
    if (host?.webUrl) {
      const open = el("button", "pj-btn", `Open on ${host.name} \u2197`);
      open.addEventListener("click", () => window.open(host.webUrl, "_blank", "noopener"));
      head.append(open);
    }
    const refresh = el("button", "pj-btn", "Refresh");
    refresh.disabled = !!forge.loading;
    refresh.addEventListener("click", () => loadForge({ force: true }));
    head.append(refresh);
    block.append(head);
    const list = el("div", "pj-list");
    block.append(list);
    if (forge.loading && !res && !forge.missing && !forge.error) { list.append(el("div", "pj-empty slim", "Reading the checkout\u2026")); return block; }
    if (forge.missing) { list.append(el("div", "pj-empty slim", "No checkout of this project on this computer.")); return block; }
    if (forge.error) { list.append(el("div", "pj-empty slim danger", forge.error)); return block; }
    const terms = hostTerms(host);
    const branch = el("div", "pj-forge-branch");
    branch.append(el("span", "pj-chip pj-mono", res.branch || "detached"));
    if (res.current) branch.append(el("span", "pj-row-sub", `${terms.ref}${res.current.number} ${res.current.state === "OPEN" || !res.current.state ? "open" : String(res.current.state).toLowerCase()}`), checksPill(res.current.checks));
    if (res.current?.checks === "failing" && forge.fix) branch.append(el("span", "pj-spacer"), fixButton(ctx.shown, forge.fix));
    list.append(branch);
    if (res.available === false) {
      if (forge.gitAccounts && res.reason === "auth") {
        const connect = el("button", "pj-btn primary", "Sign in to " + words(host).name);
        connect.onclick = ctx.shown.action(() => {
          if (!connect.isConnected) return;
          project.forge.dismissed = false;
          state.tab = "pulls";
          ctx.render();
        });
        list.append(connect);
        return block;
      }
      if (!forge.gitAccounts && res.reason === "auth" && forge.projectHostToken && res.directory && tokenPage(host)) {
        const connect = el("button", "pj-btn primary", "Connect");
        const detail = state.detail;
        connect.addEventListener("click", () => openHostConnect(detail, host, res.directory));
        list.append(connect);
      }
      list.append(el("div", "pj-empty slim", res.message || `${capitalize(words(host).request.plural)} are not available from this computer.`));
      return block;
    }
    const pulls = Array.isArray(res.pulls) ? res.pulls : [];
    if (!pulls.length) { list.append(el("div", "pj-empty slim", `No open ${words(host).request.plural}.`)); return block; }
    for (const pull of pulls.slice(0, FORGE_PULLS)) list.append(pullRow(pull, terms));
    if (pulls.length > FORGE_PULLS) list.append(el("div", "pj-empty slim", `${pulls.length - FORGE_PULLS} more on ${host?.name || "the host"}.`));
    return block;
  }

  return { loadForge, forgeBlock };
}
