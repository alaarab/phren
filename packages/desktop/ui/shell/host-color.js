// One stable colour per computer, by link order.
import { store } from "./store.js";

// Six Phren-palette hues. Not the accent purple (projects) or the status colours;
// by link order, so the first few computers never share a colour.
// theme.css has them, darker on a light page.
const HOST_HUES = [1, 2, 3, 4, 5, 6].map((n) => `var(--host-${n})`);

export function hostColor(name) {
  const index = (store.merged?.computers ?? []).findIndex((c) => c.computer === name);
  if (index >= 0) return HOST_HUES[index % HOST_HUES.length];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return HOST_HUES[hash % HOST_HUES.length];
}
