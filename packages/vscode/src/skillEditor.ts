import * as vscode from "vscode";
import { PhrenClient } from "./phrenClient";
import { showPreview } from "./previewPanel";

export async function showSkillEditor(client: PhrenClient, skillName: string, skillSource: string): Promise<void> {
  let skillContent = "";
  let skillEnabled = true;

  try {
    const raw = await client.readSkill(skillName, skillSource === "global" ? undefined : skillSource);
    const data = asRecord(raw);
    const inner = asRecord(data?.data) ?? data;
    skillContent = asString(inner?.content) ?? asString(inner?.body) ?? "";
    skillEnabled = asBoolean(inner?.enabled) ?? true;
  } catch (error) {
    skillContent = `(Error loading skill: ${error instanceof Error ? error.message : String(error)})`;
  }

  showPreview({
    key: `skill:${skillSource}:${skillName}`,
    title: `Skill: ${skillName}`,
    html: renderSkillEditorHtml(skillName, skillSource, skillContent, skillEnabled),
    onMessage: async (msg: Record<string, unknown>) => {
      if (msg.type === "save" && typeof msg.content === "string") {
        try {
          const result = asRecord(await client.writeSkill(skillName, msg.content, skillSource));
          const message = result?.pending
            ? asString(result.message) ?? `Skill "${skillName}" is pending CLI approval.`
            : `Skill "${skillName}" saved.`;
          vscode.window.showInformationMessage(message);
        } catch (error) {
          vscode.window.showErrorMessage(`Failed to save skill: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (msg.type === "toggle") {
        try {
          const project = skillSource === "global" ? undefined : skillSource;
          await client.toggleSkill(skillName, !skillEnabled, project);
          skillEnabled = !skillEnabled;
          vscode.window.showInformationMessage(`Skill "${skillName}" ${skillEnabled ? "enabled" : "disabled"}.`);
        } catch (error) {
          vscode.window.showErrorMessage(`Failed to toggle skill: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    },
  });
}

function renderSkillEditorHtml(name: string, source: string, content: string, enabled: boolean): string {
  const statusBadge = enabled
    ? `<span class="badge badge-enabled">enabled</span>`
    : `<span class="badge badge-disabled">disabled</span>`;

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <style>
    body { font-family: var(--vscode-font-family, sans-serif); padding: 20px; color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    h1 { font-size: 18px; margin-bottom: 8px; }
    .meta { margin-bottom: 16px; display: flex; align-items: center; gap: 8px; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 12px; }
    .badge-enabled { background: #388a34; color: #fff; }
    .badge-disabled { background: #c33; color: #fff; }
    .badge-source { background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .content-view { white-space: pre-wrap; font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; line-height: 1.5; border: 1px solid var(--vscode-editorWidget-border, #444); padding: 12px; border-radius: 4px; }
    textarea { width: 100%; min-height: 400px; font-family: var(--vscode-editor-font-family, monospace); font-size: 13px; line-height: 1.5; border: 1px solid var(--vscode-focusBorder, #007acc); padding: 12px; border-radius: 4px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); resize: vertical; box-sizing: border-box; }
    .toolbar { margin-bottom: 12px; display: flex; gap: 8px; }
    button { padding: 4px 12px; border: 1px solid var(--vscode-button-border, transparent); border-radius: 4px; cursor: pointer; font-size: 13px; }
    .btn-primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    .btn-primary:hover { background: var(--vscode-button-hoverBackground); }
    .btn-secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .hidden { display: none; }
  </style>
</head>
<body>
  <h1>${escapeHtml(name)}</h1>
  <div class="meta">
    <span class="badge badge-source">${escapeHtml(source)}</span>
    ${statusBadge}
    <button class="btn-secondary" onclick="toggle()">Toggle ${enabled ? "Off" : "On"}</button>
  </div>
  <div class="toolbar">
    <button id="btnEdit" class="btn-primary" onclick="startEdit()">Edit</button>
    <button id="btnSave" class="btn-primary hidden" onclick="save()">Save</button>
    <button id="btnCancel" class="btn-secondary hidden" onclick="cancelEdit()">Cancel</button>
  </div>
  <div id="viewMode" class="content-view">${escapeHtml(content)}</div>
  <textarea id="editMode" class="hidden">${escapeHtml(content)}</textarea>
  <script>
    const vscode = acquireVsCodeApi();
    function startEdit() {
      document.getElementById("viewMode").classList.add("hidden");
      document.getElementById("editMode").classList.remove("hidden");
      document.getElementById("btnEdit").classList.add("hidden");
      document.getElementById("btnSave").classList.remove("hidden");
      document.getElementById("btnCancel").classList.remove("hidden");
    }
    function cancelEdit() {
      document.getElementById("viewMode").classList.remove("hidden");
      document.getElementById("editMode").classList.add("hidden");
      document.getElementById("btnEdit").classList.remove("hidden");
      document.getElementById("btnSave").classList.add("hidden");
      document.getElementById("btnCancel").classList.add("hidden");
    }
    function save() {
      const content = document.getElementById("editMode").value;
      vscode.postMessage({ type: "save", content: content });
      document.getElementById("viewMode").textContent = content;
      cancelEdit();
    }
    function toggle() {
      vscode.postMessage({ type: "toggle" });
    }
  </script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}
