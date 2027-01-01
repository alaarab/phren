import { accounts, computers, control, PAIR_FIRST, phoneBox, signIn, withPhone } from "../../git-signin.js";
import { words } from "../../git-words.js";
import { hostMark } from "../../changes/util.js";
import { store } from "../../shell/store.js";
import { el, heading, input } from "./ui.js";

const labels = { connected: "Connected", "sign-in-again": "Sign in again", unreachable: "Cannot be reached" };

export function buildAccounts(page) {
  const list = el("div", "git-options");
  const editor = el("div", "git-options");
  const add = control("Add account", choose);
  add.classList.add("git-add");
  page.append(heading("Accounts")[0], list, add, editor);
  let version = 0;
  let hosts = [];
  let many = false;

  async function refresh() {
    const mine = ++version;
    editor.replaceChildren();
    list.replaceChildren();
    const names = computers();
    many = store.merged?.computers?.length > 1;
    add.disabled = true;
    const results = await Promise.all(names.map(async computer => {
      try { return { computer, ...await accounts(computer, "list") }; }
      catch { return { computer, failed: true, accounts: [] }; }
    }));
    if (version !== mine) return;
    hosts = results;
    add.disabled = !hosts.length;
    const mixed = new Set(results.flatMap(item => item.accounts.map(row => row.address))).size > 1;
    list.replaceChildren();
    for (const place of results) {
      if (place.failed) list.append(control(place.computer + " · Cannot be reached · Retry", refresh));
      for (const account of place.accounts) {
        const row = control("", () => {
          if (hosts.includes(place) && computers().includes(place.computer)) manage(place, account);
        });
        row.classList.add("account-row");
        const label = el("span");
        label.append(el("strong", "", account.user ? "@" + account.user : words(account).name),
          el("small", "", [account.address, many && place.computer].filter(Boolean).join(" · ")));
        if (mixed) row.append(hostMark(account.kind));
        row.append(label, el("span", "account-state " + account.state, labels[account.state]));
        list.append(row);
      }
    }
  }

  function login(place, host) {
    const mine = ++version;
    const here = () => version === mine && computers().includes(place.computer);
    editor.replaceChildren(signIn({ computer: place.computer, host, user: host.user,
      device: place.gitlabDevice, here, done: refresh, cancel: refresh }));
    editor.scrollIntoView({ block: "nearest" });
  }

  function manage(place, account) {
    const mine = ++version;
    const who = account.user ? "@" + account.user : account.address;
    const status = el("div", "git-caption", who + " · " + account.address + " · " + place.computer);
    async function change(action) {
      if (version !== mine || !computers().includes(place.computer)) return;
      editor.replaceChildren(status);
      try {
        const result = action === "check" ? await accounts(place.computer, action, { id: account.id })
          : await withPhone(place.computer, press => accounts(place.computer, action, { id: account.id, press }),
            asking => { if (mine === version) editor.replaceChildren(phoneBox(asking, "The account stays until you say yes there.")); }, () => mine === version);
        if (mine !== version || !result) return;
        if (action === "check" || result.ok || result.reason === "cancelled") { refresh(); return; }
        status.textContent = result.message || "Nothing was done.";
        editor.replaceChildren(status, control("Back", refresh));
      } catch { status.textContent = "Couldn’t update " + who + ". Try again."; }
    }
    const cancel = control("Cancel", refresh);
    editor.replaceChildren(status, control("Check again", () => change("check")));
    if (account.state === "sign-in-again") editor.append(control("Sign in again", () => login(place, account)));
    const off = control("Disconnect", () => editor.replaceChildren(
      control("Disconnect " + who + " on " + place.computer + "?", () => change("remove")), cancel));
    off.disabled = place.phone === false;
    editor.append(off, ...(off.disabled ? [el("div", "git-caption", many ? PAIR_FIRST.replace("this computer", place.computer) : PAIR_FIRST)] : []), cancel);
  }

  function choose() {
    version++;
    const picker = el("select");
    picker.setAttribute("aria-label", "Computer");
    for (const { computer } of hosts) picker.append(new Option(computer, computer));
    const place = () => hosts.find(item => item.computer === picker.value);
    const choices = el("div", "git-options");
    editor.replaceChildren(...(many ? [picker] : []), choices);
    function menu() {
      const at = place();
      if (!at) return;
      choices.replaceChildren(...["github", "gitlab"].map(kind => {
        const info = words({ kind });
        return control(info.name, () => login(at, { kind, domain: info.publicDomain }));
      }), control("Self-hosted", () => {
        const address = input("Server address");
        const status = el("div", "git-message");
        status.setAttribute("role", "status");
        const types = el("div", "git-kinds");
        types.setAttribute("role", "group");
        types.setAttribute("aria-label", "Server type");
        let type = "";
        for (const k of ["github", "gitlab", "gitboy"]) {
          const pick = control(k === "github" ? "GitHub Enterprise" : words({ kind: k }).name, () => {
            type = k;
            status.textContent = "";
            for (const other of types.children) other.setAttribute("aria-pressed", String(other === pick));
          }, k);
          pick.setAttribute("aria-pressed", "false");
          types.append(pick);
        }
        const next = control("Continue", () => {
          if (!type) { status.textContent = "Choose what runs on this server."; return; }
          const domain = address.value.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
          try {
            if (/^[a-z0-9.-]+(?::[1-9]\d{0,4})?$/.test(domain) && new URL("https://" + domain).host === domain &&
              !["github.com", "gitlab.com"].includes(domain)) return login(at, { domain, kind: type });
          } catch { /* show the same hint for an invalid port */ }
          address.setCustomValidity("Enter your server’s name and optional port.");
          address.reportValidity();
        });
        address.oninput = () => address.setCustomValidity("");
        address.addEventListener("keydown", event => { if (event.key === "Enter") next.click(); });
        const row = el("div", "git-address-row");
        row.append(address, next);
        const back = control("Back", menu);
        back.classList.add("git-quiet");
        choices.replaceChildren(el("strong", "", "Self-hosted"), types, row, status, back);
        address.focus();
      }), control("Cancel", refresh));
    }
    picker.onchange = menu;
    menu();
  }
  refresh();
  return Object.assign(refresh, { hide() { version++; editor.replaceChildren(); } });
}
