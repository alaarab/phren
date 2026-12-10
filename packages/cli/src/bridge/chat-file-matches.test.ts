import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { chatFileMatches, readRecentChatFile, recentFileRepositories } from "./chat-file-matches.js";
import { git } from "./projects.js";

const fixture = vi.hoisted(() => ({ home: undefined as string | undefined }));
vi.mock("node:os", async load => {
  const os = await load<typeof import("node:os")>();
  return { ...os, homedir: () => fixture.home ?? os.homedir() };
});

it("finds a bare name from home in the conversation's working repositories and opens the chosen checkout", async () => {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "phren-chat-files-")));
  const home = path.join(scratch, "home");
  // Windows can resolve the real profile independently of process.env.
  fixture.home = home;
  try {
    const first = path.join(home, "game"), second = path.join(home, "worktree"), unrelated = path.join(home, "other");
    for (const [checkout, contents] of [[first, "production"], [second, "prototype"], [unrelated, "unrelated"]]) {
      await mkdir(path.join(checkout, "src"), { recursive: true });
      await git(checkout, "init");
      await writeFile(path.join(checkout, "src", "MatchPresentation.cs"), contents);
    }
    await writeFile(path.join(home, "MatchPresentation.cs"), "private");
    const roots = await recentFileRepositories([home, second, first]);
    const resolve = (name: string) => chatFileMatches(undefined, home, name, async () => roots);
    const { matches } = await resolve("MatchPresentation.cs");
    expect(matches.map(match => match.path)).toEqual(["src/MatchPresentation.cs", "src/MatchPresentation.cs"]);
    const selected = matches[0];
    const read = await readRecentChatFile(roots, selected.recentRoot!, selected.path, 0, 64, selected.version);
    expect(Buffer.from(read.data, "base64").toString()).toBe("prototype");
    expect((await resolve("~/game/src/MatchPresentation.cs")).matches).toEqual([matches[1]]);
    expect((await resolve(path.join(second, "src", "MatchPresentation.cs"))).matches).toEqual([selected]);
    await expect(resolve(path.join(unrelated, "src", "MatchPresentation.cs"))).resolves.toEqual({ matches: [] });
    await expect(readRecentChatFile(roots, unrelated, selected.path, 0, 64)).rejects.toMatchObject({ status: 404 });
    await expect(readRecentChatFile(roots, selected.recentRoot!, "../MatchPresentation.cs", 0, 64)).rejects.toMatchObject({ status: 400 });
  } finally {
    fixture.home = undefined;
    await rm(scratch, { recursive: true, force: true });
  }
});

// PJ, 2026-12-08: an OpenCode screenshot in /tmp/opencode/shots showed as
// "Picture not found" in the app; the file was there, its folder just isn't shared.
it("says a picture's folder is not shared when nothing else matches it, and still finds it in a recent checkout", async () => {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "phren-chat-media-")));
  fixture.home = path.join(scratch, "home");
  try {
    const shots = path.join(scratch, "shots"), checkout = path.join(fixture.home, "game");
    await mkdir(shots, { recursive: true });
    await mkdir(path.join(checkout, "art"), { recursive: true });
    await git(checkout, "init");
    await writeFile(path.join(shots, "shot.png"), "png");
    const refused = { code: "media-folder-not-shared", error: expect.stringContaining("not shared") };
    // By absolute path, from a pane in home and from one in the unshared folder itself.
    expect(await chatFileMatches(undefined, fixture.home, path.join(shots, "shot.png"), async () => new Map())).toEqual({ matches: [], refused });
    expect(await chatFileMatches(undefined, shots, "shot.png", async () => new Map())).toEqual({ matches: [], refused });
    // A file that is no media keeps the plain empty answer.
    await writeFile(path.join(shots, "notes.txt"), "text");
    expect(await chatFileMatches(undefined, shots, "notes.txt", async () => new Map())).toEqual({ matches: [] });
    // The same name in a recent checkout still wins over the refusal.
    await writeFile(path.join(checkout, "art", "shot.png"), "art");
    const roots = await recentFileRepositories([checkout]);
    const found = await chatFileMatches(undefined, shots, "shot.png", async () => roots);
    expect(found.matches.map(match => match.path)).toEqual(["art/shot.png"]);
    expect(found).not.toHaveProperty("refused");
  } finally {
    fixture.home = undefined;
    await rm(scratch, { recursive: true, force: true });
  }
});
