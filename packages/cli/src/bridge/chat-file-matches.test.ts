import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { chatFileMatches, readRecentChatFile, recentFileRepositories } from "./chat-file-matches.js";
import { git } from "./projects.js";
import { conversationWorkingFolders } from "./transcripts.js";

const fixture = vi.hoisted(() => ({ home: undefined as string | undefined }));
vi.mock("node:os", async load => {
  const os = await load<typeof import("node:os")>();
  return { ...os, homedir: () => fixture.home ?? os.homedir() };
});

it("finds a bare name from home in the conversation's working repositories and opens the chosen checkout", async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), "phren-chat-files-"));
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
    const transcript = path.join(scratch, "session.jsonl");
    const rows = [first, second].map(workdir => JSON.stringify({ type: "response_item", payload: {
      type: "function_call", name: "exec_command", call_id: "call", arguments: JSON.stringify({ cmd: "git status", workdir })
    } }));
    await writeFile(transcript, rows.join("\n") + "\n");
    const directories = await conversationWorkingFolders(transcript, "codex");
    const roots = await recentFileRepositories([home, ...directories]);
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
