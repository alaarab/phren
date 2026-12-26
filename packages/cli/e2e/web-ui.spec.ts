import { test, expect, type Page } from "@playwright/test";
import { createWebUiHarness, type WebUiHarness } from "./web-ui-harness";

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Route } from "@playwright/test";

async function holdToken(page: Page) {
  let pending: Route | undefined;
  await page.route("**/api/csrf-token*", (route) => { pending = route; }, { times: 1 });
  return async (endpoint: string) => {
    await expect.poll(() => !!pending, { timeout: 5000 }).toBe(true);
    const response = page.waitForResponse((r) => new URL(r.url()).pathname === endpoint, { timeout: 5000 });
    await pending!.continue();
    await (await response).finished();
  };
}

let harness: WebUiHarness;

async function stubExternalAssets(page: Page): Promise<void> {
  await page.route("https://cdn.jsdelivr.net/npm/marked@12/marked.min.js", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/javascript",
      body: [
        "window.marked = {",
        "  parse(value) {",
        "    return String(value)",
        "      .replace(/&/g, '&amp;')",
        "      .replace(/</g, '&lt;')",
        "      .replace(/>/g, '&gt;')",
        "      .replace(/\\n/g, '<br>');",
        "  }",
        "};",
      ].join("\n"),
    });
  });
  await page.route("https://fonts.bunny.net/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/css",
      body: "",
    });
  });
}

async function openWebUi(page: Page): Promise<void> {
  await stubExternalAssets(page);
  await page.goto(harness.secureUrl, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".project-card")).toHaveCount(2);
}

test.describe.serial("web-ui browser e2e", () => {
  test.beforeAll(async () => {
    harness = await createWebUiHarness();
  });

  test.afterAll(async () => {
    await harness.cleanup();
  });

  for (const kind of ["skill", "hook"] as const) {
    test(`a delayed ${kind} save stays with the original file and reader`, async ({ page }) => {
      const files = new Map([["a", "First file"], ["b", "Second file"]]);
      await page.route("**/api/skill-content?*", (route) => {
        const key = new URL(route.request().url()).searchParams.get("path")!;
        return route.fulfill({ json: { ok: true, content: files.get(key) } });
      });
      await page.route("**/api/skill-save", (route) => {
        const form = new URLSearchParams(route.request().postData()!);
        files.set(form.get("path")!, form.get("content")!);
        return route.fulfill({ json: { ok: true } });
      });
      await openWebUi(page);
      await page.locator("button.nav-item").filter({ hasText: kind === "hook" ? "Hooks" : "Skills" }).click();
      const select = (key: string) => page.evaluate(({ kind, key }) => {
        const ui = window as any;
        if (kind === "hook") ui.selectHook(key, null, key, true);
        else ui.phrenSelectSkill(key, key, "global", true);
      }, { kind, key });
      await select("a");
      const reader = page.locator(`#${kind}s-reader`);
      await expect(reader.locator("pre")).toHaveText("First file");
      await reader.getByRole("button", { name: "Edit" }).click();
      await reader.locator("textarea").fill("Changed first file");
      const release = await holdToken(page);
      await reader.getByRole("button", { name: "Save" }).click();
      page.once("dialog", (dialog) => dialog.accept());
      await select("b");
      await expect(reader.locator("pre")).toHaveText("Second file");
      await release("/api/skill-save");
      expect([...files.values()]).toEqual(["Changed first file", "Second file"]);
      await expect(reader.locator("pre")).toHaveText("Second file");
    });
  }

  test("a live poll preserves an unsaved note and the active Notes tab", async ({ page }) => {
    let token = "initial";
    await page.route("**/api/change-token*", (route) => route.fulfill({ json: { token } }));
    const first = page.waitForResponse("**/api/change-token*", { timeout: 5000 });
    await openWebUi(page);
    await (await first).finished();
    await page.locator('[data-project="repo-a"].project-card').click();
    await expect(page.locator(".finding-detail-card").first()).toBeVisible();
    await page.locator('[data-file="notes:daily"]').click();
    await page.locator("#note-add-text").fill("Keep this draft");
    const refresh = page.waitForResponse("**/api/runtime-health*", { timeout: 6000 });
    token = "changed";
    await refresh;
    await expect(page.locator(".project-detail-tab.active")).toHaveText("Notes");
    await expect(page.locator("#note-add-text")).toHaveValue("Keep this draft");
    await expect(page.locator(".finding-detail-card")).toHaveCount(0);
  });

  test("500 finding summaries settle after metadata cleanup", async ({ page }) => {
    await openWebUi(page);
    await page.locator('[data-project="repo-a"].project-card').click();
    await expect(page.locator(".finding-detail-card").first()).toBeVisible();
    const counts = await page.evaluate(async () => {
      const pane = document.getElementById("project-content")!;
      pane.innerHTML = '<details class="finding-detail-card"><summary>Example &lt;!-- fid:abcd1234 --&gt;</summary></details>'.repeat(500);
      let count = 0;
      const observer = new MutationObserver((changes) => { count += changes.length; });
      observer.observe(pane, { childList: true, subtree: true });
      const samples = [];
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        samples.push(count);
      }
      observer.disconnect();
      return samples;
    });
    await expect(page.locator(".finding-detail-card summary").last()).toHaveText("Example");
    expect(counts[5]).toBe(counts[3]);
  });

  test("navigates the major web-ui surfaces from an isolated temp store", async ({ page }) => {
    await openWebUi(page);

    // The brand renders lowercase "phren" — match case-insensitively.
    await expect(page.locator(".header-brand")).toContainText(/phren/i);
    await expect(page.locator(".project-card").filter({ hasText: "repo-a" })).toBeVisible();
    await expect(page.locator(".project-card").filter({ hasText: "repo-b" })).toBeVisible();

    await page.fill("#projects-search", "repo-b");
    await expect(page.locator(".project-card").filter({ hasText: "repo-a" })).toBeHidden();
    await expect(page.locator(".project-card").filter({ hasText: "repo-b" })).toBeVisible();
    await page.fill("#projects-search", "");
    await expect(page.locator(".project-card").filter({ hasText: "repo-a" })).toBeVisible();

    await page.locator(".project-card").filter({ hasText: "repo-a" }).click();
    await expect(page.locator(".project-detail-header h2")).toHaveText("repo-a");

    await page.locator(".project-detail-tab").filter({ hasText: "Summary" }).click();
    await expect(page.locator("#project-content")).toContainText("Repo A summary for browser smoke coverage.");

    await page.locator(".project-detail-tab").filter({ hasText: "Findings" }).click();
    await expect(page.locator("#project-content")).toContainText("Browser smoke finding");


    await page.locator(".project-detail-tab").filter({ hasText: "AGENTS.md" }).click();
    await expect(page.locator("#project-content")).toContainText("Repo A instructions for browser smoke coverage.");

    await page.locator(".project-detail-tab").filter({ hasText: "Reference" }).click();
    await expect(page.locator("#project-content")).toContainText("Other Reference Docs");
    await expect(page.locator("#project-content")).toContainText("Browser Reference");
    await page.locator("#project-content .split-item").filter({ hasText: "Browser Reference" }).click();
    await expect(page.locator("#reference-reader")).toContainText("Browser reference doc.");

    await page.locator("button.nav-item").filter({ hasText: "Review" }).click();
    await expect(page.locator(".review-card")).toHaveCount(1);
    await expect(page.locator(".review-card")).toContainText("Review me first");

    await page.locator("button.nav-item").filter({ hasText: "Skills" }).click();
    await expect(page.locator("#skills-list")).toContainText("browser-checks");
    await page.locator("#skills-list .split-item").filter({ hasText: "browser-checks" }).click();
    await expect(page.locator("#skills-reader")).toContainText("Browser E2E Smoke");

    await page.locator("button.nav-item").filter({ hasText: "Hooks" }).click();
    await expect(page.locator("#hooks-list")).toContainText("claude");
    await expect(page.locator("#hooks-list")).toContainText("codex");
    await page.locator("#hooks-list .hook-item").filter({ hasText: "codex" }).click();
    await expect(page.locator("#hooks-reader")).toContainText("UserPromptSubmit");
    await expect(page.locator("#hooks-reader")).toContainText("echo codex-prompt");

    await page.locator("button.nav-item").filter({ hasText: "Graph" }).click();
    await expect(page.locator("#graph-canvas")).toBeVisible();
    const projectNav = page.getByRole("navigation", { name: "Project navigator" });
    const repoAOrb = projectNav.locator('.phren-project-orb[data-project-id="repo-a"]');
    await expect(repoAOrb).toBeVisible();
    await repoAOrb.click();
    await expect(repoAOrb).toHaveClass(/active/);
  });

  test("captures a finding from the project operation and refreshes the list", async ({ page }) => {
    await openWebUi(page);

    await page.locator(".project-card").filter({ hasText: "repo-b" }).click();
    await page.getByRole("button", { name: "+ Add finding" }).click();

    const text = `web-capture-${Date.now()}`;
    await page.locator("#finding-add-input").fill(text);
    await page.getByRole("button", { name: "Add finding", exact: true }).click();

    await expect(page.locator("#project-content")).toContainText(text);
    await expect(page.locator(".finding-detail-card summary").filter({ hasText: text })).not.toContainText("<!--");
  });

  test("captures and promotes a daily note from the project operation", async ({ page }) => {
    await openWebUi(page);

    await page.locator(".project-card").filter({ hasText: "repo-b" }).click();
    await page.getByRole("button", { name: "+ Add note" }).click();
    const text = `web-note-${Date.now()}`;
    await page.locator("#note-add-text").fill(text);
    await page.getByRole("button", { name: "Add note", exact: true }).click();
    await expect(page.locator(".note-card").filter({ hasText: text })).toBeVisible();

    page.once("dialog", async (dialog) => dialog.accept("pattern"));
    await page.locator(".note-card").filter({ hasText: text }).getByRole("button", { name: "Promote to finding" }).click();
    await expect(page.locator(".note-card").filter({ hasText: text })).toContainText("promoted");

    await page.locator(".project-detail-tab").filter({ hasText: "Findings" }).click();
    await expect(page.locator("#project-content")).toContainText(text);
  });

  test("edits and approves a queued memory end-to-end", async ({ page }) => {
    await openWebUi(page);

    await page.locator("button.nav-item").filter({ hasText: "Review" }).click();
    await expect(page.locator(".review-card")).toHaveCount(1);

    await page.getByRole("button", { name: "Edit" }).first().click();
    const updatedText = "Updated browser review item\nwith a second line";
    await page.locator('textarea[name="new_text"]').fill(updatedText);
    await page.getByRole("button", { name: "Save" }).click();
    await expect(page.locator(".toast")).toContainText("Saved");
    await expect(page.locator(".review-card")).toContainText("Updated browser review item");
    await expect(page.locator(".review-card")).toContainText("with a second line");

    await page.locator(".review-card-check").click();
    await expect(page.locator("#batch-bar")).toContainText("1 selected");
    await page.getByRole("button", { name: "Approve selected" }).click();
    await expect(page.locator(".review-card")).toHaveCount(0, { timeout: 8_000 });

    await page.locator("button.nav-item").filter({ hasText: "Projects" }).click();
    await page.locator(".project-card").filter({ hasText: "repo-a" }).click();
    await page.locator(".project-detail-tab").filter({ hasText: "Findings" }).click();
    await expect(page.locator("#project-content")).toContainText("Updated browser review item");
  });

  test("delayed topic save only writes the submitting project's config and documents", async ({ page }) => {
    const config = (project: string) => join(harness.phrenDir, project, "topic-config.json");
    const doc = (project: string) => join(harness.phrenDir, project, "reference/topics/rendering.md");
    for (const [project, slug] of [["repo-a", "first"], ["repo-b", "second"]]) {
      writeFileSync(config(project), JSON.stringify({
        version: 1, topics: [{ slug, label: slug, description: "Sample topic", keywords: [slug] }],
      }));
    }
    const before = readFileSync(config("repo-b"), "utf8");
    await openWebUi(page);
    const open = async (project: string, slug: string) => {
      await page.locator(`.project-card[data-project="${project}"]`).click();
      await expect(page.locator(".finding-detail-card").first()).toBeVisible();
      await page.locator('[data-file="reference:browser"]').click();
      await expect(page.locator(`[data-ref-action="selectTopic"][data-slug="${slug}"]`)).toBeVisible();
    };
    await open("repo-a", "first");
    await page.locator('[data-ref-action="addTopic"]').first().click();
    await page.locator("#topic-label-input").fill("Rendering");
    await page.locator("#topic-slug-input").fill("rendering");
    await page.locator("#topic-description-input").fill("Rendering notes");
    await page.locator("#topic-keywords-input").fill("shader");
    const release = await holdToken(page);
    await page.locator("#topic-editor-form button[type=submit]").click();
    await open("repo-b", "second");
    await release("/api/project-topics/save");
    expect(readFileSync(config("repo-a"), "utf8")).toContain("rendering");
    expect(existsSync(doc("repo-a"))).toBe(true);
    expect(readFileSync(config("repo-b"), "utf8")).toBe(before);
    expect(existsSync(doc("repo-b"))).toBe(false);
    await expect(page.locator('[data-ref-action="selectTopic"][data-slug="second"]')).toBeVisible();
  });
});
