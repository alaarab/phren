import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ui = new URL("../ui/", import.meta.url);
const { themes } = JSON.parse(readFileSync(new URL("tokens.json", ui), "utf8")) as { themes: Record<string, Record<string, string>> };
const css = readFileSync(new URL("theme.css", ui), "utf8");
const lightVars = Object.fromEntries([...css.slice(css.indexOf(':root[data-scheme="light"]')).split("}")[0].matchAll(/(--[\w-]+): (#[0-9A-F]{6})/gi)].map((m) => [m[1], m[2]]));

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

describe("Daylight", () => {
  const day = themes.daylight;
  const grounds = ["background", "sunken", "surface", "toolPanel", "card", "raised"];

  it("keeps every text colour readable (4.5) on every ground it is drawn on", () => {
    const weak = ["text", "secondary", "muted", "dim", "accent", "link", "stateWorking", "stateWaiting", "stateDone", "danger", "path", "branch"]
      .flatMap((field) => grounds.map((ground) => [field, ground, contrast(day[field], day[ground])] as const))
      .filter(([, , ratio]) => ratio < 4.5);
    expect(weak).toEqual([]);
  });

  it("keeps small grey words well readable, and gives a grey button an edge that is seen", () => {
    for (const field of ["muted", "dim", "sessionMeta", "note"]) for (const ground of grounds) expect(contrast(day[field], day[ground]), `${field} on ${ground}`).toBeGreaterThanOrEqual(6);
    for (const ground of ["background", "sunken"]) expect(contrast(lightVars["--button-edge"], day[ground])).toBeGreaterThanOrEqual(3);
  });

  it("keeps the computers' names, and text on coloured buttons and badges, readable", () => {
    const hosts = Object.entries(lightVars).filter(([name]) => name.startsWith("--host-"));
    expect(hosts).toHaveLength(6);
    for (const [name, colour] of hosts) for (const ground of grounds) expect(contrast(colour, day[ground]), `${name} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    for (const field of ["accent", "solid", "stateDone", "stateWaiting", "danger"]) expect(contrast(lightVars["--on-accent"], day[field]), field).toBeGreaterThanOrEqual(4.5);
    expect(contrast(lightVars["--good-text"], lightVars["--good"])).toBeGreaterThanOrEqual(4.5);
  });

  it("names the same colours as the other themes", () => {
    expect(Object.keys(day).sort()).toEqual(Object.keys(themes.midnight).sort());
  });
});
