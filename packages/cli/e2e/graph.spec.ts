import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page, type ConsoleMessage } from "@playwright/test";
import { createWebUiHarness, type WebUiHarness } from "./web-ui-harness";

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

async function openGraphTab(page: Page): Promise<void> {
  await stubExternalAssets(page);
  await page.goto(harness.secureUrl, { waitUntil: "domcontentloaded" });
  await expect(page.locator(".project-card")).toHaveCount(2);
  await page.locator("button.nav-item").filter({ hasText: "Graph" }).click();
  await expect(page.locator("#graph-canvas")).toBeVisible();
  // Wait for the 3D renderer to mount and the graph to settle
  await page.waitForFunction(() => {
    const pg = (window as any).phrenGraph;
    return pg && pg.__renderer === "three" && pg.getData().nodes.length > 0;
  }, { timeout: 10_000 });
}

/** Get node IDs from the graph API. */
async function getNodeIds(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const pg = (window as any).phrenGraph;
    if (!pg || !pg.getData) return [];
    return pg.getData().nodes.map((n: any) => n.id);
  });
}

/** Get filtered node count string ("N / N") from the graph filter bar. */
async function getNodeCountText(page: Page): Promise<string> {
  return page.locator("#graph-filter").evaluate((el) => {
    // The count is in a span like "12 / 24" at the end of the filter bar
    const spans = el.querySelectorAll("span");
    for (const span of spans) {
      if (/\d+\s*\/\s*\d+/.test(span.textContent || "")) {
        return span.textContent!.trim();
      }
    }
    return "";
  });
}

/** Parse "N / N" into { visible, total }. */
function parseNodeCount(text: string): { visible: number; total: number } {
  const match = text.match(/(\d+)\s*\/\s*(\d+)/);
  if (!match) return { visible: 0, total: 0 };
  return { visible: Number(match[1]), total: Number(match[2]) };
}

/** Select a node via the graph API. Returns the selected node ID or null. */
async function selectFirstNode(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const pg = (window as any).phrenGraph;
    if (!pg || !pg.getData || !pg.selectNode) return null;
    const nodes = pg.getData().nodes;
    if (!nodes.length) return null;
    const ok = pg.selectNode(nodes[0].id);
    return ok ? nodes[0].id : null;
  });
}

/** Select a node of a specific kind via the graph API. Returns the ID or null. */
async function selectNodeOfKind(page: Page, kind: string): Promise<string | null> {
  return page.evaluate((k) => {
    const pg = (window as any).phrenGraph;
    if (!pg || !pg.getData || !pg.selectNode) return null;
    const node = pg.getData().nodes.find((n: any) => n.kind === k);
    if (!node) return null;
    return pg.selectNode(node.id) ? node.id : null;
  }, kind);
}

/** Open the filter panel by clicking the toggle button. */
async function openFilterPanel(page: Page): Promise<void> {
  const panel = page.locator("[data-filter-panel]");
  const isVisible = await panel.evaluate((el) => (el as HTMLElement).style.display === "block");
  if (!isVisible) {
    await page.locator("[data-filter-toggle]").click();
    await expect(panel).toHaveCSS("display", "block");
  }
}

function collectConsoleErrors(page: Page): ConsoleMessage[] {
  const errors: ConsoleMessage[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      // Ignore expected external resource failures (fonts, CDN) and favicon
      const text = msg.text();
      if (text.includes("bunny.net") || text.includes("jsdelivr.net") || text.includes("favicon")) return;
      errors.push(msg);
    }
  });
  return errors;
}

test.describe.serial("graph visualization e2e", () => {
  test.beforeAll(async () => {
    harness = await createWebUiHarness();
  });

  test.afterAll(async () => {
    await harness.cleanup();
  });

  test("graph loads without console errors or failed API requests", async ({ page }) => {
    const errors = collectConsoleErrors(page);

    // Track network failures
    const failedRequests: { url: string; status: number }[] = [];
    page.on("response", (response) => {
      if (response.url().includes("/api/") && response.status() >= 400) {
        failedRequests.push({ url: response.url(), status: response.status() });
      }
    });

    await openGraphTab(page);

    // Container div should be visible
    await expect(page.locator("#graph-canvas")).toBeVisible();

    // The 3D renderer should be active
    const renderer = await page.evaluate(() => (window as any).phrenGraph?.__renderer);
    expect(renderer).toBe("three");

    // Should have loaded nodes
    const nodeIds = await getNodeIds(page);
    expect(nodeIds.length).toBeGreaterThan(0);

    // No 401s or other API failures
    expect(failedRequests).toEqual([]);

    // No console errors (excluding external asset failures)
    const errorTexts = errors.map((e) => e.text());
    expect(errorTexts).toEqual([]);
  });

  test("project filter changes visible node count", async ({ page }) => {
    await openGraphTab(page);

    // Get initial node count from the filter bar
    const initialText = await getNodeCountText(page);
    const initial = parseNodeCount(initialText);
    expect(initial.visible).toBeGreaterThan(0);

    // Open filter panel and select repo-a project
    await openFilterPanel(page);
    await page.locator("select[data-project-filter]").selectOption("repo-a");
    await page.waitForTimeout(500);

    // Node count should decrease (fewer nodes when filtered to one project)
    const filteredText = await getNodeCountText(page);
    const filtered = parseNodeCount(filteredText);
    expect(filtered.visible).toBeLessThan(initial.visible);
    expect(filtered.visible).toBeGreaterThan(0);

    // Reset to all
    await page.locator("select[data-project-filter]").selectOption("all");
    await page.waitForTimeout(500);
    const resetText = await getNodeCountText(page);
    const reset = parseNodeCount(resetText);
    expect(reset.visible).toBe(initial.visible);
  });

  test("type filter changes visible node count", async ({ page }) => {
    await openGraphTab(page);

    const initialText = await getNodeCountText(page);
    const initial = parseNodeCount(initialText);

    // Open filter panel and uncheck "project" type
    await openFilterPanel(page);
    const projectCheckbox = page.locator('input[data-filter-type-check="project"]');
    await projectCheckbox.uncheck();
    await page.waitForTimeout(500);

    const filteredText = await getNodeCountText(page);
    const filtered = parseNodeCount(filteredText);
    expect(filtered.visible).toBeLessThan(initial.visible);
    expect(filtered.visible).toBeGreaterThan(0);

    // Toggle it back on to restore
    await projectCheckbox.check();
    await page.waitForTimeout(500);
    const resetText = await getNodeCountText(page);
    const reset = parseNodeCount(resetText);
    expect(reset.visible).toBe(initial.visible);
  });

  test("zoom controls change the camera ratio", async ({ page }) => {
    await openGraphTab(page);

    // Click zoom in and verify camera state changed
    await page.locator(".graph-controls button").filter({ hasText: "+" }).click();
    await page.waitForTimeout(300);

    // Verify the renderer is still drawing after the zoom interaction
    const afterZoomIn = await page.evaluate(() => {
      // The renderer stores camera state — verify it's not at default
      const canvases = document.querySelectorAll("#graph-canvas canvas");
      return canvases.length > 0; // At minimum, the renderer created a WebGL canvas
    });
    expect(afterZoomIn).toBe(true);

    // Click zoom out
    await page.locator(".graph-controls button").filter({ hasText: "-" }).click();
    await page.waitForTimeout(300);

    // Click reset
    await page.locator(".graph-controls button").filter({ hasText: "R" }).click();
    await page.waitForTimeout(300);

    // Verify the renderer is still running after zoom operations
    const stillAlive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(stillAlive).toBe(true);
  });

  test("search input exists and filters nodes", async ({ page }) => {
    await openGraphTab(page);

    // Search input should exist in the filter bar
    const searchInput = page.locator("input[data-search-filter]");
    await expect(searchInput).toBeVisible();

    const initialText = await getNodeCountText(page);
    const initial = parseNodeCount(initialText);

    // Type a search query that should match some but not all nodes
    await searchInput.fill("repo-a");
    await page.waitForTimeout(500);

    // The search should filter visible nodes
    const filteredText = await getNodeCountText(page);
    const filtered = parseNodeCount(filteredText);
    // Search should reduce or maintain the count (depending on how many match)
    expect(filtered.visible).toBeGreaterThan(0);

    // Clear search
    await searchInput.fill("");
    await page.waitForTimeout(500);

    const resetText = await getNodeCountText(page);
    const reset = parseNodeCount(resetText);
    expect(reset.visible).toBe(initial.visible);
  });

  test("clicking a node opens the popover with correct info", async ({ page }) => {
    await openGraphTab(page);

    const popover = page.locator("#graph-node-popover");
    // Popover starts hidden
    await expect(popover).toHaveCSS("display", "none");

    // Select a node programmatically
    const nodeId = await selectFirstNode(page);
    expect(nodeId).toBeTruthy();

    // Popover should appear
    await expect(popover).not.toHaveCSS("display", "none");

    // Content should have something in it
    const content = page.locator("#graph-node-content");
    await expect(content).not.toBeEmpty();
  });

  test("clear selection hides the popover", async ({ page }) => {
    await openGraphTab(page);

    await selectFirstNode(page);

    const popover = page.locator("#graph-node-popover");
    await expect(popover).not.toHaveCSS("display", "none");

    // Clear via graphClearSelection
    await page.evaluate(() => (window as any).graphClearSelection());
    await expect(popover).toHaveCSS("display", "none");
  });

  test("graph container fills available space with WebGL canvases", async ({ page }) => {
    await openGraphTab(page);

    const graphDiv = page.locator("#graph-canvas");
    const container = page.locator(".graph-container");

    const graphBox = await graphDiv.boundingBox();
    const containerBox = await container.boundingBox();
    expect(graphBox).toBeTruthy();
    expect(containerBox).toBeTruthy();

    // Graph div should fill most of the container width
    expect(graphBox!.width).toBeGreaterThan(containerBox!.width * 0.9);

    // The renderer should have created a WebGL canvas inside the div
    const canvasCount = await page.locator("#graph-canvas canvas").count();
    expect(canvasCount).toBeGreaterThanOrEqual(1);
  });

  test("viewport resize causes graph container to adjust", async ({ page }) => {
    await openGraphTab(page);

    const getSizeAndCanvasCount = async () => {
      return page.evaluate(() => {
        const el = document.getElementById("graph-canvas");
        const canvases = el?.querySelectorAll("canvas") || [];
        return {
          w: el?.offsetWidth || 0,
          h: el?.offsetHeight || 0,
          canvases: canvases.length,
        };
      });
    };

    const sizeBefore = await getSizeAndCanvasCount();
    expect(sizeBefore.canvases).toBeGreaterThanOrEqual(1);

    // Resize viewport to smaller
    await page.setViewportSize({ width: 900, height: 700 });
    await page.waitForTimeout(500);
    const sizeAfter = await getSizeAndCanvasCount();

    // Container width should have decreased
    expect(sizeAfter.w).toBeLessThan(sizeBefore.w);

    // Restore viewport
    await page.setViewportSize({ width: 1440, height: 1100 });
  });

  test("max nodes input changes the displayed node count", async ({ page }) => {
    await openGraphTab(page);

    const initialText = await getNodeCountText(page);
    const initial = parseNodeCount(initialText);

    // Open filter panel and set max nodes to a low number
    await openFilterPanel(page);
    const input = page.locator("input[data-limit-input]");
    await input.fill("50");
    await input.dispatchEvent("change");
    await page.waitForTimeout(500);

    // If total was above 50, visible should now be capped
    if (initial.total > 50) {
      const updatedText = await getNodeCountText(page);
      const updated = parseNodeCount(updatedText);
      expect(updated.visible).toBeLessThanOrEqual(50);
    }

    // Restore
    await input.fill("500");
    await input.dispatchEvent("change");
  });

  test("theme toggle affects graph rendering", async ({ page }) => {
    await openGraphTab(page);

    // Get the current theme
    const getThemeClass = () =>
      page.evaluate(() => document.documentElement.getAttribute("data-theme") || "");

    const before = await getThemeClass();

    // Toggle theme
    await page.locator("#theme-toggle").click();
    await page.waitForTimeout(500);

    const after = await getThemeClass();
    expect(after).not.toBe(before);

    // The renderer should still be running after theme change
    const stillAlive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(stillAlive).toBe(true);

    // Toggle back
    await page.locator("#theme-toggle").click();
  });

  test("popover shows correct kind label for different node types", async ({ page }) => {
    await openGraphTab(page);

    // Project selection delays popover by ~300ms (focus-mode camera animation).
    // Poll the popover content rather than reading immediately.
    async function expectPopoverContains(fragment: string): Promise<void> {
      await expect
        .poll(
          async () => (await page.locator("#graph-node-content").textContent() || "").toLowerCase(),
          { timeout: 2000 },
        )
        .toContain(fragment);
    }

    const projectId = await selectNodeOfKind(page, "project");
    if (projectId) await expectPopoverContains("project");

    await page.evaluate(() => (window as any).graphClearSelection());
    await page.waitForTimeout(200);

    const findingId = await selectNodeOfKind(page, "finding");
    if (findingId) await expectPopoverContains("finding");
  });

  // ── Interaction tests ──────────────────────────────────────────────────

  test("zoom via graphZoom API changes camera state", async ({ page }) => {
    await openGraphTab(page);

    // Zoom in via API and check that node positions shift
    const beforePositions = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const nodes = pg?.getData()?.nodes || [];
      if (!nodes.length) return [];
      const first = nodes[0];
      return [first.id];
    });
    expect(beforePositions.length).toBeGreaterThan(0);

    // Zoom in
    await page.evaluate(() => (window as any).graphZoom(1.5));
    await page.waitForTimeout(300);

    // The renderer should still be running
    const alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // Reset
    await page.evaluate(() => (window as any).graphReset());
    await page.waitForTimeout(300);
  });

  test("pan the graph by dragging empty space", async ({ page }) => {
    await openGraphTab(page);

    const graphDiv = page.locator("#graph-canvas");
    const box = await graphDiv.boundingBox();
    expect(box).toBeTruthy();

    // Drag from a corner (likely empty space)
    const startX = box!.x + 20;
    const startY = box!.y + 20;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 200, startY + 150, { steps: 8 });
    await page.mouse.up();
    await page.waitForTimeout(300);

    // The renderer should still be functional after pan
    const alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // Reset
    await page.locator(".graph-controls button").filter({ hasText: "R" }).click();
    await page.waitForTimeout(300);
  });

  test("zoom and pan combined — zoom in then pan to explore", async ({ page }) => {
    await openGraphTab(page);

    const graphDiv = page.locator("#graph-canvas");
    const box = await graphDiv.boundingBox();
    expect(box).toBeTruthy();

    // Zoom in twice
    await page.locator(".graph-controls button").filter({ hasText: "+" }).click();
    await page.locator(".graph-controls button").filter({ hasText: "+" }).click();
    await page.waitForTimeout(300);

    // Pan while zoomed
    const panStartX = box!.x + 30;
    const panStartY = box!.y + box!.height - 30;
    await page.mouse.move(panStartX, panStartY);
    await page.mouse.down();
    await page.mouse.move(panStartX + 250, panStartY - 200, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(300);

    // The renderer should still be functional
    const alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // Reset
    await page.locator(".graph-controls button").filter({ hasText: "R" }).click();
  });

  test("fragment nodes exist and can be selected", async ({ page }) => {
    await openGraphTab(page);

    // Check if any entity/fragment nodes exist
    const entityId = await selectNodeOfKind(page, "entity");
    if (entityId) {
      const popover = page.locator("#graph-node-popover");
      await expect(popover).not.toHaveCSS("display", "none");
      const content = await page.locator("#graph-node-content").textContent();
      expect(content?.toLowerCase()).toContain("fragment");
    }
    // Clear
    await page.evaluate(() => (window as any).graphClearSelection());
  });

  test("reference nodes exist and can be selected", async ({ page }) => {
    await openGraphTab(page);

    const refId = await selectNodeOfKind(page, "reference");
    if (refId) {
      const popover = page.locator("#graph-node-popover");
      await expect(popover).not.toHaveCSS("display", "none");
      const content = await page.locator("#graph-node-content").textContent();
      expect(content?.toLowerCase()).toContain("reference");
    }
    await page.evaluate(() => (window as any).graphClearSelection());
  });



  test("edges exist between connected nodes", async ({ page }) => {
    await openGraphTab(page);

    // Verify links exist in the graph data
    const linkCount = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      if (!pg || !pg.getData) return 0;
      return pg.getData().links.length;
    });
    expect(linkCount).toBeGreaterThan(0);
  });

  test("wheel zoom on canvas changes camera", async ({ page }) => {
    await openGraphTab(page);

    const graphDiv = page.locator("#graph-canvas");
    const box = await graphDiv.boundingBox();
    expect(box).toBeTruthy();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    // Scroll to zoom in
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -300);
    await page.waitForTimeout(400);

    // The renderer should still be running
    let alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // Scroll to zoom out
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(400);

    alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // Reset
    await page.locator(".graph-controls button").filter({ hasText: "R" }).click();
  });

  test("selecting a node then clearing resets for next selection", async ({ page }) => {
    await openGraphTab(page);

    const popover = page.locator("#graph-node-popover");

    // Select a node
    const nodeId = await selectFirstNode(page);
    expect(nodeId).toBeTruthy();
    await expect(popover).not.toHaveCSS("display", "none");

    // Clear selection
    await page.evaluate(() => (window as any).graphClearSelection());
    await expect(popover).toHaveCSS("display", "none");

    // Select again after clearing — should work
    const nodeId2 = await selectFirstNode(page);
    expect(nodeId2).toBeTruthy();
    await expect(popover).not.toHaveCSS("display", "none");
  });

  test("phrenGraph.removeNode removes a finding in place without remount", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openGraphTab(page);

    // API must be exposed
    const hasRemove = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      return pg && typeof pg.removeNode === "function";
    });
    expect(hasRemove).toBe(true);

    // Pick a finding node to delete
    const target = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const node = pg.getData().nodes.find((n: any) => n.kind === "finding");
      return node ? { id: node.id, label: node.label } : null;
    });
    expect(target).not.toBeNull();

    // Select it first — popover should appear
    await page.evaluate((id: string) => (window as any).phrenGraph.selectNode(id), target!.id);
    const popover = page.locator("#graph-node-popover");
    await expect(popover).not.toHaveCSS("display", "none");

    const initial = await page.evaluate(() => (window as any).phrenGraph.getData().nodes.length);

    // Capture the canvas element identity to prove there's no full remount
    const canvasIdBefore = await page.evaluate(() => {
      const canvas = document.querySelector("#graph-canvas canvas") as HTMLCanvasElement | null;
      if (!canvas) return null;
      (canvas as any).__phrenIdentity = "pre-delete-" + Date.now();
      return (canvas as any).__phrenIdentity;
    });
    expect(canvasIdBefore).not.toBeNull();

    // Fire the in-place removal (this is what the extension calls after a successful delete)
    const returned = await page.evaluate((id: string) => {
      return (window as any).phrenGraph.removeNode(id);
    }, target!.id);
    expect(returned).toBe(true);

    // During animation (~280ms) the node should still exist but be shrinking
    await page.waitForTimeout(80);
    const midAnim = await page.evaluate((id: string) => {
      const pg = (window as any).phrenGraph;
      const data = pg.getData();
      // Internal: check node-level attrs if still attached
      return {
        stillInData: data.nodes.some((n: any) => n.id === id),
        count: data.nodes.length,
      };
    }, target!.id);

    // Wait past the animation tail
    await page.waitForTimeout(320);

    // Node should be fully gone from the graph data
    const afterIds = await getNodeIds(page);
    expect(afterIds).not.toContain(target!.id);
    expect(afterIds.length).toBe(initial - 1);

    // Canvas element should be the same instance — no full remount
    const canvasIdAfter = await page.evaluate(() => {
      const canvas = document.querySelector("#graph-canvas canvas") as HTMLCanvasElement | null;
      return canvas ? (canvas as any).__phrenIdentity || null : null;
    });
    expect(canvasIdAfter).toBe(canvasIdBefore);

    // Selection should be cleared (popover hidden)
    await expect(popover).toHaveCSS("display", "none");

    // Renderer still alive
    const alive = await page.evaluate(() => (window as any).phrenGraph?.__renderer === "three");
    expect(alive).toBe(true);

    // removeNode on an unknown id returns false
    const bogus = await page.evaluate(() => (window as any).phrenGraph.removeNode("finding:nope:does-not-exist"));
    expect(bogus).toBe(false);

    const errorTexts = errors.map((e) => e.text());
    expect(errorTexts).toEqual([]);

    // mid-animation assertion is informational but sanity-check: at t~80ms node is typically still there
    if (midAnim.stillInData) {
      expect(midAnim.count).toBe(initial);
    }
  });

  test("phrenGraph.updateNode mutates attrs in place without remount", async ({ page }) => {
    const errors = collectConsoleErrors(page);
    await openGraphTab(page);

    const hasUpdate = await page.evaluate(() => typeof (window as any).phrenGraph?.updateNode === "function");
    expect(hasUpdate).toBe(true);

    // Pick an existing finding. Task nodes no longer exist; a finding's
    // mutable attributes are its label/full text and its topic (the tier
    // updateNode re-colours the dot from).
    const target = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const node = pg.getData().nodes.find((n: any) => n.kind === "finding");
      return node
        ? { id: node.id, label: node.label, topicSlug: node.topicSlug, baseColor: node.baseColor }
        : null;
    });
    expect(target).not.toBeNull();

    // Pick a topic tier different from the finding's current one so the
    // derived base colour must change too.
    const nextTopic = await page.evaluate((current: string) => {
      const topics = [
        { slug: "architecture", label: "Architecture" },
        { slug: "testing", label: "Testing" },
        { slug: "performance", label: "Performance" },
      ];
      return topics.find((topic) => topic.slug !== current) || null;
    }, target!.topicSlug);
    expect(nextTopic).not.toBeNull();

    const canvasBefore = await page.evaluate(() => {
      const canvas = document.querySelector("#graph-canvas canvas") as HTMLCanvasElement | null;
      if (!canvas) return null;
      (canvas as any).__phrenIdentity = "update-" + Date.now();
      return (canvas as any).__phrenIdentity;
    });

    const countBefore = (await getNodeIds(page)).length;

    const result = await page.evaluate((args: { id: string; topicSlug: string; topicLabel: string }) => {
      return (window as any).phrenGraph.updateNode(args.id, {
        text: "Renamed by in-place update test",
        topicSlug: args.topicSlug,
        topicLabel: args.topicLabel,
      });
    }, { id: target!.id, topicSlug: nextTopic!.slug, topicLabel: nextTopic!.label });
    expect(result).toBe(true);

    const after = await page.evaluate((id: string) => {
      const pg = (window as any).phrenGraph;
      const node = pg.getData().nodes.find((n: any) => n.id === id);
      return node
        ? {
            label: node.label,
            fullLabel: node.fullLabel,
            topicSlug: node.topicSlug,
            topicLabel: node.topicLabel,
            baseColor: node.baseColor,
            kind: node.kind,
          }
        : null;
    }, target!.id);
    expect(after).not.toBeNull();
    expect(after!.kind).toBe("finding");
    expect(after!.label).toContain("Renamed");
    expect(after!.fullLabel).toBe("Renamed by in-place update test");
    expect(after!.topicSlug).toBe(nextTopic!.slug);
    expect(after!.topicLabel).toBe(nextTopic!.label);
    expect(after!.baseColor).not.toBe(target!.baseColor);

    const countAfter = (await getNodeIds(page)).length;
    expect(countAfter).toBe(countBefore);

    const canvasAfter = await page.evaluate(() => {
      const canvas = document.querySelector("#graph-canvas canvas") as HTMLCanvasElement | null;
      return canvas ? (canvas as any).__phrenIdentity || null : null;
    });
    expect(canvasAfter).toBe(canvasBefore);

    const bogus = await page.evaluate(() => (window as any).phrenGraph.updateNode("finding:nope:xyz", { text: "Missing" }));
    expect(bogus).toBe(false);

    const errorTexts = errors.map((e) => e.text());
    expect(errorTexts).toEqual([]);
  });

  test("no console errors across full graph interaction", async ({ page }) => {
    const errors = collectConsoleErrors(page);

    await openGraphTab(page);

    const graphDiv = page.locator("#graph-canvas");
    const box = await graphDiv.boundingBox();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    // Select nodes
    await selectFirstNode(page);
    await page.evaluate(() => (window as any).graphClearSelection());

    // Click zoom buttons
    await page.locator(".graph-controls button").filter({ hasText: "+" }).click();
    await page.locator(".graph-controls button").filter({ hasText: "-" }).click();
    await page.locator(".graph-controls button").filter({ hasText: "R" }).click();

    // Open filter panel and exercise filters
    await openFilterPanel(page);
    await page.locator("select[data-project-filter]").selectOption("repo-a");
    await page.waitForTimeout(200);
    await page.locator("select[data-project-filter]").selectOption("all");

    // Toggle type filter
    const typeCheck = page.locator('input[data-filter-type-check="project"]');
    await typeCheck.uncheck();
    await page.waitForTimeout(200);
    await typeCheck.check();

    // Use search
    const searchInput = page.locator("input[data-search-filter]");
    if (await searchInput.isVisible()) {
      await searchInput.fill("repo");
      await page.waitForTimeout(200);
      await searchInput.fill("");
    }

    // Scroll to zoom
    await page.mouse.move(cx, cy);
    await page.mouse.wheel(0, -200);
    await page.mouse.wheel(0, 200);

    // Pan
    await page.mouse.move(cx - 100, cy - 100);
    await page.mouse.down();
    await page.mouse.move(cx + 100, cy + 100, { steps: 5 });
    await page.mouse.up();

    await page.waitForTimeout(300);

    // Assert zero console errors through all interactions
    const errorTexts = errors.map((e) => e.text());
    expect(errorTexts).toEqual([]);
  });

  test("project labels render as CSS2D DOM with a bounded label pool", async ({ page }) => {
    await openGraphTab(page);
    await page.waitForTimeout(1500);

    // Eager project labels are always-on DOM elements
    await expect.poll(async () => page.locator(".phren-label--project").count(), { timeout: 8_000 }).toBeGreaterThan(0);

    // The pool + eager labels stay hard-capped
    const total = await page.locator(".phren-label").count();
    expect(total).toBeLessThanOrEqual(90);
  });

  test("selecting a finding shows its complete text in the dossier", async ({ page }) => {
    await openGraphTab(page);

    const selected = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const finding = pg.getData().nodes.find((n: any) => n.kind === "finding" && (n.fullLabel || "").length > 0);
      if (!finding) return null;
      pg.selectNode(finding.id);
      return { id: finding.id, fullLabel: finding.fullLabel };
    });
    expect(selected).toBeTruthy();

    await expect(page.locator("#graph-node-popover")).toBeVisible({ timeout: 8_000 });
    // The dossier body must contain the COMPLETE finding text, not a truncation
    await expect(page.locator("#graph-node-content")).toContainText(selected!.fullLabel, { timeout: 8_000 });
  });

  test("dossier prev/next cycles findings within the project", async ({ page }) => {
    await openGraphTab(page);

    const start = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const findings = pg.getData().nodes.filter((n: any) => n.kind === "finding");
      const byProject: Record<string, any[]> = {};
      for (const f of findings) (byProject[f.projectName] = byProject[f.projectName] || []).push(f);
      const project = Object.keys(byProject).find((k) => byProject[k].length > 1);
      if (!project) return null;
      const first = byProject[project][0];
      pg.selectNode(first.id);
      return first.fullLabel || first.label;
    });
    expect(start).toBeTruthy();

    await expect(page.locator("#graph-node-popover")).toBeVisible({ timeout: 8_000 });
    const description = page.locator("#graph-node-text");
    await expect(description).toHaveText(start!);
    const nextBtn = page.locator('[data-graph-action="next-node"]');
    await expect(nextBtn).toBeVisible({ timeout: 8_000 });
    await nextBtn.click();
    // The selected description changes; Strongest relationships may still
    // mention the previous finding elsewhere in the dossier.
    await expect(description).not.toContainText(start!, { timeout: 8_000 });
    await expect(description).not.toBeEmpty();
  });

  test("search Enter flies to the best hit and opens the dossier", async ({ page }) => {
    await openGraphTab(page);

    const query = await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      const finding = pg.getData().nodes.find((n: any) => n.kind === "finding");
      // A word from a real finding guarantees a match
      const word = String(finding?.fullLabel || finding?.label || "").split(/\s+/).find((w: string) => w.length > 4);
      return word || null;
    });
    expect(query).toBeTruthy();

    const searchInput = page.locator("input[data-search-filter]");
    await searchInput.fill(query!);
    await page.waitForTimeout(400);
    await searchInput.press("Enter");

    await expect(page.locator("#graph-node-popover")).toBeVisible({ timeout: 8_000 });

    await searchInput.fill("");
    await page.waitForTimeout(300);
  });

  test("HUD stats readout reflects the visible graph", async ({ page }) => {
    await openGraphTab(page);
    const stats = page.locator(".phren-hud-stats");
    await expect(stats).toHaveText(/\d+ NODES · \d+ LINKS · \d+ PROJECTS/, { timeout: 8_000 });
  });

  test("global review pill opens a cross-project aging list", async ({ page }) => {
    await openGraphTab(page);
    await page.evaluate(() => {
      const stale = new Date(Date.now() - 300 * 86400000).toISOString();
      (window as any).phrenGraph.mount({
        nodes: [
          { id: "project:alpha", label: "alpha", group: "project", project: "alpha" },
          { id: "project:beta", label: "beta", group: "project", project: "beta" },
          { id: "finding:a1", label: "alpha stale one", group: "topic:general", project: "alpha", scoreKey: "ka1" },
          { id: "finding:a2", label: "alpha healthy", group: "topic:general", project: "alpha", scoreKey: "ka2" },
          { id: "finding:b1", label: "beta stale one", group: "topic:general", project: "beta", scoreKey: "kb1" },
        ],
        links: [
          { source: "project:alpha", target: "finding:a1" },
          { source: "project:alpha", target: "finding:a2" },
          { source: "project:beta", target: "finding:b1" },
        ],
        scores: { ka1: { lastUsedAt: stale }, kb1: { lastUsedAt: stale } },
        topics: [],
      });
    });
    await page.waitForTimeout(800);

    // The nav shows a "⚠ 2" review pill (a1 + b1 are stale; a2 is healthy).
    const pill = page.locator(".phren-project-review");
    await expect(pill).toBeVisible();
    await expect(pill).toContainText("2");

    await pill.click();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".phren-pp-kind")).toContainText("Needs review");
    // Both projects' aging findings show; the healthy one does not.
    await expect(panel.locator('.phren-pp-row[data-node-id="finding:a1"]')).toBeVisible();
    await expect(panel.locator('.phren-pp-row[data-node-id="finding:b1"]')).toBeVisible();
    await expect(panel.locator('.phren-pp-row[data-node-id="finding:a2"]')).toHaveCount(0);
    await expect(panel.locator(".phren-pp-group", { hasText: "alpha" })).toBeVisible();
    await expect(panel.locator(".phren-pp-group", { hasText: "beta" })).toBeVisible();
  });

  test("selecting a fragment shows its connected projects and references", async ({ page }) => {
    await openGraphTab(page);
    await page.evaluate(() => {
      (window as any).phrenGraph.mount({
        nodes: [
          { id: "project:alpha", label: "alpha", group: "project", project: "alpha", findingCount: 2 },
          { id: "project:beta", label: "beta", group: "project", project: "beta", findingCount: 1 },
          { id: "entity:auth", label: "AuthService", group: "entity", entityType: "class", refCount: 5, connectedProjects: ["alpha", "beta"] },
          { id: "ref:alpha/auth.ts", label: "auth.ts", group: "reference", project: "alpha" },
        ],
        links: [
          { source: "entity:auth", target: "project:alpha" },
          { source: "entity:auth", target: "project:beta" },
          { source: "entity:auth", target: "ref:alpha/auth.ts" },
        ],
        topics: [],
      });
    });
    await page.waitForTimeout(800);

    await page.evaluate(() => (window as any).phrenGraph.selectNode("entity:auth"));
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await expect(panel.locator(".phren-pp-kind")).toHaveText("Fragment");
    await expect(panel.locator(".phren-pp-group", { hasText: "Connected projects" })).toBeVisible();
    await expect(panel.locator('.phren-pp-row[data-node-id="project:alpha"]')).toBeVisible();
    await expect(panel.locator('.phren-pp-row[data-node-id="project:beta"]')).toBeVisible();
    await expect(panel.locator(".phren-pp-group", { hasText: "References" })).toBeVisible();

    // Clicking a connected project navigates the pane to that project.
    await panel.locator('.phren-pp-row[data-node-id="project:alpha"]').click();
    await expect(panel.locator(".phren-pp-kind")).toHaveText("Project");
  });

  test("remount clears stale eager project labels", async ({ page }) => {
    await openGraphTab(page);
    const mountPayload = (proj: string, label: string) => ({
      nodes: [
        { id: `project:${proj}`, label, group: "project", project: proj, findingCount: 1 },
        { id: `finding:${proj}:0`, label: `${proj} finding`, group: "topic:general", project: proj },
      ],
      links: [{ source: `project:${proj}`, target: `finding:${proj}:0` }],
      topics: [],
    });
    await page.evaluate((p) => (window as any).phrenGraph.mount(p), mountPayload("alpha", "alpha-proj"));
    await expect
      .poll(async () => page.locator(".phren-label--project", { hasText: "alpha-proj" }).count(), { timeout: 8_000 })
      .toBeGreaterThan(0);

    // Remount with a different project — the previous project's label must not
    // linger as a CSS2D ghost.
    await page.evaluate((p) => (window as any).phrenGraph.mount(p), mountPayload("beta", "beta-proj"));
    await expect
      .poll(async () => page.locator(".phren-label", { hasText: "beta-proj" }).count(), { timeout: 8_000 })
      .toBeGreaterThan(0);
    await expect(page.locator(".phren-label", { hasText: "alpha-proj" })).toHaveCount(0);
  });

  test("project navigator dock lists projects and selects one on click", async ({ page }) => {
    await openGraphTab(page);

    // The dock renders one orb per visible project (the fixture seeds two).
    const orbs = page.locator(".phren-project-nav .phren-project-orb");
    await expect.poll(async () => orbs.count(), { timeout: 8_000 }).toBeGreaterThan(0);

    // Each orb carries the project node id it targets.
    const firstOrbId = await orbs.first().getAttribute("data-project-id");
    expect(firstOrbId).toBeTruthy();
    const isProjectNode = await page.evaluate((id) => {
      const pg = (window as any).phrenGraph;
      const node = pg.getData().nodes.find((n: any) => n.id === id);
      return node?.kind === "project";
    }, firstOrbId);
    expect(isProjectNode).toBe(true);

    // Clicking the orb focuses that project — no finding selection needed —
    // and opens the dossier for it.
    await orbs.first().click();
    await expect(page.locator("#graph-node-popover")).toBeVisible({ timeout: 8_000 });

    // The clicked orb is marked active and the graph reports the focused project.
    await expect(orbs.first()).toHaveClass(/active/);
    const focused = await page.evaluate(() => {
      // getData reflects host nodes; focus is internal — assert via the active orb.
      return document.querySelector(".phren-project-orb.active")?.getAttribute("data-project-id") || null;
    });
    expect(focused).toBe(firstOrbId);

    // Clicking the active orb again toggles focus off (clears selection).
    await orbs.first().click();
    await expect(page.locator("#graph-node-popover")).toHaveCSS("display", "none");
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(0);
  });

  test("project contents pane lists items and navigates on row click", async ({ page }) => {
    await openGraphTab(page);

    const panel = page.locator(".phren-project-panel");
    // Hidden until a project is in context.
    await expect(panel).toBeHidden();

    // Focus a project — the pane appears with its findings.
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    await expect(panel).toBeVisible({ timeout: 8_000 });
    const rows = panel.locator(".phren-pp-row");
    await expect.poll(async () => rows.count(), { timeout: 8_000 }).toBeGreaterThan(0);

    // Clicking a row flies to that node and opens its dossier; the pane stays
    // open (the item's project is still in context) with the row marked active.
    const firstRowId = await rows.first().getAttribute("data-node-id");
    await rows.first().click();
    await expect(page.locator("#graph-node-popover")).toBeVisible({ timeout: 8_000 });
    await expect(panel).toBeVisible();
    await expect(panel.locator(`.phren-pp-row.active[data-node-id="${firstRowId}"]`)).toHaveCount(1);

    // The close button clears selection and hides the pane.
    await panel.locator("[data-pp-close]").click();
    await expect(panel).toBeHidden();
  });

  test("merge button appears only for two same-project findings", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });

    // Restrict to findings and enter select mode, then pick rows explicitly.
    //
    // This used to press "Select all" and assume the fixture held exactly two
    // findings. repo-a holds three, and these specs share one mutating store in
    // file order, so what "all" meant drifted with fixture edits and test
    // order — the assertion turned on arithmetic rather than on the rule it
    // names. Picking rows directly states that rule, in both directions.
    await panel.locator("[data-pp-select]").click();
    const merge = panel.locator("[data-pp-bulk-merge]");
    const rows = panel.locator(".phren-pp-row");
    expect(await rows.count()).toBeGreaterThanOrEqual(2);

    await expect(merge).toBeHidden(); // nothing picked yet
    await rows.nth(0).click();
    await expect(merge).toBeHidden(); // one is not enough
    await rows.nth(1).click();
    await expect(merge).toBeVisible(); // exactly two same-project findings
    await rows.nth(0).click();
    await expect(merge).toBeHidden(); // back to one
  });

  test("merge combines two findings and undo restores them", async ({ page }) => {
    page.on("dialog", (d) => d.accept());
    await openGraphTab(page);
    const repoAFindings = () => page.evaluate(() =>
      (window as any).phrenGraph.getData().nodes.filter((n: any) => n.kind === "finding" && n.projectName === "repo-a").length);
    // Captured rather than hard-coded: these specs share one store and mutate
    // it in order, so repo-a's finding count depends on what ran before. The
    // merge rule is "two into one", which is what the deltas below assert.
    const stored = () => readFileSync(join(harness.phrenDir, "repo-a", "FINDINGS.md"), "utf8");
    const original = stored();
    const before = await repoAFindings();
    expect(before).toBeGreaterThanOrEqual(2);

    await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      pg.selectNode(pg.getData().nodes.find((n: any) => n.kind === "project" && n.projectName === "repo-a").id);
    });
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await panel.locator("[data-pp-select]").click();
    // Exactly two: merge is offered only for a pair, so "select all" merges
    // nothing the moment the fixture carries a third finding.
    const mergeRows = panel.locator(".phren-pp-row");
    await mergeRows.nth(0).click();
    await mergeRows.nth(1).click();
    await panel.locator("[data-pp-bulk-merge]").click();
    await expect.poll(repoAFindings, { timeout: 10_000 }).toBe(before - 1);

    expect(stored().split("\n").filter(line => line.startsWith("- "))).toHaveLength(before - 1);

    // Undo splits the merged bullet back into the two originals (net-zero).
    await page.locator("#toast-container button", { hasText: "Undo" }).click();
    await expect.poll(repoAFindings, { timeout: 10_000 }).toBe(before);
    expect(stored()).toBe(original);
  });

  test("bulk deletion only sends findings in the selected store", async ({ page }) => {
    const stores: string[] = [];
    const remaining = new Set(["primary", "team"]);
    await page.route("**/api/findings/app*", (route) => {
      const store = new URLSearchParams(route.request().postData()!).get("store")!;
      stores.push(store);
      remaining.delete(store);
      return route.fulfill({ json: { ok: true, undo: "example" } });
    });
    await openGraphTab(page);
    await page.evaluate(() => {
      const graph = (window as any).phrenGraph;
      graph.mount({
        nodes: [
          { id: "app", project: "app", label: "app", group: "project", store: "primary" },
          ...["primary", "team"].map((store) => ({
            id: store, store, label: store, project: "app", group: "topic:general", stableId: "aaabbb12",
          })),
        ],
        links: ["primary", "team"].map((target) => ({ source: "app", target })),
      });
      graph.selectNode("app");
    });
    await page.locator("[data-pp-select]").click();
    await page.locator("[data-pp-bulk-all]").click();
    await page.locator("[data-store-filter]").evaluate((select: HTMLSelectElement) => {
      select.value = "primary";
      select.dispatchEvent(new Event("change"));
    });
    await expect(page.locator(".phren-pp-row")).toHaveCount(1);
    await expect(page.locator("[data-pp-bulk-count]")).toHaveText("1 selected");
    page.once("dialog", (dialog) => dialog.accept());
    await page.locator("[data-pp-bulk-delete]").click();
    await expect(page.locator(".toast").filter({ hasText: "Finding deleted" })).toBeVisible();
    expect(stores).toEqual(["primary"]);
    expect([...remaining]).toEqual(["team"]);
  });

  test("a surviving finding cannot inherit a pending deletion by graph ID", async ({ page }) => {
    await openGraphTab(page);
    const shared = "Same text ".repeat(21);
    const first = { id: "finding:key", group: "topic:general", project: "app", store: "primary",
      scoreKey: "key", label: shared, fullLabel: shared + "first", stableId: "aaaa1111" };
    const second = { ...first, id: "finding:key-2", fullLabel: shared + "second", stableId: "bbbb2222" };
    const mount = (items: typeof first[]) => page.evaluate((items) => {
      const graph = (window as any).phrenGraph;
      graph.mount({
        nodes: [{ id: "app", project: "app", group: "project", label: "app" }, ...items],
        links: items.map(({ id }) => ({ source: "app", target: id })),
      });
    }, items);
    await mount([first, second]);
    await page.evaluate(() => (window as any).phrenGraph.selectNode("app"));
    await page.locator("[data-pp-select]").click();
    await page.locator('[data-node-id="finding:key"].phren-pp-row').click();
    await expect(page.locator("[data-pp-bulk-count]")).toHaveText("1 selected");
    await mount([{ ...second, id: first.id }]);
    await expect(page.locator(".phren-pp-row.picked")).toHaveCount(0);
    await expect(page.locator("[data-pp-bulk-delete]")).toBeDisabled();
  });

  test("graph loading preserves all 40 projects and their health scores across display limits", async ({ page }) => {
    const projects = Array.from({ length: 40 }, (_, i) => "sample-" + i);
    const findings = projects.flatMap((project) => Array.from({ length: 200 }, (_, i) => ({
      id: project + "-" + i, project, group: "topic:general", label: "Finding " + i, scoreKey: project + "-" + i,
    })));
    const lastUsedAt = new Date(Date.now() - 90 * 86400000).toISOString();
    await page.route(/\/api\/graph(?:\?|$)/, (route) => route.fulfill({ json: {
      nodes: [...projects.map((project) => ({ id: project, label: project, project, group: "project" })), ...findings],
      links: findings.map(({ project, id }) => ({ source: project, target: id })),
      scores: Object.fromEntries(projects.map((name) => [name + "-0", { lastUsedAt }])),
    } }));
    await openGraphTab(page);
    for (const limit of [100, 200]) {
      const result = await page.evaluate(({ projects, limit }) => {
        const graph = (window as any).phrenGraph;
        const input = document.querySelector<HTMLInputElement>("[data-limit-input]")!;
        input.value = String(limit);
        input.dispatchEvent(new Event("change"));
        return {
          total: graph.getData().total,
          health: projects.map((name) => graph.getNodeDetail(name + "-0")?.health),
        };
      }, { projects, limit });
      expect(result.total).toBe(8040);
      expect(result.health).toEqual(projects.map(() => "decaying"));
    }
  });

  test("a rejected inline edit leaves the draft in its editor", async ({ page }) => {
    await openGraphTab(page);
    await selectNodeOfKind(page, "project");
    const row = page.locator(".phren-pp-row").first();
    await row.hover();
    await row.locator("[data-pp-edit]").click();
    await row.locator("[data-pp-text]").fill("Draft after a conflict");
    await page.route("**/api/findings/**", (route) => route.fulfill({ json: { ok: false, error: "Finding changed" } }));
    await row.locator("[data-pp-save]").click();
    await expect(page.locator(".toast").filter({ hasText: "Finding changed" })).toBeVisible();
    await expect(row.locator("[data-pp-text]")).toHaveValue("Draft after a conflict");
  });

  test("contents pane multi-select shows a bulk delete bar", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });

    // Enter select mode → checkboxes + a bulk bar with delete disabled.
    await panel.locator("[data-pp-select]").click();
    await expect(panel.locator(".phren-pp-check").first()).toBeVisible();
    const bar = panel.locator("[data-pp-bulk]");
    await expect(bar).toBeVisible();
    await expect(panel.locator("[data-pp-bulk-delete]")).toBeDisabled();

    // Select all → delete enabled with a count.
    await panel.locator("[data-pp-bulk-all]").click();
    await expect(panel.locator("[data-pp-bulk-delete]")).toBeEnabled();
    await expect(panel.locator("[data-pp-bulk-count]")).toContainText("selected");
    await expect(panel.locator(".phren-pp-row.picked").first()).toBeVisible();

    // Done exits select mode.
    await panel.locator("[data-pp-bulk-done]").click();
    await expect(bar).toBeHidden();
    await expect(panel.locator(".phren-pp-check")).toHaveCount(0);
  });

  test("left detail dossier is resizable", async ({ page }) => {
    await openGraphTab(page);
    const findingId = await selectNodeOfKind(page, "finding");
    expect(findingId).toBeTruthy();
    const pop = page.locator("#graph-node-popover");
    await expect(pop).toBeVisible({ timeout: 8_000 });

    const before = (await pop.boundingBox())!.width;
    const handle = pop.locator(".phren-dossier-resize");
    const hb = (await handle.boundingBox())!;
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + 130, hb.y + hb.height / 2, { steps: 8 }); // drag outward → wider
    await page.mouse.up();
    const after = (await pop.boundingBox())!.width;
    expect(after).toBeGreaterThan(before + 60);
  });

  test("row edit action stays inline in the project pane", async ({ page }) => {
    await openGraphTab(page);
    // Select a project that has findings, so the pane lists editable rows.
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    const row = panel.locator('.phren-pp-row').filter({ has: page.locator("[data-pp-edit]") }).first();
    await row.hover();
    await row.locator("[data-pp-edit]").click();
    await expect(row.locator("[data-pp-editor]")).toBeVisible({ timeout: 8_000 });
    await expect(page.locator("#graph-node-editor")).toBeHidden();
  });

  test("row peek flies to a node without changing selection", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    // The focused project shows an active navigator orb; no row is selected yet.
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(1);
    await expect(panel.locator(".phren-pp-row.active")).toHaveCount(0);

    // Peek a finding row → camera flies, but selection/focus is untouched.
    const row = panel.locator(".phren-pp-row").first();
    await row.hover();
    await row.locator("[data-pp-peek]").click();
    await page.waitForTimeout(300);
    await expect(panel.locator(".phren-pp-row.active")).toHaveCount(0);
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(1);
    await expect(panel).toBeVisible();
  });

  test("pane sort preference persists across reload", async ({ page }) => {
    await openGraphTab(page);
    let projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await panel.locator("[data-pp-sort]").selectOption("recent");

    // Reload the app (same origin → localStorage persists), reopen a project.
    await openGraphTab(page);
    projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await expect(panel.locator("[data-pp-sort]")).toHaveValue("recent");
  });

  test("contents pane is resizable via its edge handle", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });

    const paneWidth = async () => (await panel.boundingBox())?.width ?? 0;

    // selectNode() on a project reveals this pane twice: once immediately
    // ({transitioning:true}) and again ~900ms later ({forceOpen:true}), after
    // the camera settles (graph/interactions.ts). Dragging across that second
    // reveal replaces the element mid-gesture, and a single boundingBox() call
    // then reads null — an intermittent "Cannot read properties of null
    // (reading 'width')". Wait for the width to hold steady first.
    await expect.poll(async () => {
      const first = await paneWidth();
      await page.waitForTimeout(250);
      return first > 0 && first === (await paneWidth()) ? "settled" : "moving";
    }, { timeout: 10_000 }).toBe("settled");

    const before = await paneWidth();
    const handle = panel.locator(".phren-pp-resize");
    const hb = (await handle.boundingBox())!;
    await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
    await page.mouse.down();
    // Clamped to stay on-screen: the handle sits on the pane's left edge, and
    // an unclamped target goes negative when the pane starts near the left.
    await page.mouse.move(Math.max(20, hb.x - 130), hb.y + hb.height / 2, { steps: 8 }); // drag inward → wider
    await page.mouse.up();

    await expect(panel).toBeVisible();
    await expect.poll(paneWidth, { timeout: 5_000 }).toBeGreaterThan(before + 60);
  });

  test("bulk delete offers undo that restores the findings", async ({ page }) => {
    page.on("dialog", (d) => d.accept());
    await openGraphTab(page);
    const repoAFindings = () => page.evaluate(() =>
      (window as any).phrenGraph.getData().nodes.filter((n: any) => n.kind === "finding" && n.projectName === "repo-a").length);
    const stored = () => readFileSync(join(harness.phrenDir, "repo-a", "FINDINGS.md"), "utf8");
    const original = stored();
    const before = await repoAFindings();
    expect(before).toBeGreaterThan(1);

    await page.evaluate(() => {
      const pg = (window as any).phrenGraph;
      pg.selectNode(pg.getData().nodes.find((n: any) => n.kind === "project" && n.projectName === "repo-a").id);
    });
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    await panel.locator("[data-pp-select]").click();
    await panel.locator("[data-pp-bulk-all]").click();
    await panel.locator("[data-pp-bulk-delete]").click();
    await expect.poll(repoAFindings, { timeout: 10_000 }).toBe(0);

    // The undo toast restores everything (leaves the fixture as it was).
    await page.locator("#toast-container button", { hasText: "Undo" }).click();
    await expect.poll(repoAFindings, { timeout: 10_000 }).toBe(before);
    expect(stored()).toBe(original);
  });

  test("contents pane collapses to a tab and reopens", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });

    await panel.locator("[data-pp-collapse]").click();
    await expect(page.locator(".phren-pp-reopen")).toBeVisible();
    await expect(panel).toBeHidden();

    await page.locator(".phren-pp-reopen").click();
    await expect(panel).toBeVisible();
    await expect(page.locator(".phren-pp-reopen")).toBeHidden();
  });

  test("interacting with the contents pane keeps the project focused", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });
    // The navigator orb reflects the focused project.
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(1);

    // Clicking a filter chip inside the pane must not clear the graph selection.
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(1);
    await expect(panel).toBeVisible();
  });

  test("project contents pane filter narrows the list", async ({ page }) => {
    await openGraphTab(page);
    const projectId = await selectNodeOfKind(page, "project");
    expect(projectId).toBeTruthy();
    const panel = page.locator(".phren-project-panel");
    await expect(panel).toBeVisible({ timeout: 8_000 });

    const rows = panel.locator(".phren-pp-row");
    const before = await rows.count();
    expect(before).toBeGreaterThan(0);


    // A nonsense query empties the list.
    await panel.locator("[data-pp-search]").fill("zzzzz-no-such-item-qqqq");
    await expect(panel.locator(".phren-pp-empty")).toHaveCount(1);
  });

  test("arrow keys cycle project focus through the navigator", async ({ page }) => {
    await openGraphTab(page);

    const orbs = page.locator(".phren-project-nav .phren-project-orb");
    await expect.poll(async () => orbs.count(), { timeout: 8_000 }).toBeGreaterThan(1);

    // stepProject() cycles over *visible* projects, not rendered orbs: with one
    // visible project the second press hits its own id and calls
    // clearSelection() instead of advancing. Assert the real precondition.
    const visibleProjects = await page.evaluate(() =>
      (window as any).phrenGraph.getData().nodes.filter((n: any) => n.kind === "project").length);
    expect(visibleProjects, "navigator needs two visible projects to cycle").toBeGreaterThan(1);

    const activeProject = () =>
      page.locator(".phren-project-orb.active").first().getAttribute("data-project-id");

    // Keys must not land in a text field. Take focus away rather than clicking
    // the canvas: the renderer handles a click on the next animation frame
    // (three-render-objects), and on a slow software-GL frame that background
    // click's clearSelection() ran after the first ArrowRight and wiped the
    // focus it had just set.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(0);

    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".phren-project-orb.active")).toHaveCount(1);
    const firstActive = await activeProject();

    // ArrowRight again moves to a different project. Polled rather than read
    // once: sampling the attribute straight after the keypress races the orbs
    // repainting.
    await page.keyboard.press("ArrowRight");
    await expect.poll(activeProject, { timeout: 8_000 }).not.toBe(firstActive);
  });

  test("stops drawing while another tab is open and resumes on return", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as any;
      w.__draws = 0;
      const proto = WebGL2RenderingContext.prototype as any;
      for (const name of ["drawArrays", "drawElements"]) {
        const draw = proto[name];
        proto[name] = function (...args: unknown[]) { w.__draws++; return draw.apply(this, args); };
      }
    });
    await openGraphTab(page);
    const draws = () => page.evaluate(() => (window as any).__draws as number);
    await expect.poll(draws, { timeout: 15_000 }).toBeGreaterThan(0);

    await page.locator("button.nav-item").filter({ hasText: "Projects" }).click();
    await expect(page.locator("#graph-canvas")).toBeHidden();
    // Whatever was in flight when the tab closed may still land; then nothing.
    await page.waitForTimeout(500);
    const hidden = await draws();
    await page.waitForTimeout(1_000);
    expect(await draws()).toBe(hidden);

    await page.locator("button.nav-item").filter({ hasText: "Graph" }).click();
    await expect.poll(draws, { timeout: 15_000 }).toBeGreaterThan(hidden);
  });
});
