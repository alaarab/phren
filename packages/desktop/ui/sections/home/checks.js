import { words } from "../../git-words.js";
import { el } from "../../dom.js";
import { store } from "../../shell/store.js";
import { checksStrip, followChecks, prKey } from "../../shell/ci-watch.js";
import { checksWord } from "../../git-review.js";
import { rowCache, setText } from "./rows.js";

export function createChecks({ block, openPrs, hosts, changed }) {
  // The open requests the CI watch saw on working and recent sessions.
  let pulls = null;
  let stopChecks = null;
  const chips = rowCache(); // a pending dot pulses: only a changed chip is redrawn
  function liveChild(row) {
    const live = store.find(row.computer, row.child.id)?.child;
    return live && live.cwd === row.child.cwd && live.target?.session === row.child.target?.session ? live : null;
  }
  const rows = () => (pulls ?? []).filter(liveChild);
  function renderChecks(shown, online) {
    const scope = block("checks");
    const list = checksStrip(rows()).filter(row =>
      online.includes(row.computer) && (row.checks === "pending" || row.checks === "failing") && hosts.include(row.host) &&
      !shown.some(item => item.checks && (item.url && row.url
        ? prKey(item, item.project) === prKey(row, row.project)
        : item.computer === row.computer && item.project === row.project && item.number === row.number)));
    const heading = scope.querySelector(".checks-title");
    if (heading) setText(heading, !hosts.mixed && list.length && list.every(row => row.host?.kind === "gitlab") ? "Pipelines" : "Checks");
    if (scope.hidden !== !list.length) scope.hidden = !list.length;
    setText(scope.querySelector(".count"), list.length ? String(list.length) : "");
    chips.place(scope.querySelector(".home-checks"), list.map((pull) => chips.get(`${pull.key}/${pull.number}`, JSON.stringify([pull, hosts.mixed]), () => {
      const chip = el("button", `home-check ${pull.checks || "none"}`);
      hosts.mark(chip, pull.host);
      chip.title = `${checksWord(pull.checks, words(pull.host).checks.status) || "No checks"} · ${pull.ref}${pull.number} ${pull.title} · ${pull.computer}`;
      chip.append(el("span", "home-check-dot"), el("span", "home-check-ref", `${pull.ref}${pull.number}`),
        el("span", "home-check-title", pull.title), el("span", "home-project", pull.project));
      chip.addEventListener("click", () => {
        const live = liveChild(pull);
        if (chip.isConnected && live) openPrs(pull.computer, live);
      });
      return chip;
    })));
  }
  function followPulls() {
    stopChecks ??= followChecks((look) => { pulls = look; changed(); });
  }
  function unfollowPulls() {
    stopChecks?.();
    stopChecks = null;
  }
  return { rows, render: renderChecks, follow: followPulls, unfollow: unfollowPulls };
}
