// The menu of a picture: right-click it, or Shift+F10 with the keyboard on it.
import { openTabMenu } from "../shell/tab-menu.js";
import { toast } from "./talk.js";

/** The clipboard takes PNG only, so any picture the browser can draw is redrawn as one. */
async function asPng(img) {
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
  canvas.getContext("2d").drawImage(img, 0, 0);
  return new Promise((done, fail) => canvas.toBlob((blob) => (blob ? done(blob) : fail(new Error("empty picture"))), "image/png"));
}

export async function copyPicture(img) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": asPng(img) })]);
    toast("Picture copied");
  } catch { toast("Could not copy this picture", { tone: "danger" }); }
}

/** What the bytes are, by their first ones: the Hook sends pictures without a type. */
export function pictureExtension(bytes) {
  const text = String.fromCharCode(...bytes.subarray(0, 12));
  if (text.startsWith("\x89PNG")) return "png";
  if (text.startsWith("\xff\xd8\xff")) return "jpg";
  if (text.startsWith("GIF8")) return "gif";
  if (text.startsWith("RIFF") && text.endsWith("WEBP")) return "webp";
  if (text.startsWith("BM")) return "bmp";
  return /^.{4}ftypavi[fs]/s.test(text) ? "avif" : "";
}

/** The picture's own file name, or "Picture"; an ending is added only where the name has none. */
export function pictureName(name, bytes) {
  const own = String(name ?? "").split(/[\\/]/).pop().trim() || "Picture";
  const ending = pictureExtension(bytes);
  return !ending || /\.[a-z0-9]{2,5}$/i.test(own) ? own : `${own}.${ending}`;
}

/** Save the file as it came, never a redrawn copy. The app asks where. */
async function savePicture({ blob, name }) {
  try {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url; link.hidden = true;
    link.download = pictureName(name, new Uint8Array(await blob.slice(0, 12).arrayBuffer()));
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch { toast("Could not save this picture", { tone: "danger" }); }
}

/** Open, Copy and Save on `target`'s own menu. `picture()` answers `{ img, blob, name, open? }` when it is asked for. */
export function offerPictureMenu(target, picture) {
  target.addEventListener("contextmenu", (event) => {
    event.preventDefault(); event.stopPropagation();
    const shown = picture();
    const at = target.getBoundingClientRect();
    openTabMenu({
      items: [
        ...(shown.open ? [{ id: "open-picture", label: "Open", run: shown.open }] : []),
        { id: "copy-picture", label: "Copy picture", run: () => void copyPicture(shown.img) },
        { id: "save-picture", label: "Save picture as\u2026", run: () => void savePicture(shown) },
      ],
      x: event.clientX || at.left + 8, y: event.clientY || at.top + 8, label: "Picture menu", returnTo: target,
    });
  });
}
