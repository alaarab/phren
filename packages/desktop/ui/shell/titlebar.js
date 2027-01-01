import { el } from "../dom.js";
import { hostColor } from "./host-color.js";

const drawn = new WeakMap(); // container -> what it shows

/** One small square per computer in its colour, hollow while it is not online. */
export function renderComputerCount(container, computers) {
  const states = computers.map((c) => `${c.computer}: ${c.state}`).join("\n");
  if (drawn.get(container) === states) return;
  drawn.set(container, states);
  const online = computers.filter((c) => c.state === "online").length;
  container.replaceChildren(
    ...computers.map((c) => {
      const mark = el("i", c.state === "online" ? "conn-mark" : "conn-mark off");
      mark.style.setProperty("--host-color", hostColor(c.computer));
      mark.setAttribute("aria-hidden", "true");
      return mark;
    }),
    el("span", "sr-only", `${online}/${computers.length} computers online`),
  );
  container.title = states;
}
