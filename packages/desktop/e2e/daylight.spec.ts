import { expect, test, type Page } from "@playwright/test";
import { linkUi, openApp, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let unlink: () => void;
test.beforeAll(async () => { unlink = linkUi(); h = await startHarness("daylight"); });
test.afterAll(async () => { await h?.close(); unlink(); });

async function appearance(page: Page) {
  await openApp(page, h.url);
  await page.locator('.section-pill[data-section="settings"]').click();
}

const follow = (page: Page) => page.getByRole("checkbox", { name: /Follow the computer/ });
const pick = (page: Page, name: string) => page.getByRole("radio", { name }).click();

test("two windows agree on manual choices and following, including turning it off", async ({ page, context }) => {
  const other = await context.newPage();
  for (const win of [page, other]) {
    await win.emulateMedia({ colorScheme: "light" });
    await appearance(win);
  }
  await pick(page, "Slate");
  await expect(other.locator(".settings-theme.selected")).toHaveText("Slate");
  await page.locator(".settings-toggle", { hasText: "Follow the computer" }).click();
  await expect(follow(other)).toBeChecked();
  await expect(other.locator(".settings-theme.selected")).toHaveText("Daylight");
  await other.locator(".settings-toggle", { hasText: "Follow the computer" }).click();
  await expect(follow(page)).not.toBeChecked();
  await pick(other, "Charcoal");
  await expect(page.locator("html")).toHaveAttribute("data-scheme", "dark");
});

for (const mode of ["dark", "light", "removed"] as const) {
  test(`blocking theme script handles ${mode} before the app loads`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: mode === "dark" ? "light" : "dark" });
    await appearance(page);
    await pick(page, "Slate");
    await page.locator(".settings-toggle", { hasText: "Follow the computer" }).click();
    if (mode === "removed") {
      await page.evaluate(() => {
        localStorage.setItem("phren.desktop.theme.follow", "off");
        localStorage.setItem("phren.desktop.theme", "removed");
        localStorage.setItem("phren.desktop.theme.boot", JSON.stringify({ id: "removed", scheme: "light", vars: { "--bg": "#123456" } }));
      });
    }
    await page.goto("about:blank");
    await page.emulateMedia({ colorScheme: mode === "light" ? "light" : "dark" });
    await page.route("**/app.js", route => route.fulfill({ contentType: "text/javascript", body: "" }));
    await page.goto(h.url);
    await expect(page.locator("body")).toHaveCSS("background-color", {
      light: "rgb(251, 250, 253)", dark: "rgb(41, 45, 60)", removed: "rgb(30, 30, 30)",
    }[mode]);
  });
}

test("rendered accent controls, focus, scrollbars and dark colours", async ({ page }) => {
  await openApp(page, h.url);
  for (const path of ["sections/review", "chat/chat", "chat/cards", "sections/projects"]) {
    await page.addStyleTag({ url: "/" + path + ".css" });
  }
  await page.evaluate(async () => {
    const style = document.createElement("style");
    // Sample the palette, not an intermediate frame of a button transition.
    style.textContent = (await import("/changes/styles.js" as string)).CHANGES_CSS
      + "\n#control-samples * { transition: none !important; }";
    document.head.append(style);
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;bottom:0;z-index:1000";
    probe.innerHTML = `<span class="review-viewed on"><span class="review-viewed-box"></span></span>
      <button class="review-add">+</button><button class="chat-work-send-btn">Send</button>
      <span class="chg-knows-badge">2</span><span class="chat-pane"><mark class="ct-find-hit ct-find-current">hit</mark></span>
      <button class="home-btn" disabled>Send</button><button class="pj-btn accent">New</button>
      <span style="color:red"><span class="spinner"></span></span>`;
    probe.id = "control-samples";
    document.body.append(probe);
  });
  await page.keyboard.press("Tab");
  const white = "rgb(255, 255, 255)";
  for (const id of ["daylight", "midnight", "amethyst", "graphite", "slate", "devs-choice"]) {
    const colours = await page.evaluate(async id => {
      await (await import("/shell/theme.js" as string)).applyTheme(id);
      const css = (selector: string, pseudo?: string) => getComputedStyle(
        document.querySelector(selector === ".list-new" || selector === "body" ? selector : "#control-samples " + selector)!, pseudo);
      const sample = document.createElement("span");
      document.body.append(sample);
      sample.style.backgroundColor = "color-mix(in srgb, #7450A7 35%, transparent)";
      const disabledFill = getComputedStyle(sample).backgroundColor;
      sample.remove();
      const button = document.querySelector<HTMLButtonElement>(".list-new")!;
      button.focus();
      const style = css(".list-new");
      return {
        text: css("body").color, primary: css(".pj-btn.accent").color, newText: style.color,
        viewed: css(".review-viewed-box", "::after").borderRightColor,
        send: css(".chat-work-send-btn").color, add: css(".review-add").color,
        badge: css(".chg-knows-badge").backgroundColor, hit: css(".ct-find-current").color,
        disabledFill, disabled: css(".home-btn:disabled").backgroundColor, spinner: css(".spinner").borderTopColor,
        focus: style.outlineColor, width: style.outlineWidth, fill: style.backgroundColor,
        scrollbar: css("body").scrollbarColor, raised: css("body").getPropertyValue("--raised").trim(),
      };
    }, id);
    const onSolid = id === "daylight" ? white : colours.text;
    expect.soft(colours, id).toMatchObject({ viewed: onSolid, send: onSolid, add: onSolid, primary: onSolid, newText: white, width: "2px" });
    expect.soft(colours.focus, id).toBe(white);
    expect.soft(colours.focus, id).not.toBe(colours.fill);
    if (id === "daylight") {
      expect.soft(colours.scrollbar).toBe("rgb(84, 78, 98) rgba(0, 0, 0, 0)");
      await page.locator(".review-add").hover();
      await expect.soft(page.locator(".review-add")).toHaveCSS("color", white);
      await page.mouse.move(1, 1);
    } else {
      expect.soft(colours, id).toMatchObject({ badge: "rgba(138, 170, 220, 0.14)", hit: "rgb(27, 27, 29)", spinner: white });
      expect.soft(colours.disabled, id).toBe(colours.disabledFill);
      const rgb = colours.raised.slice(1).match(/../g)!.map(x => parseInt(x, 16));
      expect.soft(colours.scrollbar).toBe(`rgb(${rgb.join(", ")}) rgba(0, 0, 0, 0)`);
    }
  }
});
