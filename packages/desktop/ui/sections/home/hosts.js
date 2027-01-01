import { computers, knownHosts, readAccounts } from "../../git-inventory.js";
import { webUrl } from "../forge/presentation.js";
import { hookGet } from "../../api.js";
import { hostMark } from "../../changes/util.js";
import { el } from "../../dom.js";
import { control } from "../../git-signin.js";
import { words } from "../../git-words.js";
import { store } from "../../shell/store.js";
import { age, rowCache, rowShell, setText } from "./rows.js";

// One selection for all three lists. Domains distinguish two servers
// running the same software. An older computer doesn't opt into this UI.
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
  function update(reads) {
    const next = knownHosts();
    for (const { computer, data } of reads) {
      if (store.can(computer, "gitAccounts") && data.host?.kind) next.set(data.host.domain, data.host);
    }
    for (const { domain } of issues) {
      if (!next.has(domain)) next.set(domain, { domain, kind: domain === "github.com" ? "github" : domain === "gitlab.com" ? "gitlab" : null });
    }
    hosts = next;
    block("pulls").closest?.(".home")?.classList.toggle("git-home", computers().length > 0);
    const key = JSON.stringify([...hosts].map(([domain, host]) => [domain, host.kind]));
    if (key === signature) return;
    signature = key;
    if (hosts.size < 2 || !hosts.has(selected)) selected = "";
    const header = block("pulls").querySelector(".section-label");
    header.querySelector(".host-filter")?.remove();
    if (hosts.size < 2) return;
    const menu = el("details", "host-filter");
    const summary = el("summary", "", "All");
    const options = el("div", "git-options");
    function option(label, domain = "", kind) {
      const button = control(label, () => {
        selected = domain;
        for (const item of options.children) item.setAttribute("aria-pressed", String(item === button));
        menu.open = false;
        summary.focus();
        repaint();
      }, kind);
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
    const rows = issues.filter(include);
    scope.hidden = !rows.length;
    setText(scope.querySelector(".count"), String(rows.length));
    cache.place(scope.querySelector(".home-list"), rows.map(issue => cache.get(issue.url, JSON.stringify([issue, signature]), () => {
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
  async function load(names, force = false) {
    const online = computers().filter(name => names.includes(name));
    const key = JSON.stringify(online);
    if (!force && last === key && Date.now() < expires) return;
    last = key;
    expires = Date.now() + 300000;
    const mine = ++generation;
    const inventory = Promise.all(online.map(name => readAccounts(name, force))).then(() => {
      if (mine === generation) repaint();
    });
    const results = await Promise.all(online.filter(name => store.can(name, "issues")).map(async computer => {
      const data = await hookGet(computer, "/v1/issues", { state: "open", limit: 20 }).catch(() => null);
      return (data?.issues ?? []).flatMap(issue => {
        if (!webUrl(issue.url)) return [];
        const url = new URL(issue.url);
        return [{ ...issue, computer, domain: url.host }];
      });
    }));
    await inventory;
    if (mine !== generation) return;
    issues = [...new Map(results.flat().map(issue => [issue.url, issue])).values()].sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    repaint();
  }
  return {
    update, include, mark, load, renderIssues,
    get mixed() { return hosts.size > 1; },
    get single() { return hosts.size === 1 ? hosts.values().next().value : null; },
  };
}
