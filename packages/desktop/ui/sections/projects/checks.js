// A project's Checks tab: what its pull requests' checks say now, and below it the host's own runs and logs.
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
  let shown = null;

  function groupsOf(project) {
    const { data } = project.forge ?? {};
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
        if (state === "failing" && data.branch) { const line = el("div", "pj-check-run"); line.append(fixButton(ctx.state.detail.computer, project, data)); box.append(line); }
      }
      if (!rows.length) for (const run of single) box.append(el("div", "pj-check-run", run.name));
      section.append(head, box);
      return [{ key: state, node: section, data: [pulls.map((pull) => pull.url), current?.number, data.branch] }];
    });
  }

  return {
    render(project, detail) {
      const { data, loading, missing, error } = project.forge ?? {};
      const blocks = groupsOf(project);
      const text = error || (missing ? "No checkout of this project on this computer." : loading && !data ? "Reading\u2026" : data?.available === false ? data.message : "No pull request has checks now.");
      patchChildren(list, blocks.length ? blocks : [{ key: "none", node: el("div", "pj-empty slim", text || "") }]);
      const key = `${detail.computer}\u0000${project.key}\u0000${data?.host?.webUrl ?? ""}`;
      if (key === shown) return;
      shown = key;
      forge.open({ computer: detail.computer, project: detail.name, host: data?.host, webUrl: data?.host?.webUrl });
    },
    /** One pull request's or branch's runs. */
    openRuns(scope, project) {
      shown = `${scope.computer}\u0000${project?.key}\u0000${project?.forge?.data?.host?.webUrl ?? ""}`;
      forge.open(scope);
    },
    show() { forge.show(); },
    hide() { forge.hide(); },
    destroy() { forge.destroy(); },
  };
}
