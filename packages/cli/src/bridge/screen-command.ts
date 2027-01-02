import { readOwnerPhones, type PairedPhone } from "./owner-proof.js";
import { verifiedHelper } from "./native-helpers.js";
import { activeScreenPolicy, defaultPhoneName, endScreenPolicy, installCommand, newScreenPolicy, phoneMark, policyPlace, readScreenPolicy, removeCommand,
  runAsAdmin, type AdminResult, type PolicyPlace, type ScreenPhone } from "./screen-policy.js";
import { screenSupported, screenWords } from "./screen-platform.js";
import { screenControlFix, screenPermissionFix } from "./screen-view.js";

export interface ScreenCommandDeps {
  supported: () => boolean;
  phones: () => Promise<PairedPhone[]>;
  admin: (command: string, prompt: string) => Promise<AdminResult>;
  build: () => Promise<unknown>;
  place: PolicyPlace;
  env: NodeJS.ProcessEnv;
}
const USAGE = "Usage: phren screen on [--control] [--phone <mark>[=<name>]]... | off | status";
const VIEW_ONLY = "View only, no mouse or keyboard.";
const WITH_CONTROL = "With mouse and keyboard: whoever holds such a phone can do here what you can. Any program that runs as you, an agent too, can then also click and type through Phren's helper.";
const NOT_A_LOCK = "This protects against mistakes. It is not a lock: a hostile program running as you could go around it.";

const listed = (phones: PairedPhone[]) => phones.map(phone => `  ${phoneMark(phone.key)}  ${defaultPhoneName(phone)}`).join("\n");

/** The phones named with --phone, or the only one there is. */
function chosen(args: string[], paired: PairedPhone[]): ScreenPhone[] | string {
  const wanted: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--phone" && args[i + 1] !== undefined) wanted.push(args[++i]);
    else if (args[i].startsWith("--phone=")) wanted.push(args[i].slice("--phone=".length));
    else return USAGE;
  }
  if (!paired.length) return "No phone is paired with this computer yet. Pair one first: phren pair";
  if (!wanted.length) {
    if (paired.length > 1) return `Several phones are paired. Name the ones that may view this screen with --phone <mark>:\n${listed(paired)}`;
    return [{ key: paired[0].key, name: defaultPhoneName(paired[0]) }];
  }
  const result = new Map<string, ScreenPhone>();
  for (const entry of wanted) {
    const split = entry.indexOf("="), mark = split < 0 ? entry : entry.slice(0, split);
    const phone = paired.find(row => phoneMark(row.key) === mark);
    if (!phone) return `No paired phone has the mark ${JSON.stringify(mark)}. Paired:\n${listed(paired)}`;
    result.set(phone.key, { key: phone.key, name: split < 0 ? defaultPhoneName(phone) : entry.slice(split + 1).trim() });
  }
  return [...result.values()];
}

/**
 * `phren screen on|off|status`: whether paired phones may view this computer's
 * whole screen, and with `--control` also use its mouse and keyboard. `on` works only at the computer: the system asks for the login
 * password there. It never asks macOS for Screen Recording itself.
 */
export async function runScreen(args: string[], overrides: Partial<ScreenCommandDeps> = {}): Promise<number> {
  const deps: ScreenCommandDeps = { supported: () => screenSupported(), phones: readOwnerPhones, admin: runAsAdmin, build: () => verifiedHelper("screenview"),
    place: policyPlace(), env: process.env, ...overrides };
  const [verb = "status", ...rest] = args, words = screenWords();
  if (verb !== "on" && verb !== "off" && verb !== "status" || verb !== "on" && rest.length) { console.error(USAGE); return 1; }
  if (!deps.supported()) {
    if (verb === "status") { console.log(`Screen view: not available. It needs ${words.needs}.`); return 0; }
    console.error(`Viewing the screen from the phone needs ${words.needs}.`);
    return 1;
  }
  if (verb === "status") {
    const policy = await activeScreenPolicy(deps.place);
    console.log(`Screen view: ${policy ? `on since ${policy.since}` : "off"}`);
    for (const phone of policy?.phones ?? []) console.log(`  ${phoneMark(phone.key)}  ${phone.name}`);
    if (policy) console.log(`${policy.control ? WITH_CONTROL : VIEW_ONLY} ${NOT_A_LOCK}${process.platform === "darwin" ? "\nWhether macOS allows Screen Recording is shown on the phone." : ""}`);
    return 0;
  }
  if (verb === "off") {
    const policy = await readScreenPolicy(deps.place);
    if (!policy) { console.log("Screen view is off."); return 0; }
    try { await endScreenPolicy(policy); } catch { console.error("Couldn't write the setting; enter the password in the window that opens instead."); }
    const result = await deps.admin(removeCommand(deps.place), "Phren wants to remove the setting that lets phones view this screen.");
    if (await readScreenPolicy(deps.place) === undefined) { console.log("Screen view is off."); return 0; }
    if (!await activeScreenPolicy(deps.place)) {
      console.log(`Screen view is off. The protected setting is still there (${result}); run \`phren screen off\` again to remove it too.`);
      return 0;
    }
    console.error("Screen view is still on.");
    return 1;
  }

  if (deps.env.SSH_CONNECTION || deps.env.SSH_CLIENT || deps.env.SSH_TTY) {
    console.error("Run this at the computer itself, not over SSH: the password is asked for on its own screen.");
    return 1;
  }
  const control = rest.includes("--control");
  const phones = chosen(rest.filter(word => word !== "--control"), await deps.phones());
  if (typeof phones === "string") { console.error(phones); return 1; }
  let policy;
  try { policy = newScreenPolicy(phones, deps.place, control); } catch { console.error("A phone's name is 1 to 40 characters without control characters."); return 1; }
  const who = phones.map(phone => `${phone.name} (${phoneMark(phone.key)})`).join(", ");
  const may = control ? "view and use" : "view";
  console.log(`These phones may then ${may} this computer's whole screen: ${who}\n${control ? WITH_CONTROL : VIEW_ONLY} A red sign with Stop shows while somebody watches.\n${NOT_A_LOCK}\n${words.asks}`);
  const result = await deps.admin(installCommand(policy, deps.place), `Phren wants to let these phones ${may} this computer's whole screen${control ? ", with mouse and keyboard" : ""}: ${who}.`);
  if (result === "cancelled") { console.error("Cancelled. Nothing changed."); return 1; }
  if ((await activeScreenPolicy(deps.place))?.id !== policy.id) {
    console.error(`The setting could not be stored safely, so viewing stays as it was. ${deps.place.file} and the folders above it must belong to root and be writable only by root.`);
    return 1;
  }
  console.log(`Screen view is on. ${words.build}`);
  try { await deps.build(); } catch (error) {
    console.error(`${error instanceof Error ? error.message : "The helper could not be built."} Install what it needs with \`${words.tools}\`, then open the screen on the phone again.`);
    return 1;
  }
  if (process.platform === "darwin") {
    console.log(`macOS must also allow it to see the screen. ${screenPermissionFix()}`);
    if (control) console.log(`For the mouse and keyboard: ${screenControlFix()}`);
  }
  return 0;
}
