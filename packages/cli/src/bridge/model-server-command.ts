import { clearModelServer, listModelServer, readModelServer, setModelServer, setModelServerKey } from "./model-server.js";

async function readInput(): Promise<string> {
  let text = "";
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (text.length > 8_192) throw new Error("The key is too long.");
  }
  return text;
}

const USAGE = "Usage: phren model-server [status] | set <url> [--computer <name>] | key < file | off";

/** `phren model-server`: the address of the owner's own model server. */
export async function runModelServer(args: string[]): Promise<number> {
  const [verb = "status", ...rest] = args;
  try {
    if (verb === "set") {
      const at = rest.indexOf("--computer");
      const computer = at < 0 ? undefined : rest.splice(at, 2)[1];
      if (rest.length !== 1 || (at >= 0 && !computer)) { console.error(USAGE); return 1; }
      const saved = await setModelServer(rest[0], computer);
      console.log(`Model server: ${saved.url} on ${saved.computer}.`);
      console.log(saved.shared ? "The other computers read it with the next sync of the store." : "Kept on this computer only: its computers are not in a store yet (phren bridge migrate-computers).");
    } else if (verb === "key" && !rest.length) {
      if (process.stdin.isTTY) console.error("Paste the key, then press Enter and Ctrl-D.");
      await setModelServerKey(await readInput());
      console.log("Key kept on this computer. It is not synced; set it on each computer that uses the server.");
      return 0;
    } else if (verb === "off" && !rest.length) {
      await clearModelServer();
      console.log("No model server is set now.");
      return 0;
    } else if (verb !== "status" || rest.length) { console.error(USAGE); return 1; }
    const setting = await readModelServer();
    if (!setting) { console.log("No model server is set. Set one with phren model-server set <url>."); return 0; }
    if (verb === "status") console.log(`Model server: ${setting.url} on ${setting.computer}.`);
    const { models, modelServer } = await listModelServer();
    if (modelServer?.state === "off") console.log(models[0]?.description ?? "It does not answer from here now.");
    else console.log(models.length ? `Models: ${models.map(model => model.name).join(", ")}` : "It answers, but serves no model.");
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
