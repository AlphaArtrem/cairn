// Two small helpers for overlapping slow provider calls while keeping every
// write in one fixed order (Phase 36.8, used by auto-review.mjs).
//
// runOrdered runs `run(job)` for up to `concurrency` jobs at once, starting
// them in job order, and hands each result to `apply(job, value, index)` one at
// a time in job order, as soon as that job's result and all earlier ones have
// been applied. Only `run` overlaps; `apply` never does, so a caller that
// writes in `apply` writes in the order it would have written sequentially.
// At concurrency 1 nothing overlaps at all: each job is run and applied before
// the next one starts, exactly as a plain loop would.
//
// createLimiter bounds how many tasks run at once across callers that do not
// share a pool (a worker's provider call and the writer's own follow-up call):
// first come, first served, and a failing task still frees its slot.

// A promise settled from outside.
function deferred() {
  let settle;
  const promise = new Promise((resolve) => { settle = resolve; });
  return { promise, settle };
}

export async function runOrdered(jobs, { concurrency, run, apply }) {
  if (concurrency <= 1) {
    for (const [index, job] of jobs.entries()) await apply(job, await run(job, index), index);
    return;
  }
  const results = jobs.map(() => deferred());
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (!stopped && next < jobs.length) {
      const index = next;
      next += 1;
      try {
        results[index].settle({ value: await run(jobs[index], index) });
      } catch (error) {
        results[index].settle({ error });
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, worker);
  try {
    for (const [index, job] of jobs.entries()) {
      const result = await results[index].promise;
      if (result.error) throw result.error;
      await apply(job, result.value, index);
    }
  } finally {
    // Whatever stopped the loop, start nothing new and let the calls already
    // in flight finish before the caller carries on.
    stopped = true;
    await Promise.all(workers);
  }
}

export function createLimiter(limit) {
  let open = 0;
  const waiting = [];
  // A freed slot goes straight to the first waiter, so a new caller cannot
  // slip in between the release and the waiter resuming.
  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else open -= 1;
  };
  return {
    async run(task) {
      if (open >= limit) await new Promise((resolve) => waiting.push(resolve));
      else open += 1;
      try {
        return await task();
      } finally {
        release();
      }
    },
  };
}
