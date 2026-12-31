import { dispatches, schedules } from "../../shell/resources.js";

// Publish each answer independently. Only the refresh indicator and first-run
// unread baseline need to wait for the whole round.
export async function readWork(online, { receipts, runs, scheduleLists, force, current, changed }) {
  let ok = true;
  const names = new Set(online.map((c) => c.computer));
  for (const map of [receipts, runs, scheduleLists]) {
    for (const computer of map.keys()) if (!names.has(computer)) map.delete(computer);
  }
  async function readDispatches(computer) {
    try {
      const body = await dispatches.read(computer, { force });
      if (!current()) return;
      const list = Array.isArray(body.dispatches) ? body.dispatches : [];
      receipts.set(computer, list.map((receipt) => ({ receipt, computer: receipt.computer || computer })));
    } catch (error) {
      if (!current()) return;
      if (error?.status !== 404) ok = false;
      if (!receipts.has(computer)) receipts.set(computer, []);
    }
    changed();
  }
  async function readSchedules(computer) {
    try {
      const body = await schedules.read(computer, { force });
      if (!current()) return;
      const list = Array.isArray(body.schedules) ? body.schedules : [];
      const out = [];
      for (const schedule of list) {
        if (schedule.owned === false) continue;
        for (const run of Array.isArray(schedule.lastRuns) ? schedule.lastRuns : []) {
          if (run.status === "launched" || run.status === "running") continue;
          out.push({ id: `run:${run.id}`, at: String(run.finishedAt ?? run.startedAt ?? ""), run, schedule, computer });
        }
      }
      scheduleLists.set(computer, list);
      runs.set(computer, out);
    } catch {
      if (!current()) return;
      if (!runs.has(computer)) runs.set(computer, []);
    }
    changed();
  }
  await Promise.all(online.flatMap(({ computer }) => [readDispatches(computer), readSchedules(computer)]));
  return ok && current();
}
