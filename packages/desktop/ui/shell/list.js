// The one list on the left: pages, agents and the foot. This file holds what
// belongs to the whole list: its narrow strip, and the filter and grouping tools.
import { onSectionChange } from "./sections.js";

// Below this window width the list folds to icons; the toggle pins a choice either way.
const STRIP_BELOW = 900;

export function startList(list) {
  const sidebar = list.querySelector("#sidebar");
  const toggle = list.querySelector(".doc-sidebar-toggle");
  const tools = list.querySelector("#list-filter");
  let pinned = false;
  let strip = window.innerWidth < STRIP_BELOW;

  const draw = () => {
    list.classList.toggle("strip", strip);
    sidebar.classList.toggle("compact", strip);
    const title = strip ? "Widen the list" : "Make the list narrow";
    toggle.title = title;
    toggle.setAttribute("aria-label", title);
  };
  toggle.addEventListener("click", () => { pinned = true; strip = !strip; draw(); });
  window.addEventListener("resize", () => { if (!pinned) { strip = window.innerWidth < STRIP_BELOW; draw(); } });
  draw();

  const showTools = (on) => {
    sidebar.classList.toggle("tools-open", on);
    tools.setAttribute("aria-expanded", String(on));
  };
  tools.addEventListener("click", () => {
    const on = !sidebar.classList.contains("tools-open");
    showTools(on);
    if (on) sidebar.querySelector(".sb-filter-input")?.focus();
  });
  // The filter shortcut and the strip's filter button: widen the list and open the tools.
  sidebar.addEventListener("phren:focus-filter", () => {
    if (strip) toggle.click();
    showTools(true);
  });
  // The open chat is marked only while the agents' page shows, so one row is lit at a time.
  onSectionChange((id) => list.classList.toggle("on-agents", id === "agents"));
}
