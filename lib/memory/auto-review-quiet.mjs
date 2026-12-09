// Keeps background auto-review quiet when a run could decide nothing new.
//
// A real project once started a ~2 minute run on every commit and session end
// for days while the AI provider was failing; each run decided nothing, because
// deferred candidates stay `unreviewed` and so always looked like work. After
// each background run this module records a fingerprint of what a run depends
// on (the inbox file, the AI provider's health, the policy file) in
// `cache/auto-review-state.json`; the trigger reads it back and skips when
// nothing it depends on has changed, when a run started too recently, or when
// the configured provider is down and the deterministic checks already ran.
// The file is a cache: losing it costs one extra run.
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from './atomic-file.mjs';
import { providerAvailability, readAiHealth } from './ai-health.mjs';
import { resolveAiReviewer } from './ai-resolve.mjs';
import { machineContext } from './ai-config.mjs';
import { memoryPaths } from './store.mjs';

export const AUTO_REVIEW_STATE_FILENAME = 'auto-review-state.json';

function statePath(root) {
  return join(memoryPaths(root).cache, AUTO_REVIEW_STATE_FILENAME);
}

export async function readQuietState(root) {
  try {
    const parsed = JSON.parse(await readFile(statePath(root), 'utf8'));
    return parsed && typeof parsed === 'object' && typeof parsed.started_at === 'string' && parsed.fingerprint && typeof parsed.fingerprint === 'object' ? parsed : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
}

export async function writeQuietState(root, state) {
  await atomicWriteFile(statePath(root), `${JSON.stringify(state, null, 2)}\n`, { fsync: false });
}

async function fileStamp(path) {
  try {
    const info = await stat(path);
    return `${info.size}:${Math.trunc(info.mtimeMs)}`;
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
}

// The health entries a run could be affected by: the configured provider's, or
// every provider's under `auto`. Only state and until, so a failure counter
// ticking up does not look like news.
function healthPart(health, provider) {
  const names = provider === 'auto' ? Object.keys(health.providers).sort() : [provider];
  return Object.fromEntries(names.map((name) => [name, `${health.providers[name]?.state ?? 'ok'}@${health.providers[name]?.until ?? ''}`]));
}

// { inbox, policy, health }: what the next run's decisions depend on.
export async function currentFingerprint(root, config) {
  const paths = memoryPaths(root);
  return {
    inbox: await fileStamp(paths.inbox),
    policy: await fileStamp(paths.policy),
    health: healthPart(await readAiHealth(root), config.ai.provider),
  };
}

// The configured provider when it may not be called now: { provider, until },
// else null. Under `auto` that means every usable tier is down.
export async function downProvider(root, config, { now = new Date(), env = process.env } = {}) {
  const provider = config.ai.provider;
  if (provider === 'none') return null;
  const health = await readAiHealth(root);
  if (provider !== 'auto') {
    const status = providerAvailability(health, provider, now);
    return status.available ? null : { provider, until: status.until };
  }
  const resolved = await resolveAiReviewer(config.ai, { root, health, context: machineContext({ env, now: () => now.getTime() }) });
  if (!resolved.exhausted) return null;
  const entry = resolved.skipped.find((item) => item.provider === resolved.provider) ?? resolved.skipped[0];
  return { provider: resolved.provider, until: entry?.until ?? null };
}

function sameInputs(left, right) {
  return left.inbox === right.inbox && left.policy === right.policy;
}

// Decides whether the trigger starts a run. Returns { skip: reason } or
// { skip: null }. Checks, in order: nothing a run depends on changed since the
// last one; the provider is down and the inbox and policy are as the last
// (deterministic) run left them; a run started less than min_interval_minutes
// ago.
export async function quietDecision(root, config, { now = new Date(), env = process.env } = {}) {
  const state = await readQuietState(root);
  if (!state) return { skip: null };
  const current = await currentFingerprint(root, config);
  const since = state.finished_at ?? state.started_at;
  if (JSON.stringify(current) === JSON.stringify(state.fingerprint)) return { skip: `nothing new to decide since ${since}` };
  if (sameInputs(current, state.fingerprint)) {
    const down = await downProvider(root, config, { now, env });
    if (down) return { skip: `AI provider ${down.provider} unavailable until ${down.until ?? 'further notice'}` };
  }
  const minutes = config.min_interval_minutes;
  const started = Date.parse(state.started_at);
  if (minutes > 0 && !Number.isNaN(started) && now.getTime() - started < minutes * 60000) {
    return { skip: `last run ${Math.max(0, Math.floor((now.getTime() - started) / 60000))} min ago` };
  }
  return { skip: null };
}
