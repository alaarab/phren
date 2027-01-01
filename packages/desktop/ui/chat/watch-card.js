import { el } from "../dom.js";
import { eye } from "../pull-watch.js";

/** The card a wake of Watch gets in the chat, in place of the message the
 * agent was sent; that message stays readable behind "What the agent was told". */
export function buildWatchCard(wake) {
  const card = el("div", "ct-watch");
  const head = el("div", "ct-watch-head");
  head.append(eye("ct-watch-eye"), el("span", null, "Watch woke the agent"));
  const cause = el("div", "ct-watch-cause");
  const request = el(wake.url ? "a" : "span", "ct-watch-link", wake.request);
  if (wake.url) { request.href = wake.url; request.target = "_blank"; request.rel = "noopener noreferrer"; }
  cause.append(request, ` · ${wake.cause}`);
  card.append(head, cause, el("div", "ct-watch-count", wake.sha ? `${wake.count} · ${wake.sha}` : wake.count));
  if (wake.body) {
    const more = el("details", "ct-watch-more");
    more.append(el("summary", null, "What the agent was told"), el("div", "ct-watch-told", wake.body));
    card.append(more);
  }
  return card;
}
