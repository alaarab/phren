// The reads nobody clicked for: pull requests, checks and repositories, asked at the start and again every few
// minutes. A browser opens six connections to one address and the page has one address for every computer, so a
// handful of slow answers from a Git host would hold up the chat just clicked until they are all in. These reads share
// one queue that leaves connections free. What the person asks for goes straight to api.js, never through here.

/** Reads out at once, of the browser's six connections. */
export const IN_TOTAL = 3;
/** And at one computer: one that does not answer leaves the others their turn. */
export const PER_COMPUTER = 2;

/** Run jobs with at most `total` running and `per` per computer: `limit(computer, run)`. `first`, for what was just
 * opened, goes ahead of the jobs still waiting and has one place more, so reads nobody looks at never hold it up. */
export function createLimiter(per = PER_COMPUTER, total = IN_TOTAL) {
  let running = 0;
  const byComputer = new Map();
  const queue = [];
  function pump() {
    for (let i = 0; i < queue.length; i++) {
      const job = queue[i], more = job.first ? 1 : 0;
      if (running >= total + more || (byComputer.get(job.computer) ?? 0) >= per + more) continue;
      queue.splice(i--, 1);
      running++;
      byComputer.set(job.computer, (byComputer.get(job.computer) ?? 0) + 1);
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
        running--;
        byComputer.set(job.computer, byComputer.get(job.computer) - 1);
        pump();
      });
    }
  }
  return (computer, run, { first = false } = {}) => new Promise((resolve, reject) => {
    queue[first ? "unshift" : "push"]({ computer, run, first, resolve, reject });
    pump();
  });
}

/** The one queue: `background(computer, run)` resolves with what `run` answers. */
export const background = createLimiter();

/** What the next click will probably ask for, read from the checkout itself: short, one at a time, and never behind a Git host. */
export const ahead = createLimiter(1, 1);
