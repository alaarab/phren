import { readStudioConfig, studioConfigFile } from "./studio-config.js";

/** `phren studio`: whether this computer offers a studio, and what is wrong with its file if not. */
export async function runStudio(args: string[]): Promise<number> {
  if (args.length && args[0] !== "status") { console.error("Usage: phren studio"); return 1; }
  const { config, reason } = await readStudioConfig();
  if (reason) { console.error(`The studio is off. ${reason}`); return 1; }
  if (!config) { console.log(`The studio is off. To offer one, write ${studioConfigFile()} (see docs/studio.md).`); return 0; }
  console.log("The studio is on. The phone is offered:");
  for (const choice of config.choices) {
    const options = choice.options.map(option => `${option.name}: ${option.values.map(value => value.name).join(", ")}`);
    console.log(`  ${choice.name} (${choice.seconds.min} to ${choice.seconds.max} s)${options.length ? `, ${options.join("; ")}` : ""}`);
  }
  return 0;
}
