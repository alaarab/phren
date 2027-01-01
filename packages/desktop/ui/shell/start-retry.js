// A plain script ahead of everything it watches. The browser cancels running requests when a network
// interface comes or goes (Wi-Fi, a VPN, a container), even to localhost, and one cancelled module
// leaves the page empty for good. So a start that lost a module or a stylesheet loads again, at most
// three times within half a minute: a file that is really missing must not reload the page for ever.
// Once the app has drawn its menu this does nothing any more: the window may hold unsaved work.
(() => {
  const KEY = "phren.desktop.start-retry", TRIES = 3, WITHIN_MS = 30_000;
  const started = () => !!document.getElementById("section-pills")?.childElementCount;
  let retrying = false;
  document.addEventListener("error", (event) => {
    const el = event.target;
    if (retrying || started() || !(el?.matches?.('script[type="module"], script[src$="theme-boot.js"], link[rel="stylesheet"]'))) return;
    try {
      const last = JSON.parse(sessionStorage.getItem(KEY)) ?? { count: 0, since: 0 };
      const now = Date.now();
      const { count, since } = now - last.since < WITHIN_MS ? last : { count: 0, since: now };
      if (count >= TRIES) return;
      sessionStorage.setItem(KEY, JSON.stringify({ count: count + 1, since }));
      retrying = true;
      setTimeout(() => location.reload(), 250 * (count + 1));
    } catch { /* no storage to count in: leave the page as it is */ }
  }, true);
})();
