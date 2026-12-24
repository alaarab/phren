import { el } from "../dom.js";

const drawn = new WeakMap(); // container -> what it shows

export function renderComputerCount(container, computers) {
  const states = computers.map((c) => `${c.computer}: ${c.state}`).join("\n");
  if (drawn.get(container) === states) return;
  drawn.set(container, states);
  const online = computers.filter((c) => c.state === "online").length;
  const visibleLabel = el("span", "status-long", " computers");
  visibleLabel.setAttribute("aria-hidden", "true");
  container.replaceChildren(
    el("span", "", `${online}/${computers.length}`),
    visibleLabel,
    el("span", "sr-only", " computers online"),
  );
  container.title = states;
}
