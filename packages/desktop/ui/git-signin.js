import { hookPost } from "./api.js";
import { el } from "./dom.js";
import { store } from "./shell/store.js";
import { words } from "./git-words.js";
import { tokenPage } from "./git-review.js";
import { hostMark } from "./changes/util.js";

export const accounts = (computer, action, body = {}) => hookPost(computer, "/v1/git/accounts/" + action, body);

/** The computers that can hold accounts now. */
export const computers = () => (store.merged?.computers ?? [])
  .filter(c => c.state === "online" && store.can(c.computer, "gitAccounts")).map(c => c.computer);

/**
 * A change the paired phone says yes to. `call` gets one press, which is asked
 * about again until there is an answer, so nothing is asked or done twice.
 * `show` gets `{ title, cancel }` while the phone is asked and null once it
 * said yes. When `live` ends, nobody asks any more; the phone still can answer.
 */
export async function withPhone(computer, call, show = () => {}, live = () => true) {
  const press = crypto.randomUUID();
  const cancel = () => accounts(computer, "cancel", { press }).catch(() => { /* the phone's two minutes end it */ });
  let lost = 0, begun = false, shown;
  for (;;) {
    let answer;
    try { answer = await call(press); lost = 0; }
    catch (error) {
      if (!begun || error?.status || ++lost > 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (answer?.reason !== "confirm" && answer?.reason !== "working") return answer;
    begun = true;
    // Drawn once per step, so that Cancel stays under the pointer.
    const title = answer.reason === "confirm" ? answer.confirm?.title || "" : null;
    if (title !== shown) { shown = title; show(title === null ? null : { title, cancel }); }
    await new Promise(resolve => setTimeout(resolve, 250));
    if (!live()) return null;
  }
}

/** Instead of the form while the phone is asked. */
export function phoneBox(asking, nothing = "Nothing is saved until you say yes there.") {
  const box = el("div", "git-ask");
  box.setAttribute("role", "status");
  if (!asking) { box.append(el("strong", "", "Your phone said yes. One moment…")); return box; }
  const stop = control("Cancel", () => { stop.disabled = true; void asking.cancel(); });
  box.append(el("strong", "", "Confirm on your phone"), ...(asking.title ? [el("div", "", asking.title)] : []),
    el("div", "git-caption", "Open Phren on your phone. " + nothing), stop);
  return box;
}
export const PAIR_FIRST = "Pair a phone with this computer in the Phren app first: your phone says yes to each change of an account.";
const pairFirst = where => where === "this computer" ? PAIR_FIRST : PAIR_FIRST.replace("this computer", where);

// A login from the computer's environment may have no local username.
export async function verifiedLogin(computer, id) {
  const result = await accounts(computer, "check", { id }).catch(() => null);
  const account = result?.account;
  if (account?.id === id && account.state === "connected") return account.user;
}

export function control(label, run, kind) {
  const button = el("button", "git-control", label);
  button.type = "button";
  if (kind) button.prepend(hostMark(kind));
  button.addEventListener("click", () => { if (button.isConnected) run(); });
  return button;
}

// The Hook stops asking everywhere once a question was seen. Keep the one on
// screen in its own checkout until it is answered.
const open = new Set();
const question = (computer, domain, repository) => JSON.stringify([computer, domain, repository]);
export function needsLogin(data, computer) {
  return data?.available === false && data.host?.domain &&
    (data.reason === "auth" && data.host.kind || data.reason === "unknown-host" &&
      (data.ask || open.has(question(computer, data.host.domain, data.repository))));
}

// Keep one form across redraws of the same checkout. A detached form may
// finish a write but cannot advance a different page or keep polling.
/** `suggested` is what an unknown server says it is. It is shown as that, and only a press decides. */
export function signIn({ computer, host, suggested, project, repository, done, cancel, here, device, user }) {
  const { domain, kind } = host;
  const info = words(host);
  const where = computer === "This computer" ? "this computer" : computer;
  const card = el("div", "git-signin");
  const title = el("h2", "", kind ? "Sign in to " + info.name : "Is " + domain + " GitHub Enterprise, GitLab or gitboy?");
  const body = el("div", "git-options");
  const status = el("div", "git-message");
  status.setAttribute("role", "status");
  const live = () => card.isConnected && here();
  const say = text => { status.textContent = text; };
  const target = { domain, kind };
  let busy = false;
  /** One change the phone says yes to. The form comes back when it did not go through. */
  const ask = call => {
    const form = [...body.childNodes];
    const show = asking => { say(""); body.replaceChildren(phoneBox(asking)); };
    return withPhone(computer, call, show, live).finally(() => {
      if (live() && body.querySelector(".git-ask")) body.replaceChildren(...form);
    });
  };
  async function submit(run) {
    if (busy || !live()) return;
    busy = true;
    say("Checking…");
    try {
      const result = await run();
      if (!live()) return;
      if (result?.ok || result?.account?.state === "connected") done();
      else if (result?.reason === "cancelled") say("");
      else if (["denied", "timeout", "changed", "no-phone"].includes(result?.reason) && result.message) say(result.message);
      else say("Couldn’t sign in. Check the account and try again.");
    } catch {
      if (live()) say("Couldn’t sign in. Check the address and try again.");
    } finally { busy = false; }
  }
  card.append(title, el("div", "git-caption", kind
    ? [project && `See ${info.request.plural} and ${info.checks.plural} for ${project}`, computer].filter(Boolean).join(" · ")
    : "Phren will remember your choice on " + where + "."));
  if (kind) card.append(el("div", "git-address", host.apiHost || domain));
  card.append(body, status);
  if (!kind) {
    const id = question(computer, domain, repository);
    const choose = answer => submit(async () => {
      const result = await accounts(computer, "host", { domain, kind: answer });
      open.delete(id);
      return result;
    });
    // Only a card the person can see counts as asked, never a background read.
    if (!open.has(id)) {
      const seen = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting) || !live()) return;
        seen.disconnect();
        open.add(id);
        accounts(computer, "host", { domain, shown: true }).catch(() => {});
      });
      seen.observe(card);
    }
    const nameOf = k => k === "github" ? "GitHub Enterprise" : words({ kind: k }).name;
    const kinds = ["github", "gitlab", "gitboy"];
    // What the server says it is comes first. Only a press decides.
    const likely = kinds.includes(suggested);
    if (likely) kinds.sort((a, b) => (b === suggested) - (a === suggested));
    if (likely) card.insertBefore(el("div", "git-likely", `It looks like ${nameOf(suggested)}.`), body);
    for (const k of kinds) body.append(control(nameOf(k), () => choose(k), k));
    if (likely) body.firstChild.classList.add("first");
    card.append(control("Not now", () => choose("later")));
    return card;
  }

  card.append(control("Not now", cancel));
  if (domain === "github.com") {
    const name = el("input");
    name.placeholder = "GitHub username (optional)";
    name.setAttribute("aria-label", name.placeholder);
    name.value = user || "";
    const login = () => {
      const username = name.value.trim().replace(/^@/, "");
      return ask(press => accounts(computer, "add", { ...target, press, ...(username ? { user: username } : {}) }));
    };
    const check = () => submit(login);
    body.append(el("div", "", "Run gh auth login on " + where + ". Then return here. If you have several accounts, enter your username."), name, control("Check sign-in", check));
    // The computer may be remote. Also check automatically on return.
    const focus = () => { if (live() && card.getClientRects().length) check(); };
    window.addEventListener("focus", focus);
    const watch = new MutationObserver(() => {
      if (card.isConnected) return;
      window.removeEventListener("focus", focus);
      watch.disconnect();
    });
    watch.observe(document.body, { childList: true, subtree: true });
    return card;
  }

  function token() {
    const href = tokenPage({ kind, domain: host.apiHost || domain });
    if (!href) { say("Check the server address."); return; }
    const link = el("a", "", info.token.hint + " ↗");
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    const field = el("input");
    field.type = "password";
    field.autocomplete = "off";
    field.placeholder = "Paste token";
    field.setAttribute("aria-label", "Token");
    const send = () => {
      if (!field.value.trim()) { field.focus(); return; }
      submit(() => {
        const value = field.value.trim();
        field.value = "";
        return ask(press => host.apiHost && host.apiHost !== domain ? host.saveToken(value, press) : accounts(computer, "add", { ...target, token: value, press }));
      });
    };
    const go = control("Sign in", send);
    field.addEventListener("keydown", e => { if (e.key === "Enter") send(); });
    body.replaceChildren(link, field, go);
    needPhone(go, field);
  }
  /** No phone, no sign-in: the button is off and says what to do. */
  function needPhone(...parts) {
    accounts(computer, "phone").then(result => {
      if (!live() || result?.phone !== false) return;
      for (const part of parts) part.disabled = true;
      say(pairFirst(where));
    }).catch(() => { /* the Hook says it on the press */ });
  }

  async function begin() {
    const flow = await accounts(computer, "device");
    if (!live()) return;
    const url = new URL(flow.url);
    if (url.origin !== "https://gitlab.com") throw new Error();
    const visit = () => window.open(url.href, "_blank", "noopener,noreferrer");
    body.replaceChildren(el("strong", "git-address", flow.userCode), control("Open GitLab ↗", visit));
    say("Enter this code on GitLab, then return here.");
    visit();
    let interval = flow.interval;
    for (let count = 0; count < 900 && live() && Date.now() < flow.expires; count++) {
      await new Promise(resolve => setTimeout(resolve, Math.min(flow.expires - Date.now(), Math.max(1, interval) * 1000)));
      if (!live() || Date.now() >= flow.expires) break;
      const result = await ask(press => accounts(computer, "poll", { id: flow.id, press }));
      if (!result) return;
      if (result.state !== "pending") return result;
      interval = result.interval ?? interval;
    }
  }
  function offer(enabled) {
    if (!enabled) { token(); return; }
    const go = control("Continue with GitLab ↗", () => submit(async () => {
      try { return await begin(); } finally { if (live()) offer(true); }
    }));
    body.replaceChildren(go);
    needPhone(go);
  }
  if (kind === "gitlab" && domain === "gitlab.com" && (!host.apiHost || host.apiHost === domain) && device === undefined) {
    accounts(computer, "list").then(result => { if (live()) offer(result.gitlabDevice); }).catch(() => { if (live()) token(); });
  } else offer(domain === "gitlab.com" && device);
  return card;
}
