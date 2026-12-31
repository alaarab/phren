// The finished app package, started with a home of its own: the window opens, a chat and Studio show, and it
// quits without leaving a process. A stand-in Hook and a stand-in Studio answer it; it never sees the real ones,
// an installed Phren, or the network.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron, expect, test } from "@playwright/test";
import yaml from "js-yaml";
import { noteLines } from "../electron/updates.js";
import { startFakeHook } from "../src/testing/fake-hook.js";

const mac = process.platform === "darwin", windows = process.platform === "win32";
const release = path.resolve(import.meta.dirname, "../release");
const program = (existsSync(release) ? readdirSync(release) : [])
  .map((dir) => path.join(release, dir, mac ? "Phren.app/Contents/MacOS/Phren" : windows ? "Phren.exe" : "phren-desktop"))
  .find((file) => /unpacked|[\\/]mac/.test(file) && existsSync(file)) ?? "";
const NAME = "studio.example.ts.net";
const fixture = (name: string) => JSON.parse(readFileSync(path.join(import.meta.dirname, "fixtures", name), "utf8"));

/** Every process of this run: the package's own program (its daemon is that program too), or this run's home in the command line. */
const running = (home: string) => (windows
  ? execFileSync("powershell.exe", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"], { encoding: "utf8" })
  : execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }))
  .split("\n").map((line) => line.trim()).filter((line) => line.includes(home) || line.includes(program));

test("the update file holds this version's notes for What's new", () => {
  const file = path.join(release, mac ? "latest-mac.yml" : windows ? "latest.yml" : "latest-linux.yml");
  expect(existsSync(file), "build the installers first, without --dir").toBe(true);
  const update = yaml.load(readFileSync(file, "utf8")) as { version: string; releaseNotes?: string };
  const { version } = JSON.parse(readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8"));
  expect(update.version).toBe(version);
  const changelog = readFileSync(path.join(import.meta.dirname, "../CHANGELOG.md"), "utf8");
  const section = changelog.slice(changelog.indexOf(`## [${version}]`)).split(/\n## /)[0];
  const lines = section.split(/\r?\n/).filter((line) => line.startsWith("- ")).map((line) => line.replaceAll("**", "").replaceAll("`", ""));
  expect(lines.length).toBeGreaterThan(0);
  expect(update.releaseNotes?.trim().split("\n")).toEqual(lines);
  expect(noteLines(update.releaseNotes)).toEqual(lines.slice(0, 12));
});

test("the packaged app opens, shows a chat and Studio, and quits cleanly", async ({}, info) => {
  expect(program, "build the package first: node packages/desktop/scripts/package.mjs").toBeTruthy();
  // Short: a Unix socket's path has room for about 100 characters, and macOS's own temp folder uses half.
  const home = realpathSync(mkdtempSync(path.join(windows ? tmpdir() : "/tmp", "phren-pkg-")));
  const undo: Array<() => unknown> = [() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })];
  try {
    const dirs = Object.fromEntries(["bridge", "config", "data", "tmp"].map((name) => [name, path.join(home, name)]));
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
    // Windows has no Hook of its own (it uses the one in WSL), so no chat there.
    const hook = windows ? null : await startFakeHook({ dir: dirs.bridge, overviewFrames: [fixture("overview.json")], transcriptFrames: fixture("transcript.json") });
    undo.push(() => hook?.close());
    const studio = createServer((req, res) => {
      if (req.url === "/api") { res.end(JSON.stringify({ name: "Phren Studio", interface: 1 })); return; }
      res.setHeader("content-type", "text/html");
      res.end("<!doctype html><title>Studio</title><body style='font:20px sans-serif;background:#234;color:#fff'><h1>Stand-in Studio</h1>");
    });
    await new Promise<void>((done) => { studio.listen(0, "127.0.0.1", done); });
    undo.push(() => studio.close());
    const port = (studio.address() as AddressInfo).port;

    const app = await _electron.launch({
      executablePath: program,
      args: [
        ...(mac ? ["--use-mock-keychain"] : ["--no-sandbox", "--disable-gpu"]),
        `--user-data-dir=${dirs.data}`, // macOS ignores HOME here; the single-instance lock lives in it too
        `--host-resolver-rules=MAP ${NAME} 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE *.localhost`,
      ],
      // Nothing from this computer but what a program needs to start.
      env: {
        HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, TMPDIR: dirs.tmp, TMUX_TMPDIR: dirs.tmp,
        PHREN_BRIDGE_HOME: dirs.bridge, PHREN_PATH: path.join(home, "store"), PHREN_DESKTOP_UPDATES: "off",
        PATH: windows ? process.env.PATH! : "/usr/bin:/bin", LANG: "en_US.UTF-8",
        ...(windows ? { USERPROFILE: home, APPDATA: dirs.config, LOCALAPPDATA: dirs.data, TEMP: dirs.tmp, TMP: dirs.tmp, SystemRoot: process.env.SystemRoot!, PHREN_DESKTOP_WSL: "off" } : {}),
        ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY ?? "" } : {}),
      },
      timeout: 40_000,
    });
    const child = app.process();
    // The daemon too: left alive it keeps the stand-in Hook open.
    undo.push(() => { for (const line of running(home)) { try { process.kill(Number(line.split(" ")[0]), "SIGKILL"); } catch { /* gone */ } } });
    const ended = new Promise<number | null>((done) => { child.once("exit", done); });
    const page = await app.firstWindow();
    const shot = (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`) });

    const about = await app.evaluate(({ app: self }) => ({
      packaged: self.isPackaged, version: self.getVersion(), data: self.getPath("userData"), electron: process.versions.electron,
    }));
    console.log(`Phren ${about.version}, Electron ${about.electron}, ${process.platform} ${process.arch}`);
    expect(about).toMatchObject({ packaged: true, data: dirs.data });

    await expect(page.locator(".section-pill").first()).toBeVisible();
    await shot("window");
    if (hook) {
      await page.locator('.section-pill[data-section="agents"]').click();
      await page.locator(".sb-row", { hasText: "Fix login" }).click();
      await expect(page.locator(".chat-title")).toHaveText("Fix login");
      await expect(page.locator(".ct-column")).toContainText("Fix the login flow");
      await shot("chat");
    }

    // This computer may have no Tailscale: say what its network looks like, and where the name leads.
    await app.evaluate(({ session }) => {
      (process.getBuiltinModule("node:os") as any).networkInterfaces = () => ({ tailscale0: [{ address: "100.64.0.9", netmask: "255.255.255.255", family: "IPv4", internal: false }] });
      (session.fromPartition("phren-studio") as any).resolveHost = async () => ({ endpoints: [{ address: "100.64.0.1", family: "ipv4" }] });
    });
    await page.locator('.section-pill[data-group="fleet"]').click();
    await page.locator('.section-sub[data-section="studio"]').click();
    await page.getByRole("button", { name: "Open Settings" }).click();
    await page.getByLabel("Address").fill(`${NAME}:${port}`);
    await page.locator('.section-pill[data-group="fleet"]').click();
    await page.locator('.section-sub[data-section="studio"]').click();
    const studioView = () => app.evaluate(async ({ BrowserWindow }) => {
      const [win] = BrowserWindow.getAllWindows();
      const view: any = win.contentView.children.find((one: any) => one.webContents && one.webContents !== win.webContents);
      if (!view?.getVisible()) return null;
      return { text: await view.webContents.executeJavaScript("document.body.innerText") as string, picture: (await view.webContents.capturePage()).toPNG().toString("base64") as string };
    });
    await expect.poll(async () => (await studioView())?.text, { timeout: 15_000 }).toContain("Stand-in Studio");
    await shot("studio-frame");
    writeFileSync(info.outputPath("studio-page.png"), Buffer.from((await studioView())!.picture, "base64"));

    expect(running(home).length).toBeGreaterThan(0);
    await app.evaluate(({ app: self }) => { setTimeout(() => self.quit(), 50); });
    expect(await Promise.race([ended, new Promise((done) => { setTimeout(() => done("still running after 15 s"), 15_000); })])).toBe(0);
    await expect.poll(() => running(home), { timeout: 5_000 }).toEqual([]);
  } finally {
    for (const step of undo.reverse()) { try { await step(); } catch { /* keep tearing down */ } }
  }
});
