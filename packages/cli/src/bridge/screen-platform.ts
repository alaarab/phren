import { existsSync } from "node:fs";
import { release as osRelease } from "node:os";
import { macWindowsSupported } from "./mac-windows.js";

/** On Linux the picture, the lock and the list of signs come from Hyprland, and the helper runs in the system's own Python. */
const LINUX_NEEDS = [["/usr/bin/Hyprland", "/usr/bin/hyprland"], ["/usr/bin/python3"]];

/** Whether phones could view this computer's whole screen: a Mac, or a Linux computer with Hyprland. Inside WSL there is no desktop to see. */
export function screenSupported(platform: NodeJS.Platform = process.platform, release: string = osRelease(), exists: (file: string) => boolean = existsSync): boolean {
  if (platform !== "linux") return macWindowsSupported(platform, release);
  return !/microsoft/i.test(release) && LINUX_NEEDS.every(files => files.some(exists));
}

/** What the person is told, by system. */
export interface ScreenWords { needs: string; asks: string; build: string; tools: string }
export function screenWords(platform: NodeJS.Platform = process.platform): ScreenWords {
  return platform === "linux"
    ? { needs: "Hyprland on Linux, or macOS 14 or later", asks: "Your desktop now asks for your password.", build: "Checking its helper...",
      tools: "sudo pacman -S --needed ffmpeg gtk4-layer-shell python-gobject" }
    : { needs: "macOS 14 or later, or Hyprland on Linux", asks: "macOS now asks for your password.", build: "Preparing its helper (the first time takes up to three minutes)...",
      tools: "xcode-select --install" };
}
