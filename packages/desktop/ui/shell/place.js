// What an action, a row or an answer belongs to: one computer's copy of one project of one store.
// A page moves from place to place while buttons drawn before still stand there and reads are still on
// their way. So nothing looks up "the computer shown" when it runs: it carries the place it was made for,
// and is checked against the one shown. Pure; tested in src/ui-place.test.ts.

const text = (value) => (value == null ? "" : String(value));
/** `store` is "" for a computer's main store, which every route takes when no store is named. */
export const placeOf = (from) => ({ computer: text(from?.computer), store: text(from?.store), project: text(from?.project) });
export const placeKey = (from) => { const at = placeOf(from); return [at.computer, at.store, at.project].join("\u0000"); };

/** `read()` answers { computer, store, project } of what the page shows now. */
export function shownPlace(read) {
  /** The place shown now, to keep: for a read on its way, or for what is drawn now. */
  function hold() {
    const at = placeOf(read());
    const key = placeKey(at);
    return {
      ...at, key,
      /** Still the place shown. An answer for another one is dropped. */
      here: () => placeKey(read()) === key,
      /** A row for patchChildren that no other place's row is taken for. */
      row: (name, node, data) => ({ key: `${key}\u0000${name}`, node, data }),
    };
  }
  /** A handler for a control drawn now: `run` gets its place, and is not called once another is shown. */
  function action(run) {
    const at = hold();
    return (...args) => (at.here() ? run(at, ...args) : undefined);
  }
  return { hold, action };
}
