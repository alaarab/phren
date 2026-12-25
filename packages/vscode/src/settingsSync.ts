import type { PhrenClient } from "./phrenClient";
import { toErrorMessage } from "./extensionContext";

/** The part of vscode.WorkspaceConfiguration this needs. */
export interface InspectableConfig {
  inspect<T>(section: string): { globalValue?: T; workspaceValue?: T; workspaceFolderValue?: T } | undefined;
}

/** A value the user wrote in some settings file; a setting's default says nothing about what they want. */
function explicit(config: InspectableConfig, key: string): unknown {
  const found = config.inspect<unknown>(key);
  return found?.workspaceFolderValue ?? found?.workspaceValue ?? found?.globalValue;
}

const LEVEL_SETTINGS: ReadonlyArray<{ key: string; domain: string; settings: (level: string) => Record<string, unknown> }> = [
  { key: "proactivity", domain: "proactivity", settings: (level) => ({ level }) },
  { key: "proactivityFindings", domain: "proactivity", settings: (level) => ({ level, scope: "findings" }) },
  { key: "findingSensitivity", domain: "findingSensitivity", settings: (level) => ({ level }) },
];

/**
 * Hand the settings the user set in VS Code to phren, through phren's own
 * configuration tools, which know the files and take the locks. Settings left
 * at their default are never sent, so a preference set elsewhere stays.
 * `changed` limits it to the settings an edit touched.
 */
export async function applyExplicitSettings(
  client: PhrenClient,
  config: InspectableConfig,
  onError: (message: string) => void,
  changed: (key: string) => boolean = () => true,
): Promise<void> {
  const attempt = async (key: string, run: () => Promise<unknown>) => {
    try { await run(); } catch (error) { onError(`Could not apply phren.${key}: ${toErrorMessage(error)}`); }
  };
  for (const { key, domain, settings } of LEVEL_SETTINGS) {
    const level = changed(key) ? explicit(config, key) : undefined;
    if (typeof level === "string" && level) await attempt(key, () => client.setConfig(domain, settings(level)));
  }
  const hooks = changed("hooksEnabled") ? explicit(config, "hooksEnabled") : undefined;
  if (typeof hooks === "boolean") await attempt("hooksEnabled", () => client.toggleHooks(hooks));
}
