// Phren Charcoal and Phren Daylight as real VS Code colour themes, contributed by a built-in
// extension, so extensions' own themes sit beside it in the same picker.
import { registerExtension, ExtensionHostKind } from "@codingame/monaco-vscode-api/extensions";

const charcoal = {
  name: "Phren Charcoal", type: "dark",
  colors: {
    "editor.background": "#141618", "editor.foreground": "#ECEDEE",
    "editorLineNumber.foreground": "#5C6168", "editorLineNumber.activeForeground": "#B994F4",
    "editor.selectionBackground": "#B994F44D", "editor.lineHighlightBackground": "#1E1E1E",
    "editorCursor.foreground": "#B994F4", "editorWidget.background": "#282A2C", "editorWidget.border": "#3C3F42",
    "editorHoverWidget.background": "#282A2C", "editorHoverWidget.border": "#3C3F42",
    "editorSuggestWidget.background": "#282A2C", "editorSuggestWidget.selectedBackground": "#3C3F42",
    "list.activeSelectionBackground": "#3C3F42", "list.hoverBackground": "#323437", "focusBorder": "#B994F4",
    "diffEditor.insertedTextBackground": "#8AC8AC33", "diffEditor.removedTextBackground": "#EF989833",
    "diffEditor.insertedLineBackground": "#8AC8AC1F", "diffEditor.removedLineBackground": "#EF98981F",
    "peekViewEditor.background": "#141618", "peekViewResult.background": "#1E1E1E", "peekView.border": "#B994F4",
    "scrollbarSlider.background": "#ECEDEE22", "scrollbarSlider.hoverBackground": "#ECEDEE33",
  },
  tokenColors: [
    { scope: ["keyword", "storage", "storage.type", "keyword.control"], settings: { foreground: "#F28B82" } },
    { scope: ["string", "constant.numeric", "constant.language"], settings: { foreground: "#7FB6F0" } },
    { scope: ["comment"], settings: { foreground: "#8B9098", fontStyle: "italic" } },
    { scope: ["entity.name.type", "entity.name.class", "support.type", "support.class"], settings: { foreground: "#F0A06E" } },
    { scope: ["entity.name.function", "support.function", "meta.function-call"], settings: { foreground: "#C2AAFF" } },
    { scope: ["variable.parameter"], settings: { foreground: "#E8C07A" } },
    // Keys and tags: JSON, YAML, TOML, HTML, CSS.
    { scope: ["support.type.property-name", "entity.name.tag", "meta.object-literal.key"], settings: { foreground: "#8AC8AC" } },
    { scope: ["entity.other.attribute-name", "variable.other.constant", "support.constant"], settings: { foreground: "#E8C07A" } },
    { scope: ["constant.character.escape", "string.regexp"], settings: { foreground: "#F0A06E" } },
    // Markdown.
    { scope: ["markup.heading", "entity.name.section"], settings: { foreground: "#C2AAFF", fontStyle: "bold" } },
    { scope: ["markup.bold"], settings: { fontStyle: "bold" } },
    { scope: ["markup.italic"], settings: { fontStyle: "italic" } },
    { scope: ["markup.inline.raw", "markup.fenced_code.block"], settings: { foreground: "#8AC8AC" } },
    { scope: ["markup.quote"], settings: { foreground: "#8B9098", fontStyle: "italic" } },
    { scope: ["punctuation.definition.list.begin.markdown", "markup.list punctuation.definition.list"], settings: { foreground: "#F0A06E" } },
    { scope: ["markup.underline.link"], settings: { foreground: "#7FB6F0" } },
    { scope: ["markup.inserted"], settings: { foreground: "#8AC8AC" } },
    { scope: ["markup.deleted"], settings: { foreground: "#EF9898" } },
  ],
};

// Daylight is Charcoal with each colour exchanged for its light-page one.
const LIGHT: Record<string, string> = {
  "#141618": "#F7F5FA", "#1E1E1E": "#EFECF4", "#282A2C": "#F4F2F8", "#323437": "#EAE6F1", "#3C3F42": "#E3DEEC",
  "#ECEDEE": "#34303D", "#5C6168": "#69637A", "#8B9098": "#69637A", "#B994F4": "#6B43AE", "#C2AAFF": "#6B43AE",
  "#F28B82": "#B03434", "#EF9898": "#B63A3A", "#7FB6F0": "#1C62A8", "#F0A06E": "#A4501C", "#E8C07A": "#8A5600", "#8AC8AC": "#1A6E4C",
};
const mapped = JSON.parse(JSON.stringify(charcoal).replace(/#[0-9A-F]{6}/g, (colour) => LIGHT[colour] ?? colour));
const daylight = {
  ...mapped,
  colors: {
    ...mapped.colors,
    "list.activeSelectionForeground": mapped.colors["editor.foreground"],
    "editorSuggestWidget.selectedForeground": mapped.colors["editor.foreground"],
    "quickInputList.focusForeground": mapped.colors["editor.foreground"],
    "list.focusHighlightForeground": mapped.colors["editorCursor.foreground"],
  },
  name: "Phren Daylight", type: "light",
};

export async function phrenThemeExtension(): Promise<void> {
  const { registerFileUrl, whenReady } = registerExtension({
    name: "phren-theme", publisher: "phren", version: "1.0.0", engines: { vscode: "*" },
    contributes: { themes: [{ id: "Phren Charcoal", label: "Phren Charcoal", uiTheme: "vs-dark", path: "./phren-charcoal.json" },
      { id: "Phren Daylight", label: "Phren Daylight", uiTheme: "vs", path: "./phren-daylight.json" }] },
  }, ExtensionHostKind.LocalProcess);
  registerFileUrl("./phren-charcoal.json", `data:application/json;base64,${btoa(JSON.stringify(charcoal))}`);
  registerFileUrl("./phren-daylight.json", `data:application/json;base64,${btoa(JSON.stringify(daylight))}`);
  await whenReady();
}
