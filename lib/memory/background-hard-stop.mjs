// The last-resort stop for detached `--background` runs (upkeep, auto-review,
// freshness). Each job has its own time budget, but it is checked between
// steps, so a step that never returns (a hung git, sqlite3 or provider child)
// would keep the job, and the child, alive with nobody left to stop them. This
// timer ends the run regardless.
//
// The default sits above the largest budget any policy allows
// (upkeep.time_budget_s up to 3600 s; auto_review and freshness timeout_ms up
// to 600 s), so it never cuts a healthy run short. MNEMA_BACKGROUND_MAX_S
// overrides it (whole seconds, 1 to 86400); anything else is ignored.

export const BACKGROUND_HARD_STOP_DEFAULT_S = 7200;
const MAX_OVERRIDE_S = 86_400;

export function backgroundHardStopSeconds(env = process.env) {
  const raw = env.MNEMA_BACKGROUND_MAX_S;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return BACKGROUND_HARD_STOP_DEFAULT_S;
  const seconds = Number(raw);
  return seconds >= 1 && seconds <= MAX_OVERRIDE_S ? seconds : BACKGROUND_HARD_STOP_DEFAULT_S;
}

// Schedules `onStop` after `seconds`. The timer is unref'd: a run that finishes
// normally exits at once instead of waiting for it.
export function armBackgroundHardStop({ seconds, onStop, setTimer = setTimeout }) {
  const timer = setTimer(onStop, seconds * 1000);
  timer?.unref?.();
  return timer;
}

// Kills this run and every child it started. A triggered run is detached, so it
// leads its own process group and the group kill reaches a hung child too. Run
// by hand from a shell it leads no group (no group carries its pid), the group
// kill fails, and it kills only itself.
export function hardStopProcess({ pid = process.pid, kill = process.kill.bind(process) } = {}) {
  try {
    kill(-pid, 'SIGKILL');
  } catch {
    kill(pid, 'SIGKILL');
  }
}
