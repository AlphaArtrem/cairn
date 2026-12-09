// Headless AI reviewers (Claude Code or Codex run by auto-review, or a
// command provider) may read project memory but never write it: a reviewer
// that deliberately has no tools must not be able to record, review, or append
// through an MCP server or the CLI the user has configured for it.
//
// Every headless reviewer process runs with MNEMA_HEADLESS_REVIEWER=1
// (ai-cli.mjs headlessEnv, ai-reviewer.mjs for command providers). The CLI and
// the MCP tools check it before any write and refuse with
// `review.headless_refused`. The guard is the environment variable only: a
// CLI that does not pass its environment to the MCP servers it starts is not
// covered by it.
export const HEADLESS_REVIEWER_ENV = 'MNEMA_HEADLESS_REVIEWER';

export function isHeadlessReviewer(env = process.env) {
  return ['1', 'true', 'yes'].includes(String(env[HEADLESS_REVIEWER_ENV] ?? '').trim().toLowerCase());
}

// Diagnostics for a write attempted inside a headless reviewer, or null.
export function headlessWriteRefusal(what, env = process.env) {
  if (!isHeadlessReviewer(env)) return null;
  return [{
    code: 'review.headless_refused',
    path: what,
    message: `${what} writes project memory, and this process is a headless AI reviewer (${HEADLESS_REVIEWER_ENV} is set); headless reviewers may only read memory`,
  }];
}
