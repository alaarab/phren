// Computers: every linked computer with its load, its heavy jobs and its Hook version.
import { createComputers } from "./home/computers.js";
import { showSection } from "../shell/sections.js";
import { store } from "../shell/store.js";

export function mountComputers(root, { openSession = () => {} } = {}) {
  root.innerHTML = `
    <div class="home computers-page">
      <section class="home-block" data-block="computers">
        <h2 class="section-label">Computers <span class="count"></span><button class="home-block-link" type="button">Add computer</button></h2>
        <div class="home-list"></div>
      </section>
    </div>`;
  root.querySelector(".home-block-link").addEventListener("click", () => {
    showSection("settings");
    document.querySelector('.settings-tab[data-page="computers"]')?.click();
  });
  const state = { merged: null };
  let visible = false;
  const render = createComputers({ state, open: openSession, block: (name) => root.querySelector(`[data-block="${name}"]`) });
  const unsubscribe = store.subscribe((merged) => {
    state.merged = merged;
    if (visible) render();
  });
  return {
    show() { visible = true; render(); },
    hide() { visible = false; },
    destroy() { unsubscribe(); },
  };
}
