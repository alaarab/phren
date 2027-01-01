// A project's Checks tab: what its pull requests' checks say now, and below it the host's own runs and logs.
import { words } from "../../git-words.js";
import { el } from "../../dom.js";
import { hostTerms } from "../../git-review.js";
import { mountForge } from "../forge.js";
import { patchChildren } from "../refresh.js";
import { fixButton, pullRow } from "./forge.js";

const GROUPS = [["failing", "Failing"], ["pending", "Running"], ["passing", "Passed"]];

export function mountChecks(root, ctx) {
  const page = el("div", "pj-checks-page");
  const list = el("div", "pj-checks-list");
  const runs = el("div", "pj-runs");
  page.append(list, runs);
  root.replaceChildren(page);
  const forge = mountForge(runs, { scoped: true });
  let shown = null; // what the runs below were opened for
  let asked = null; // { at, scope }: one pull request's runs, as its Runs button asked for them

  function groupsOf(project) {
    const { data, fix } = project.forge ?? {};
    const at = ctx.shown.hold();
    const terms = hostTerms(data?.host);
    const pulls = data?.available === false ? [] : data?.pulls ?? [];
    const { current } = data ?? {};
    return GROUPS.flatMap(([state, title]) => {
      const rows = pulls.filter((pull) => pull.checks === state);
      // The checkout's own branch is known check by check.
      const single = (current?.checkRuns ?? []).filter((run) => run.state === state && state !== "passing");
      if (!rows.length && !single.length) return [];
      const section = el("section", `pj-block pj-checks-group ${state}`);
      const head = el("h2", "section-label", title);
      head.append(el("span", "pj-count", String(rows.length || single.length)));
      const box = el("div", "pj-list");
      for (const pull of rows) {
        const row = pullRow(pull, terms);
        box.append(row);
        if (pull.number !== current?.number) continue;
        for (const run of single) box.append(el("div", "pj-check-run", run.name));
        if (state === "failing" && fix) { const line = el("div", "pj-check-run"); line.append(fixButton(ctx.shown, fix)); box.append(line); }
      }
      if (!rows.length) for (const run of single) box.append(el("div", "pj-check-run", run.name));
      section.append(head, box);
      return [at.row(state, section, [pulls.map((pull) => pull.url), fix])];
    });
  }

  return {
    render(project) {
      const { data, loading, missing, error } = project.forge ?? {};
      const blocks = groupsOf(project);
      const text = error || (missing ? "No checkout of this project on this computer." : loading && !data ? "Reading\u2026" : data?.available === false ? data.message : `No ${hostTerms(data?.host).long} has ${words(data?.host).checks.status.toLowerCase() === "pipeline" ? "a pipeline" : "checks"} now.`);
      patchChildren(list, blocks.length ? blocks : [{ key: "none", node: el("div", "pj-empty slim", text || "") }]);
      const at = ctx.shown.hold();
      if (asked && asked.at !== at.key) asked = null;
      // The host read after a pull request's runs were opened adds what they lacked; the link stays the request's.
      const scope = { ...(asked?.scope ?? { computer: at.computer, project: at.project }) };
      scope.host ??= data?.host;
      scope.webUrl ??= data?.host?.webUrl;
      const key = JSON.stringify([at.key, scope.pull, scope.branch, scope.host?.name, scope.webUrl]);
      if (key === shown) return;
      shown = key;
      forge.open(scope);
    },
    /** One pull request's or branch's runs. */
    openRuns(scope) { asked = { at: ctx.shown.hold().key, scope }; ctx.render(); },
    /** The tab was pressed: the whole project's again. */
    home() { asked = null; },
    show() { forge.show(); },
    hide() { forge.hide(); },
    destroy() { forge.destroy(); },
  };
}
