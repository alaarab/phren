// Paths belong to the computer that reported them, including Windows paths on a Unix desktop.
export function folderPath(value) {
  const path = String(value ?? "").replaceAll("\\", "/");
  const root = /^(?:[A-Za-z]:\/?|\/\/|\/)/.exec(path)?.[0] ?? "";
  const parts = path.slice(root.length).split("/").filter((part) => part && part !== ".");
  return root.toLowerCase() + parts.join("/");
}

export function folderName(value) {
  const path = folderPath(value).replace(/^[a-z]:/, "");
  return path.slice(path.lastIndexOf("/") + 1);
}

export function insideCheckout(cwd, checkout) {
  const dir = folderPath(checkout);
  const at = folderPath(cwd);
  return !!dir && !at.split("/").includes("..") && (at === dir || at.startsWith(dir.endsWith("/") ? dir : dir + "/"));
}
