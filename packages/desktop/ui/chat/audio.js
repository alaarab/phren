import { hookGet } from "../api.js";
import { el } from "../dom.js";

export function audioPath(line) {
  const raw = line.trim();
  const path = raw.match(/^\[[^\]]*\]\((.+)\)$/)?.[1] ?? raw.match(/^`([^`]+)`$/)?.[1] ?? raw;
  if (path.length > 4096) return null;
  let name = path;
  if (/^https?:\/\//i.test(path)) {
    if (/\s/.test(path)) return null;
    try {
      const url = new URL(path);
      if (url.username || url.password) return null;
      name = url.pathname;
    } catch { return null; }
  } else if ((!/^(~?\/|[a-z]:[\\/])/i.test(path) && /\s/.test(path)) ||
             /(?:^|[\\/])\.\.(?:[\\/]|$)|[?#]|:\/\//.test(path)) return null;
  return /[^/\\]\.(mp3|m4a|wav|ogg|opus|flac|aac)$/i.test(name) ? path : null;
}

async function source(path, ctx, signal) {
  if (/^https?:\/\//i.test(path)) return path;
  const get = (route, query) => hookGet(ctx.computer, "/v1/files/" + route, { ...ctx.target, ...query }, { signal });
  const file = await get("resolve", { path: path.replaceAll("\\", "/") });
  const chunks = [];
  let offset = 0, version;
  for (;;) {
    const page = await get("range", { path: file.path, offset, length: 1048576, ...(version && { version }) });
    if (page.total > 128 * 1024 * 1024 || !page.length || page.offset !== offset) throw Error("Invalid clip size");
    version = page.version;
    chunks.push(Uint8Array.from(atob(page.data), c => c.charCodeAt(0)));
    offset += page.length;
    if (page.eof) return URL.createObjectURL(new Blob(chunks, { type: page.contentType }));
  }
}

let active;
export function audioCard(path, ctx, message) {
  const row = el("div", "ct-audio");
  const title = el("div", "", path.split(/[?#]/)[0].split(/[\\/]/).pop());
  const player = el("audio");
  const controls = el("div", "ct-audio-controls");
  const load = el("button", "ct-audio-load", "▶");
  load.ariaLabel = "Play";
  const slider = el("input");
  slider.type = "range";
  slider.ariaLabel = "Seek";
  slider.disabled = true;
  slider.value = "0";
  slider.step = "0.1";
  const time = el("span", "", "0:00 / –:––");
  const format = s => Math.floor(s / 60) + ":" + String(Math.floor(s % 60)).padStart(2, "0");
  slider.oninput = () => { player.currentTime = Number(slider.value); };
  player.ontimeupdate = player.ondurationchange = () => {
    if (!Number.isFinite(player.duration)) return;
    slider.disabled = false;
    slider.max = String(player.duration);
    slider.value = String(player.currentTime);
    time.textContent = format(player.currentTime) + " / " + format(player.duration);
  };
  function reset() {
    load.textContent = "▶";
    load.ariaLabel = "Play";
  }
  player.onpause = reset;
  controls.append(load, slider, time);
  const state = { stop() {
    controller?.abort();
    reset();
    player.pause();
  } };
  let controller;
  function activate() {
    if (active !== state) active?.stop();
    active = state;
  }
  async function play() {
    activate();
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    load.textContent = "…";
    try {
      if (!player.src) player.src = await source(path, ctx, signal);
      if (signal.aborted) return;

      await player.play();
    } catch {
      if (!signal.aborted) {
        reset();
        time.textContent = "Tap to retry";
        if (player.src.startsWith("blob:")) URL.revokeObjectURL(player.src);
        player.removeAttribute("src");
      }
    }
  }
  player.onplay = () => {
    activate();
    load.textContent = "Ⅱ";
    load.ariaLabel = "Pause";
  };
  player.onended = () => {
    const rows = [...message.querySelectorAll(".ct-audio")];
    const i = rows.indexOf(row);
    if (i >= 0 && active === state) rows[i + 1]?.dispatchEvent(new Event("playclip"));
  };
  row.addEventListener("playclip", play);
  load.onclick = () => player.paused ? play() : player.pause();
  row.append(title, controls);
  const observer = new MutationObserver(() => {
    if (row.isConnected) return;
    observer.disconnect();
    state.stop();
    if (active === state) active = null;
    if (player.src.startsWith("blob:")) URL.revokeObjectURL(player.src);
  });
  observer.observe(document, { childList: true, subtree: true });
  return row;
}
