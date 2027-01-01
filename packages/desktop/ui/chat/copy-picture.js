// Copy a picture from the chat: right-click (or Shift+F10) on it, or the button in the large view.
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

/** Offer Copy picture on `target`'s own menu; `img` is the loaded picture in it. */
export function offerCopyPicture(target, img) {
  target.addEventListener("contextmenu", (event) => {
    event.preventDefault(); event.stopPropagation();
    const at = target.getBoundingClientRect();
    openTabMenu({ items: [{ id: "copy-picture", label: "Copy picture", run: () => void copyPicture(img) }],
      x: event.clientX || at.left + 8, y: event.clientY || at.top + 8, label: "Picture menu", returnTo: target });
  });
}
