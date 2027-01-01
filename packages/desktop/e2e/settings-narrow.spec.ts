import { expect, test } from "@playwright/test";
import { chatRow, linkUi, overviewFrame, startHarness, type Harness } from "./helpers.js";

let h: Harness | undefined;
let unlinkUi: () => void;

const PAGES = ["Appearance", "Notifications", "Approvals", "Release rights", "Keys", "Extensions", "Studio", "About"];

test.beforeAll(() => { unlinkUi = linkUi(); });
test.afterAll(() => { unlinkUi(); });
test.beforeEach(async () => {
  h = await startHarness("settings-narrow", {
    overviewFrames: [overviewFrame([chatRow("fix", "Fix login", "idle")])],
    peer: { name: "build-box-with-a-rather-long-hostname.example.internal" },
  });
});
test.afterEach(async ({ page }) => { await page.close(); await h?.close(); h = undefined; });

for (const width of [360, 390, 420]) {
  test(`every Settings page fits ${width}px wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(h!.url, { waitUntil: "domcontentloaded" });
    await page.locator('.section-pill[data-section="settings"]').click();
    for (const name of PAGES) {
      await page.locator(".settings-tab", { hasText: name }).click();
      await page.waitForTimeout(250);
      await expect(page.locator(".settings-tab.selected")).toHaveText(name);
      const report = await page.evaluate((label) => {
        const doc = document.scrollingElement!;
        const shown = document.querySelector(`.settings-page[data-page="${[...document.querySelectorAll<HTMLElement>(".settings-tab")].find((tab) => tab.textContent === label)!.dataset.page}"]`)!;
        const out: string[] = [];
        for (const e of [...document.querySelectorAll(".settings-tab"), ...shown.querySelectorAll("button, input, select, textarea, a[href]")]) {
          const r = (e as HTMLElement).getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          // A control inside its own horizontal scroller is reachable by scrolling it.
          let p = e.parentElement;
          let scroller: HTMLElement | null = null;
          while (p && p !== document.body) {
            const ox = getComputedStyle(p).overflowX;
            if (ox === "auto" || ox === "scroll") { scroller = p; break; }
            p = p.parentElement;
          }
          if (scroller) {
            const pr = scroller.getBoundingClientRect();
            if (pr.right <= innerWidth + 0.5 && pr.left >= -0.5) continue;
          }
          if (r.left < -0.5 || r.right > innerWidth + 0.5) out.push(`${e.tagName}.${(e as HTMLElement).className} ${Math.round(r.left)}..${Math.round(r.right)}`);
        }
        // The section clips its own overflow, so the document never scrolls: the page body must not either.
        const body = document.querySelector(".settings-body")!;
        if (body.scrollWidth > body.clientWidth) out.push(`.settings-body scrolls ${body.scrollWidth}/${body.clientWidth}`);
        if (body.getBoundingClientRect().width < innerWidth - document.querySelector("#list")!.getBoundingClientRect().width - 1) out.push(`.settings-body only ${body.getBoundingClientRect().width} wide`);
        return { scroll: doc.scrollWidth, inner: innerWidth, out };
      }, name);
      expect(report.scroll, `${name} document width`).toBeLessThanOrEqual(report.inner);
      expect(report.out, `${name} controls outside the viewport`).toEqual([]);
    }
  });
}

for (const width of [360, 420]) {
  test(`the Computers page fits ${width}px wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(h!.url, { waitUntil: "domcontentloaded" });
    await page.locator('.section-pill[data-section="computers"]').click();
    for (const name of ["This computer", "build-box"]) {
      await page.locator(".cm-card", { hasText: name }).click();
      await page.waitForTimeout(250);
      const outside = await page.evaluate(() => {
        const left = document.querySelector("#list")!.getBoundingClientRect().right;
        return [...document.querySelectorAll(".section-computers :is(button, input, select, textarea, a[href])")].flatMap((e) => {
          const r = e.getBoundingClientRect();
          return r.width && r.height && (r.left < left - 0.5 || r.right > innerWidth + 0.5) ? [`${e.tagName}.${e.className} ${Math.round(r.left)}..${Math.round(r.right)}`] : [];
        });
      });
      expect(outside, name).toEqual([]);
    }
  });
}

test("Settings keeps its sidebar list at desktop width", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(h!.url, { waitUntil: "domcontentloaded" });
  await page.locator('.section-pill[data-section="settings"]').click();
  const nav = await page.locator(".settings-nav").boundingBox();
  expect(nav!.width).toBeGreaterThan(150);
  expect(await page.evaluate(() => getComputedStyle(document.querySelector(".settings-nav")!).flexDirection)).toBe("column");
});

test("narrow Appearance remembers following across reloads and keeps the current theme when switched off", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto(h!.url, { waitUntil: "domcontentloaded" });
  const settings = page.locator('.section-pill[data-section="settings"]');
  await settings.click();
  const selected = page.locator(".settings-theme.selected");
  const follow = page.locator(".settings-toggle", { hasText: "Follow the computer" });
  await page.getByRole("radio", { name: "Slate" }).click();
  await expect(selected).toHaveText("Slate");
  await follow.click();
  await expect(selected).toHaveText("Daylight");
  await page.reload({ waitUntil: "domcontentloaded" });
  await settings.click();
  await expect(follow.locator("input")).toBeChecked();
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(selected).toHaveText("Slate");
  await follow.click();
  await expect(follow.locator("input")).not.toBeChecked();
  await page.emulateMedia({ colorScheme: "light" });
  await page.reload({ waitUntil: "domcontentloaded" });
  await settings.click();
  await expect(selected).toHaveText("Slate");
  await expect(follow.locator("input")).not.toBeChecked();
});
