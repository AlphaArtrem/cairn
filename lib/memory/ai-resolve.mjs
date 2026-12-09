// Which AI reviewer runs: the provider order for auto-review, the freshness
// recheck, and semantic confirmation.
//
// With `auto_review.ai.provider: auto` (the scaffold default), the first that
// is available wins:
//   1. openai     an OpenAI-compatible chat endpoint the owner configured
//                 (base URL + model, key from the environment or Keychain; a
//                 loopback server such as LM Studio needs no key). Covers
//                 OpenAI, DeepSeek, Anthropic's OpenAI-compatible endpoint,
//                 OpenRouter, and local servers.
//   2. claude-cli the Claude Code CLI, headless, on the owner's login
//                 (skipped when `claude auth status` says it is signed out).
//   3. codex-cli  the Codex CLI, headless, on the owner's login (skipped when
//                 `codex login status` says it is signed out).
//   4. none       machine checks only (high risk escalates).
// The native `anthropic` provider (ANTHROPIC_API_KEY) is used only when named
// explicitly; the key alone never jumps ahead of the CLIs.
//
// Under `auto`, a tier that ai-health.mjs records as unavailable now (out of
// quota, signed out, failing) is skipped, and when every usable tier is down the
// first one is still chosen so callers defer instead of deciding without a
// reviewer. The reviewer (ai-reviewer.mjs) re-resolves once mid-run the same way.
//
// Precedence: a project policy `none` is final (the project opted out of
// sending data to any model); an explicit policy provider wins; with `auto`,
// the owner may pin a provider with MNEMA_AI_PROVIDER or the user config's
// `ai.provider`.
import { cliLoginStatus, discoverCli } from './ai-cli.mjs';
import { describeEndpointKey, loadUserConfig, machineContext, resolveEndpoint, userProviderOverride } from './ai-config.mjs';
import { providerAvailability, readAiHealth } from './ai-health.mjs';
import { keychainReader } from './keychain.mjs';

const CODEX_MODEL_ENV = 'MNEMA_CODEX_MODEL';

function tier(name, status, detail) {
  return { tier: name, status, detail };
}

// The tier-1 endpoint, usable when a key is available or the host is
// loopback. Returns { usable, endpoint, key, detail }.
async function endpointTier(ai, userConfig, context, notes) {
  const endpoint = resolveEndpoint('ai', { userConfig, policyEndpoint: ai.endpoint ?? null, env: context.env, notes });
  if (!endpoint) return { usable: false, endpoint: null, key: null, detail: 'no OpenAI-compatible endpoint configured' };
  const key = await describeEndpointKey('ai', endpoint, { env: context.env, readSecret: keychainReader(context) });
  if (key.set || endpoint.loopback) {
    return { usable: true, endpoint, key, detail: `${endpoint.base_url} (${endpoint.model}) from ${endpoint.source}; key ${key.set ? `${key.name} from ${key.from}` : 'not needed (loopback)'}` };
  }
  return { usable: false, endpoint, key, detail: `${endpoint.base_url} from ${endpoint.source}, but no usable key (${key.reason})` };
}

function codexModel(userConfig, env) {
  const fromEnv = typeof env[CODEX_MODEL_ENV] === 'string' ? env[CODEX_MODEL_ENV].trim() : '';
  if (/^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,199}$/.test(fromEnv)) return fromEnv;
  return userConfig.config.ai.codex_model ?? null;
}

// Builds the resolution for one concrete provider name.
async function concrete(provider, ai, { userConfig, context, notes, via }) {
  const base = { provider, via, notes };
  if (provider === 'none') return { ...base, reason: `no AI reviewer (${via})`, models: null };
  if (provider === 'command') return { ...base, reason: `project command ${ai.command?.[0] ?? '(missing)'} (${via})`, models: { model: ai.model, escalation_model: ai.escalation_model } };
  if (provider === 'anthropic') {
    return { ...base, reason: `Anthropic Messages API with ANTHROPIC_API_KEY (${via})`, models: { model: ai.model, escalation_model: ai.escalation_model } };
  }
  if (provider === 'openai') {
    const endpoint = await endpointTier(ai, userConfig, context, notes);
    return {
      ...base,
      reason: `OpenAI-compatible endpoint ${endpoint.detail} (${via})`,
      endpoint: endpoint.endpoint,
      key: endpoint.key,
      models: endpoint.endpoint ? { model: endpoint.endpoint.model, escalation_model: endpoint.endpoint.escalation_model ?? endpoint.endpoint.model } : null,
    };
  }
  const tool = provider === 'claude-cli' ? 'claude' : 'codex';
  const cli = await discoverCli(tool, context);
  const models = tool === 'claude'
    ? { model: ai.model, escalation_model: ai.escalation_model }
    : { model: codexModel(userConfig, context.env), escalation_model: codexModel(userConfig, context.env) };
  const login = cli.found ? await cliLoginStatus(tool, cli.path, { env: context.env, now: context.now }) : null;
  const detail = !cli.found ? `unavailable: ${cli.reason}` : login.state === 'logged-out' ? `${cli.reason}, but ${login.detail}` : cli.reason;
  return { ...base, reason: `${detail} (${via})`, bin: cli.found ? cli.path : null, cli, login, models };
}

// The recorded health for a resolution: the caller's own copy (a reviewer adds
// what it marked in memory), else the project's cache file, else none. A cache
// that cannot be read means no provider is known to be down.
async function healthFor(root, health) {
  if (health) return health;
  if (!root) return null;
  try {
    return await readAiHealth(root);
  } catch {
    return null;
  }
}

function unavailableNow(health, provider, context) {
  if (!health) return null;
  const status = providerAvailability(health, provider, typeof context.now === 'function' ? context.now() : Date.now());
  return status.available ? null : { provider, class: status.class, until: status.until };
}

function describeUnavailable(item) {
  return `unavailable until ${item.until} (${item.class})`;
}

// Resolves the reviewer for the normalized `auto_review.ai` settings. Returns
// { provider, reason, via, tiers, models, endpoint?, key?, bin?, notes,
// userConfig, skipped, exhausted }. `key` describes where a key comes from,
// never its value.
//
// Under `auto`, a tier that ai-health.mjs records as unavailable now is skipped
// (the tier says why) and `skipped` lists it. When every usable tier is
// unavailable the first usable one is still resolved, with `exhausted` set: its
// callers get the `unavailable` answer and defer, which resolving to `none`
// would not do (a low-risk candidate would be accepted on machine checks).
// Options: context (a machineContext), userConfig (reuse), root (reads the
// health cache), health (a readAiHealth-shaped object, instead of root).
export async function resolveAiReviewer(ai, { context = machineContext(), userConfig = null, root = null, health = null } = {}) {
  const config = userConfig ?? await loadUserConfig(context);
  const notes = config.diagnostics.map((item) => `user config ignored: ${item.path} ${item.message}`);
  const options = { userConfig: config, context, notes };

  if (ai.provider !== 'auto') {
    return { ...await concrete(ai.provider, ai, { ...options, via: 'set in the project policy' }), tiers: [], skipped: [], exhausted: false, userConfig: config };
  }
  const pinned = userProviderOverride('ai', config, context.env, notes);
  if (pinned && pinned.provider !== 'auto') {
    return { ...await concrete(pinned.provider, ai, { ...options, via: `pinned by ${pinned.source}` }), tiers: [], skipped: [], exhausted: false, userConfig: config };
  }

  const known = await healthFor(root, health);
  const tiers = [];
  const skipped = [];
  // The first usable tier that is unavailable, kept for when no tier is free.
  let fallback = null;

  // Records one usable tier: returns true when it is the one to use.
  const consider = (name, build, detail) => {
    const down = unavailableNow(known, name, context);
    if (!down) {
      tiers.push(tier(name, 'used', detail));
      return true;
    }
    skipped.push(down);
    tiers.push(tier(name, 'skipped', `${describeUnavailable(down)}; ${detail}`));
    fallback ??= { name, build, detail, index: tiers.length - 1 };
    return false;
  };
  const chosen = (resolved) => ({ ...resolved, tiers, skipped, exhausted: false, userConfig: config });

  const endpoint = await endpointTier(ai, config, context, notes);
  const openaiResolution = () => ({
    provider: 'openai',
    via: 'auto',
    reason: `OpenAI-compatible endpoint ${endpoint.detail}`,
    endpoint: endpoint.endpoint,
    key: endpoint.key,
    models: { model: endpoint.endpoint.model, escalation_model: endpoint.endpoint.escalation_model ?? endpoint.endpoint.model },
    notes,
  });
  if (endpoint.usable) {
    if (consider('openai', openaiResolution, endpoint.detail)) return chosen(openaiResolution());
  } else {
    tiers.push(tier('openai', 'skipped', endpoint.detail));
  }
  for (const tool of ['claude', 'codex']) {
    const cli = await discoverCli(tool, context);
    const provider = tool === 'claude' ? 'claude-cli' : 'codex-cli';
    // Installed but signed out: skip rather than escalate every candidate.
    const login = cli.found ? await cliLoginStatus(tool, cli.path, { env: context.env, now: context.now }) : null;
    const usable = cli.found && login.state !== 'logged-out';
    const detail = cli.found ? `${cli.reason}; ${login.detail}` : cli.reason;
    if (!usable) {
      tiers.push(tier(provider, 'skipped', detail));
      continue;
    }
    const build = () => concrete(provider, ai, { ...options, via: 'auto' });
    if (consider(provider, build, detail)) return chosen(await build());
  }
  if (fallback) {
    // Every usable tier is down: resolve the first anyway so callers defer.
    tiers[fallback.index] = tier(fallback.name, 'used', `${tiers[fallback.index].detail}; every usable provider is unavailable, so this one is asked and callers defer`);
    return { ...chosen(await fallback.build()), exhausted: true };
  }
  tiers.push(tier('none', 'used', 'machine checks only; high-risk items escalate'));
  return { provider: 'none', via: 'auto', reason: 'no usable OpenAI-compatible endpoint, signed-in Claude Code CLI, or signed-in Codex CLI', models: null, tiers, skipped, exhausted: false, notes, userConfig: config };
}
