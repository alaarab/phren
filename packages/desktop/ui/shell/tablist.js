// A row of tabs as the keyboard and a screen reader know it: one stop for Tab, the arrows, Home and End
// open the next one, and each tab names the panel it opens.
let count = 0;
/** A prefix for the ids of one row and its panels. */
export const tabsId = () => `tabs-${++count}`;

export function markTab(button, { ids, id, on }) {
  button.setAttribute("role", "tab");
  button.id = `${ids}-${id}`;
  button.tabIndex = on ? 0 : -1;
  button.setAttribute("aria-selected", String(on));
  button.setAttribute("aria-controls", `${ids}-${id}-panel`);
}

export function markPanel(node, { ids, id }) {
  node.setAttribute("role", "tabpanel");
  node.id = `${ids}-${id}-panel`;
  node.setAttribute("aria-labelledby", `${ids}-${id}`);
}

/** The arrows press the tab they reach. A press may draw the row anew, so the focus is set after it. */
export function tabKeys(bar) {
  const tabs = () => [...bar.querySelectorAll('[role="tab"]')].filter((tab) => !tab.hidden);
  bar.setAttribute("role", "tablist");
  bar.addEventListener("keydown", (event) => {
    const step = { ArrowRight: 1, ArrowLeft: -1, Home: "first", End: "last" }[event.key];
    const all = tabs(), at = all.indexOf(event.target);
    if (step === undefined || at < 0) return;
    event.preventDefault();
    const next = step === "first" ? 0 : step === "last" ? all.length - 1 : (at + step + all.length) % all.length;
    all[next].click();
    tabs()[next]?.focus();
  });
}
