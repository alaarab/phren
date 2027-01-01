import { webUrl } from "../forge/presentation.js";
import { hookGet } from "../../api.js";
import { hostMark } from "../../changes/util.js";
import { el } from "../../dom.js";
import { words } from "../../git-words.js";
import { store } from "../../shell/store.js";
import { age, rowCache, rowShell, setText } from "./rows.js";

// One selection for all three lists. Domains distinguish two servers
// running the same software.
export function homeHosts(block, repaint) {
  let selected = "";
  let hosts = new Map();
  let signature = "[]";
  let issues = [];
  let generation = 0;
  let last = "";
  let expires = 0;
  const cache = rowCache();
  const include = host => !selected || host?.domain === selected;
  const mark = (node, host) => {
    if (hosts.size < 2 || !host) return;
    const icon = hostMark(host.kind, 17);
    icon.title = host.domain;
    icon.setAttribute("role", "img");
    icon.setAttribute("aria-label", host.domain);
    node.prepend(icon);
  };
  function update(reads, checks, loading) {
    const next = new Map();
    for (const host of [...reads.map(row => row.data.host), ...checks.map(row => row.host)]) {
      if (host?.domain && host.kind) next.set(host.domain, host);
    }
    hosts = next;
    const online = [...new Set(reads.filter(row => row.data.host?.kind && store.can(row.computer, "issues")).map(row => row.computer))];
    // Never start an issue scan for a GitHub-only workspace.
    const key = JSON.stringify([...hosts].map(([domain, host]) => [domain, host.kind]));
    const scope = JSON.stringify(reads.map(({computer, project, directory, data}) => [computer, project, directory, data.host?.webUrl]));
    if (!loading) void load(hosts.size > 1 || [...hosts.values()].some(h => h.kind !== "github") ? online : [], scope);
    if (key === signature) return;
    signature = key;
    if (hosts.size < 2 || !hosts.has(selected)) selected = "";
    const header = block("filter");
    header.querySelector(".host-filter")?.remove();
    if (hosts.size < 2) return;
    const menu = el("details", "host-filter");
    const summary = el("summary", "", "All");
    const options = el("div", "git-options");
    function option(label, domain = "", kind) {
      const button = el("button", "", label);
      if (kind) button.prepend(hostMark(kind, 17));
      if (selected === domain) summary.textContent = label;
      button.onclick = () => {
        summary.textContent = label;
        selected = domain;
        for (const item of options.children) item.setAttribute("aria-pressed", String(item === button));
        menu.open = false;
        summary.focus();
        repaint();
      };
      button.setAttribute("aria-pressed", String(selected === domain));
      options.append(button);
    }
    option("All");
    for (const [domain, host] of hosts) {
      const info = words(host);
      option(host.kind && info.publicDomain === domain ? info.name : domain, domain, host.kind);
    }
    menu.onkeydown = e => { if (e.key === "Escape") { menu.open = false; summary.focus(); } };
    menu.onfocusout = e => { if (!menu.contains(e.relatedTarget)) menu.open = false; };
    menu.append(summary, options);
    header.append(menu);
  }
  function renderIssues() {
    const scope = block("issues");
    const rows = issues.filter(issue => hosts.has(issue.domain) && include(issue));
    if (scope.hidden !== !rows.length) scope.hidden = !rows.length;
    setText(scope.querySelector(".count"), String(rows.length));
    cache.place(scope.querySelector(".home-list"), rows.map(issue => cache.get(issue.url, JSON.stringify([issue, signature, age(issue.updatedAt)]), () => {
      const { button, title } = rowShell({});
      mark(button, hosts.get(issue.domain));
      title.textContent = "#" + issue.number + " " + issue.title;
      const meta = el("span", "home-row-meta");
      meta.append(el("span", "home-project", issue.repo.split("/").at(-1)), el("span", "home-age", age(issue.updatedAt)));
      button.append(meta);
      button.onclick = () => { if (button.isConnected) window.open(issue.url, "_blank", "noopener,noreferrer"); };
      return button;
    })));
  }
  async function load(online, scope) {
    const key = JSON.stringify([online, scope]);
    if (last === key && Date.now() < expires) return;
    if (last !== key) issues = [];
    last = key;
    expires = Date.now() + 300000;
    const mine = ++generation;
    if (!online.length) return;
    let failed = false;
    const results = await Promise.all(online.map(async computer => {
      const data = await hookGet(computer, "/v1/issues", { state: "open", limit: 20 }).catch(() => null);
      // A computer that did not answer keeps its rows and is asked again soon.
      if (!data) { failed = true; return issues.filter(issue => issue.computer === computer); }
      return (Array.isArray(data?.issues) ? data.issues : []).flatMap(issue => {
        if (typeof issue?.repo !== "string" || !webUrl(issue.url)) return [];
        const url = new URL(issue.url);
        return [{ ...issue, computer, domain: url.host }];
      });
    }));
    if (mine !== generation) return;
    if (failed) expires = Math.min(expires, Date.now() + 30000);
    issues = [...new Map(results.flat().map(issue => [issue.url, issue])).values()].sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    repaint();
  }
  return {
    update, include, mark, renderIssues,
    invalidate() { expires = 0; },
    get mixed() { return hosts.size > 1; },
    get single() { return hosts.size === 1 ? hosts.values().next().value : null; },
  };
}
