// One stable colour per computer, by link order.
import { store } from "./store.js";

// Six Phren-palette hues. Not the accent purple (projects) or the status colours;
// by link order, so the first few computers never share a colour.
const HOST_HUES = ["#7FB6F0", "#F0A06E", "#6FD0D8", "#E79BD0", "#C8C27A", "#A5B4FC"];

export function hostColor(name) {
  const index = (store.merged?.computers ?? []).findIndex((c) => c.computer === name);
  if (index >= 0) return HOST_HUES[index % HOST_HUES.length];
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return HOST_HUES[hash % HOST_HUES.length];
}
