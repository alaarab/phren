import { execFileSync } from "node:child_process";
import { hostname } from "node:os";

/**
 * How long a Mac's Bonjour and Sharing names are reused. Each read is a
 * `scutil` child process, and isLocalComputer asks once per dispatch receipt:
 * the Hook's cleanup pass over 378 receipts spent 3.5 s blocked in spawnSync,
 * which made every dispatch_returns take 8-10 s. A rename shows within a minute.
 */
export const MAC_NAME_TTL_MS = 60_000;
const macNames = new Map<string, { value: string; at: number }>();

function macName(key: "LocalHostName" | "ComputerName"): string {
  const now = Date.now(), kept = macNames.get(key);
  if (kept && now - kept.at < MAC_NAME_TTL_MS) return kept.value;
  let value = "";
  try { value = execFileSync("scutil", ["--get", key], { encoding: "utf8", timeout: 1_000 }).trim(); }
  catch { /* Not set: the hostname forms still match. */ }
  macNames.set(key, { value, at: now });
  return value;
}

/** Every name this computer answers to: machines.yaml often registers the
 * same Mac as its hostname, the hostname's first label and its Bonjour name.
 * The Hook reports them in /v1/health so a peer can recognize this computer. */
export function localNames(): string[] {
  const host = hostname();
  const names = [host, host.split(".")[0]];
  if (process.platform === "darwin") {
    names.push(macName("LocalHostName"));
    // The name people see in Sharing ("Sam’s Mac mini"), which the phone and schedules use.
    names.push(macName("ComputerName"));
  }
  return [...new Set(names.filter(Boolean))];
}

/** The name a schedule should carry for this computer: the Sharing name on a
 * Mac (the hostname there follows the network, "Mac" or "Mac.example.net"),
 * otherwise the hostname. */
export function stableComputerName(): string {
  if (process.platform === "darwin") {
    const name = macName("ComputerName");
    if (name) return name;
  }
  return hostname();
}
