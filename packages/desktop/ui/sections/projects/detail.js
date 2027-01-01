// A project's page: what happens in it on the left (agents, today, code), what is known about it on the right.
import { el } from "../../dom.js";
import { projectOf, store } from "../../shell/store.js";
import { hostColor } from "../../shell/host-color.js";
import { latestFindings, openSaved } from "../home/saved-today.js";
import { sectionHandle, showSection } from "../../shell/sections.js";
import { storeBlobText } from "../../store-cache.js";
import { KNOBS, age, parseFrontmatter, parseKnobs, skillsFromTree } from "./data.js";
import { patchChildren } from "../refresh.js";

export function createDetail(ctx) {
  const { state, body, copiesOf, sessionsByKey, openInAgents, todayBlock, forgeBlock, issuesBlock, openKnobs } = ctx;

  async function loadDetailFiles({ force = false } = {}) {
    const detail = state.detail;
    const at = ctx.shown.hold(); // the page may be opened again meanwhile: the same place is still shown
    if (!detail) return;
    const entry = state.data.get(detail.computer);
    const project = entry?.projects.get(detail.ref);
    if (!entry || !project || !project.main) return;
    if (project.loadingFiles || (project.skills && !force)) return;
    project.loadingFiles = true;
    renderDetail();
    try {
      const skills = [...skillsFromTree(entry.tree, project.name, "project"), ...skillsFromTree(entry.tree, project.name, "global")];
      const configNode = project.files?.get("phren.project.yaml");
      const config = configNode && storeBlobText(detail.computer, configNode.sha).catch(() => null);
      const skillRows = await Promise.all(skills.map(async (skill) => {
        try {
          const content = await storeBlobText(detail.computer, skill.sha);
          const { frontmatter } = parseFrontmatter(content);
          return { ...skill, title: frontmatter?.name || skill.name, description: frontmatter?.description || "" };
        } catch { return { ...skill, title: skill.name, description: "" }; }
      }));
      project.skills = skillRows;
      if (configNode) {
        try {
          const yaml = await config;
          if (yaml === null) return;
          project.knobYaml = yaml;
          project.knobSha = configNode.sha;
          project.knobs = parseKnobs(project.knobYaml);
        } catch { /* leave knobs unknown */ }
      } else {
        project.knobYaml = "";
        project.knobSha = null;
        project.knobs = {};
      }
    } catch (err) {
      project.filesError = err?.message ?? String(err);
    } finally {
      project.loadingFiles = false;
      if (at.here()) renderDetail();
    }
  }

  function renderDetail() {
    if (!state.visible) return;
    const detail = state.detail;
    const entry = state.data.get(detail.computer);
    const project = entry?.projects.get(detail.ref);
    const scope = patchChildren(body, [{ key: `detail:${detail.computer}/${detail.ref}`, node: el("div", "pj-detail") }]).values().next().value;
    if (!entry || !project) {
      patchChildren(scope, [{ key: "missing", node: el("div", "pj-empty", state.loading.has(state.detail.computer) ? "Reading\u2026" : "No store on the computers online has this project.") }]);
      return;
    }
    // Built afresh, but only a block that came out different replaces the one on screen.
    const columns = patchChildren(scope, [{ key: "left", node: el("div", "pj-col") }, { key: "right", node: el("div", "pj-col") }]);
    const left = [], right = [];
    const add = (side, key, node, data) => { if (node) side.push({ key, node, data }); };

    const today = todayBlock(detail, project);
    // Agents and today's work belong to the project, on whichever computer they run.
    const copies = copiesOf(detail);
    const sessionRows = sessionsByKey().get(project.key) ?? [];
    const sessionsBlock = el("section", "pj-block pj-sessions");
    const sh = el("h2", "section-label", "Agents");
    sh.append(el("span", "pj-count", sessionRows.length ? String(sessionRows.length) : ""));
    sessionsBlock.append(sh);
    const sessionList = el("div", "pj-list");
    if (sessionRows.length) {
      for (const row of sessionRows) sessionList.append(sessionRow(row));
    } else {
      sessionList.append(el("div", "pj-empty slim", "No agents here now."));
    }
    sessionsBlock.append(sessionList);
    add(left, "sessions", sessionsBlock);
    add(left, "today", today);

    const forge = forgeBlock(project);
    add(left, "forge", forge, [project.forge?.data?.directory, project.forge?.data?.account?.id, project.forge?.data?.host, project.forge?.fix]);

    add(right, "issues", issuesBlock(project), [project.forge?.data?.host?.webUrl, project.issues?.rows?.map(issue => [issue.url, issue.account?.id])]);
    add(right, "memory", memoryBlock(detail, project));

    const summary = el("section", "pj-block");
    summary.append(el("h2", "section-label", "Summary"));
    summary.append(el("p", "pj-summary" + (project.knows || project.summaryLine ? "" : " muted"), project.knows || project.summaryLine || "No summary yet."));
    add(right, "summary", summary);
    add(right, "copies", copiesBlock(copies.filter((copy) => copy.directory)));
    // Skills and knobs are files of a computer's main store.
    if (project.main) { add(right, "skills", skillsBlock(project)); add(right, "knobs", knobsBlock(project)); }
    patchChildren(columns.get("left"), left);
    patchChildren(columns.get("right"), right);
  }

  /** The newest findings; the whole list is the Memory page's. */
  function memoryBlock(detail, project) {
    const block = el("section", "pj-block pj-memory");
    const head = el("div", "pj-block-head");
    const label = el("h2", "section-label", "Phren remembers");
    label.append(el("span", "pj-count", project.counts?.findings ? String(project.counts.findings) : ""));
    const all = el("button", "pj-btn small", "All");
    // The Memory page reads a computer's main store: one where this is it.
    const reader = project.main ? project : copiesOf(detail).find((copy) => copy.main);
    all.addEventListener("click", () => { showSection("memory"); sectionHandle("memory")?.open?.({ computer: reader.computer, project: reader.name }); });
    head.append(label, el("span", "pj-spacer"), ...(reader ? [all] : []));
    block.append(head);
    const list = el("div", "pj-list");
    for (const finding of latestFindings(detail.computer, detail.name, project.storeId).slice(0, 8)) {
      const [, type, text] = /^\s*(?:\[([a-z]+)\]\s*)?([\s\S]*)$/.exec(String(finding.text));
      const row = el(reader ? "button" : "div", `pj-row pj-finding${reader ? "" : " static"}`);
      if (reader) row.type = "button";
      row.append(el("span", `pj-type ${type ?? ""}`, type ?? "finding"), el("span", "pj-row-title", text.replace(/\s+/g, " ").trim()));
      row.title = text.trim();
      if (reader) row.addEventListener("click", () => openSaved({ computer: reader.computer, project: reader.name, text: String(finding.text) }));
      list.append(row);
    }
    if (!list.children.length) list.append(el("div", "pj-empty slim", project.todayError ? "Couldn't read this project's memory." : project.counts?.findings ? "Reading\u2026" : "Nothing saved yet."));
    block.append(list);
    return block;
  }

  /** The project's folder on each computer it is checked out on. */
  function copiesBlock(copies) {
    const block = el("section", "pj-block pj-places");
    block.append(el("h2", "section-label", "Checked out on"));
    const list = el("div", "pj-list");
    for (const copy of copies) {
      const row = el("div", "pj-row static");
      const name = el("span", "pj-host plain", copy.computer);
      name.style.setProperty("--host-color", hostColor(copy.computer));
      const branch = copy.forge?.data?.branch;
      row.append(name, el("span", "pj-mono", [copy.directory, branch].filter(Boolean).join(" \u00b7 ")));
      list.append(row);
    }
    if (!copies.length) list.append(el("div", "pj-empty slim", "On no computer that is online."));
    block.append(list);
    return block;
  }

  function sessionRow(row) {
    const button = el("button", "pj-row");
    const main = el("div", "pj-row-main");
    main.append(el("span", "pj-row-title", row.child.title || row.child.label || projectOf(row.child)));
    const says = row.child.agentStatus === "working" ? row.child.currentStep : row.child.lastReply;
    if (says) main.append(el("span", "pj-row-sub", String(says).split("\n").find((line) => line.trim())?.trim().slice(0, 200) ?? ""));
    if (row.child.cwd) button.title = row.child.cwd;
    const meta = el("span", "pj-row-meta");
    const status = row.child.approvalPending || row.child.agentStatus === "blocked" ? "waiting" : row.child.agentStatus;
    if (status) meta.append(el("span", `pj-status ${status}`, status));
    const at = el("span", "pj-host plain", row.computer);
    at.style.setProperty("--host-color", hostColor(row.computer));
    meta.append(at);
    const when = age(row.child.lastChangedAt);
    if (when) meta.append(el("span", "", when));
    button.append(main, meta);
    button.addEventListener("click", () => {
      // The row may have been drawn some frames ago: open the session as it is now.
      const now = store.find(row.computer, row.child.id) ?? row;
      openInAgents(now.computer, now.child);
    });
    return button;
  }

  function skillsBlock(project) {
    const block = el("section", "pj-block");
    const heading = el("h2", "section-label", "Skills");
    block.append(heading);
    const list = el("div", "pj-list");
    if (project.loadingFiles && !project.skills) list.append(el("div", "pj-empty slim", "Reading skills\u2026"));
    else if (project.skills && project.skills.length) {
      const projectSkills = project.skills.filter((s) => s.scope === "project");
      const globalSkills = project.skills.filter((s) => s.scope === "global");
      for (const s of projectSkills) list.append(skillRow(s));
      if (globalSkills.length) {
        list.append(el("div", "pj-subhead", "From global"));
        for (const s of globalSkills) list.append(skillRow(s));
      }
      heading.append(el("span", "pj-count", String(project.skills.length)));
    } else if (project.filesError) list.append(el("div", "pj-error", project.filesError));
    else list.append(el("div", "pj-empty slim", "No skills in this project."));
    block.append(list);
    return block;
  }

  function skillRow(skill) {
    const row = el("div", "pj-row static");
    const main = el("div", "pj-row-main");
    main.append(el("span", "pj-row-title", skill.title));
    if (skill.description) main.append(el("span", "pj-row-sub", skill.description));
    row.append(main);
    row.append(el("span", "pj-scope", skill.scope === "global" ? "global" : "project"));
    return row;
  }

  function knobsBlock(project) {
    const block = el("section", "pj-block");
    const heading = el("h2", "section-label", "Knobs");
    const edit = el("button", "pj-btn small", "Edit");
    edit.disabled = !project.knobSha && !project.knobs;
    edit.addEventListener("click", () => openKnobs(state.detail));
    const head = el("div", "pj-block-head");
    head.append(heading, el("span", "pj-spacer"), edit);
    block.append(head);
    const list = el("div", "pj-knobs");
    const knobs = project.knobs ?? {};
    for (const [key, def] of Object.entries(KNOBS)) {
      const row = el("div", "pj-knob");
      row.append(el("span", "pj-knob-label", def.label));
      const value = knobs[key];
      row.append(el("span", `pj-knob-value${value ? "" : " muted"}`, value || "Inherit global"));
      list.append(row);
    }
    block.append(list);
    return block;
  }

  return { loadDetailFiles, renderDetail };
}
