// Settings, Release rights: the release actions each project allows and what the conductor may do on its own.
// Both are one computer's own rules, so the page names it, and another can be picked.
import { store } from "../../shell/store.js";
import { chooseRights, mountConductor } from "../conductor.js";
import { el, heading } from "./ui.js";

export function buildRights(page) {
  const [head] = heading("Release rights");
  const where = el("div", "settings-rights-where");
  let drawn = null;
  const onlineNames = () => (store.merged?.computers ?? []).filter((one) => one.state === "online").map((one) => one.computer);
  const parts = [];
  for (const only of ["authority", "grants"]) {
    const into = el("div", `settings-rights settings-rights-${only}`);
    parts.push({ into, handle: mountConductor(into, { only, onComputer: () => renderWhere() }) });
  }
  page.append(head, where, parts[0].into, el("div", "settings-group-label", "What the conductor may do"), parts[1].into);

  function renderWhere() {
    const now = parts[0]?.handle.computer() ?? "";
    const names = onlineNames();
    const key = JSON.stringify([now, names]);
    if (key === drawn) return;
    drawn = key;
    if (!now && !names.length) { where.replaceChildren(); return; }
    const all = names.includes(now) || !now ? names : [now, ...names];
    if (all.length < 2) { where.replaceChildren(el("span", "", `On ${now}`)); return; }
    const label = el("label", "", "On");
    const select = el("select", "settings-select");
    select.setAttribute("aria-label", "Computer");
    for (const name of all) {
      const option = el("option", "", names.includes(name) ? name : `${name} (offline)`);
      option.value = name;
      select.append(option);
    }
    select.value = now;
    select.addEventListener("change", () => chooseRights(select.value));
    label.append(select);
    const focused = where.contains(document.activeElement);
    where.replaceChildren(label);
    if (focused) select.focus();
  }

  // The page is one long one: these read only while they are in view.
  let open = false, seen = false, on = false;
  function sync() {
    if (on === (open && seen)) return;
    on = open && seen;
    for (const { handle } of parts) if (on) handle.show(); else handle.hide();
    renderWhere();
  }
  const watch = new IntersectionObserver((entries) => { seen = entries.at(-1).isIntersecting; sync(); });
  watch.observe(page);
  const stop = store.subscribe(renderWhere);
  const refresh = () => { open = true; sync(); };
  refresh.hide = () => { open = false; sync(); };
  refresh.close = () => { watch.disconnect(); stop(); for (const { handle } of parts) handle.destroy(); };
  refresh();
  return refresh;
}
