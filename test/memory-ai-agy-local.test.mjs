// Antigravity CLI (`agy`) and local model servers (LM Studio, Ollama) as AI
// reviewers, the auto order across every provider, AI-on-by-default policy
// defaults with the offline fallback, and the user-config writer setup uses.
//
// Hermetic: fake binaries on an injected PATH, mocked fetch, temporary HOME,
// systemDirs [] so the machine's own install locations are never searched.
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { machineContext, updateUserConfig, USER_AI_PROVIDERS } from '../lib/memory/ai-config.mjs';
import { resolveAiReviewer } from '../lib/memory/ai-resolve.mjs';
import { AGY_REVIEW_PROMPT, CLI_TOOLS, agyReviewArgs, clearCliDiscoveryCache, clearCliLoginCache, parseAgyOutput } from '../lib/memory/ai-cli.mjs';
import { createAiReviewer } from '../lib/memory/ai-reviewer.mjs';
import { clearKeychainCache } from '../lib/memory/keychain.mjs';
import { AI_PROVIDERS, normalizeAutoReviewConfig, scaffoldAutoReviewSection } from '../lib/memory/auto-review-config.mjs';
import { normalizeRetrievalConfig } from '../lib/memory/retrieval-adapters/config.mjs';
import { clearProbeCache, resolveAutoProvider } from '../lib/memory/retrieval-adapters/embedding-providers.mjs';

// Hermetic default for anything that reads the real machine.
process.env.MNEMA_DISCOVERY = 'off';

const SUPPORTS = { verdict: 'supports', confidence: 0.95, reason: 'Line 3 states it.' };
const REQUEST = { candidate: { id: 'mem_agy_test' } };
const LM_MODELS = 'http://127.0.0.1:1234/v1/models';
const OLLAMA_MODELS = 'http://127.0.0.1:11434/v1/models';

async function tempDir(label) {
  return mkdtemp(join(tmpdir(), `mnema-agy-${label}-`));
}

async function executable(path, text) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, text, 'utf8');
  await chmod(path, 0o755);
  return path;
}

// A fake `agy`: logs argv, cwd, stdin, and the review-request.md it finds in
// its working folder (the temp folder is removed after the call), then answers
// by the mode in `modeFile`.
async function fakeAgy(dir, mode = 'success') {
  const log = join(dir, 'agy-calls.jsonl');
  const modeFile = join(dir, 'agy-mode.txt');
  await writeFile(modeFile, mode, 'utf8');
  const script = `#!${process.execPath}
const fs = require('fs');
const stdin = (() => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } })();
let request = null;
try { request = fs.readFileSync('review-request.md', 'utf8'); } catch {}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, stdin, request }) + '\\n');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const verdict = ${JSON.stringify(SUPPORTS)};
if (mode === 'fail') process.exit(3);
if (mode === 'garbage') { process.stdout.write('not json'); process.exit(0); }
if (mode === 'error') { process.stdout.write(JSON.stringify({ conversation_id: 'c1', status: 'ERROR', error: 'model overloaded', response: '' })); process.exit(0); }
if (mode === 'notice') process.stderr.write('Tool use is not permitted in print mode; continuing without tools.\\n');
process.stdout.write(JSON.stringify({ conversation_id: 'c1', status: 'SUCCESS', response: JSON.stringify(verdict), usage: {} }));
`;
  const path = await executable(join(dir, 'bin', 'agy'), script);
  return {
    path,
    setMode: (value) => writeFile(modeFile, value, 'utf8'),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

// A fake claude or codex that only answers login status: enough for discovery
// and the login check, never asked to review in these tests.
async function fakeLoginCli(dir, tool, { loggedIn = true } = {}) {
  const body = tool === 'claude'
    ? `process.stdout.write(JSON.stringify({ loggedIn: ${loggedIn}, authMethod: 'claude.ai' }));`
    : `process.stdout.write(${loggedIn ? "'Logged in using ChatGPT\\n'" : "'Not logged in\\n'"});`;
  return executable(join(dir, 'bin', tool), `#!${process.execPath}\n${body}\nprocess.exit(${loggedIn ? 0 : 1});\n`);
}

async function refusingFetch() {
  throw new TypeError('fetch failed');
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

// Routes by URL; unknown URLs refuse like a closed port.
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : null });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed');
    return route({ url, init, body: init.body ? JSON.parse(init.body) : null });
  };
  return { fetchImpl, calls };
}

function machine({ home, path = '', env = {}, fetchImpl = refusingFetch } = {}) {
  clearCliDiscoveryCache();
  clearCliLoginCache();
  clearKeychainCache();
  clearProbeCache();
  return machineContext({ env: { HOME: home, PATH: path, ...env }, home, platform: 'linux', fetchImpl, systemDirs: [] });
}

function autoAi(overrides = {}) {
  return { ...normalizeAutoReviewConfig({ ai: { provider: 'auto' } }).ai, ...overrides };
}

async function writeUserConfig(home, config) {
  await mkdir(join(home, '.mnema'), { recursive: true });
  await writeFile(join(home, '.mnema', 'config.json'), JSON.stringify(config), 'utf8');
}

// LM Studio and Ollama both list a chat model after an embedding model.
const lmModels = () => jsonResponse({ data: [{ id: 'text-embedding-nomic-embed-text-v1.5' }, { id: 'qwen3-8b' }] });
const ollamaModels = () => jsonResponse({ data: [{ id: 'nomic-embed-text:latest' }, { id: 'llama3.2:3b' }] });

// ---------------------------------------------------------------------------
// agy: arguments, request file, output

test('agy registers as a CLI tool and is an accepted provider everywhere', () => {
  assert.deepEqual(CLI_TOOLS.agy, { env: 'MNEMA_AGY_BIN', binary: 'agy', provider: 'agy-cli', label: 'Antigravity CLI' });
  for (const name of ['agy-cli', 'lmstudio', 'ollama']) {
    assert.ok(AI_PROVIDERS.includes(name), `policy provider ${name}`);
    assert.ok(USER_AI_PROVIDERS.includes(name), `user provider ${name}`);
  }
});

test('agy runs headless with a fixed short prompt, JSON output, plan mode, and a timeout in seconds', () => {
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 120000 }), [
    '-p', AGY_REVIEW_PROMPT,
    '--output-format', 'json',
    '--mode', 'plan',
    '--print-timeout', '120s',
  ]);
  assert.match(AGY_REVIEW_PROMPT, /review-request\.md/);
  // The timeout rounds up, so a call is never cut shorter than asked.
  assert.deepEqual(agyReviewArgs({ model: null, timeoutMs: 44001 }).slice(-2), ['--print-timeout', '45s']);
  assert.deepEqual(agyReviewArgs({ model: 'gemini-3-pro', timeoutMs: 1000 }).slice(-2), ['--model', 'gemini-3-pro']);
});

test('agy output: SUCCESS yields the response text, anything else an error', () => {
  assert.deepEqual(parseAgyOutput(JSON.stringify({ conversation_id: 'c', status: 'SUCCESS', response: 'hello' })), { ok: true, text: 'hello' });
  const failed = parseAgyOutput(JSON.stringify({ status: 'ERROR', error: 'model overloaded' }));
  assert.equal(failed.ok, false);
  assert.match(failed.error, /model overloaded/);
  assert.equal(parseAgyOutput('not json').ok, false);
  assert.equal(parseAgyOutput(JSON.stringify({ status: 'SUCCESS', response: '' })).ok, false);
});

test('agy review writes review-request.md in its working folder, not stdin or the project', async () => {
  const dir = await tempDir('review');
  const agy = await fakeAgy(dir);
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli', cli_timeout_ms: 45000 }), { context, env: context.env });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.verdict.verdict, 'supports');
  assert.match(answer.model, /^agy-cli:/);

  const [call] = await agy.calls();
  assert.deepEqual(call.argv, ['-p', AGY_REVIEW_PROMPT, '--output-format', 'json', '--mode', 'plan', '--print-timeout', '45s']);
  assert.ok(call.request?.includes('mem_agy_test'), 'the review data is in review-request.md');
  assert.ok(call.request.includes('review_data'), 'the full request, not just the instruction');
  assert.ok(!call.argv.join(' ').includes('mem_agy_test'), 'project data is never in argv');
  assert.equal(call.stdin, '');
  assert.ok(!call.cwd.startsWith(dir + '/bin'), 'runs in a temporary folder');
  assert.equal(call.env.MNEMA_HOOKS_DISABLED, '1');
});

test('agy uses the model from the user config', async () => {
  const dir = await tempDir('model');
  const agy = await fakeAgy(dir);
  await writeUserConfig(dir, { version: 1, ai: { agy_model: 'gemini-3-pro' } });
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli' }), { context, env: context.env });
  assert.equal((await reviewer.review(REQUEST)).ok, true);
  const [call] = await agy.calls();
  assert.deepEqual(call.argv.slice(-2), ['--model', 'gemini-3-pro']);
});

test('agy ERROR status, bad output, and a crash are failures, never throws; stderr notices are not fatal', async () => {
  const dir = await tempDir('modes');
  const agy = await fakeAgy(dir, 'error');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi({ provider: 'agy-cli' }), { context, env: context.env });
  const failed = await reviewer.review(REQUEST);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /model overloaded/);
  await agy.setMode('garbage');
  assert.equal((await reviewer.review(REQUEST)).ok, false);
  await agy.setMode('fail');
  assert.equal((await reviewer.review(REQUEST)).ok, false);
  await agy.setMode('notice');
  const notice = await reviewer.review(REQUEST);
  assert.equal(notice.ok, true, JSON.stringify(notice));
});

// ---------------------------------------------------------------------------
// Auto order: claude -> codex -> agy -> lmstudio -> ollama -> none

test('auto falls through claude, codex, agy, LM Studio, Ollama to no AI', async () => {
  const dir = await tempDir('order');
  const bin = join(dir, 'bin');
  const both = mockFetch({ [LM_MODELS]: lmModels, [OLLAMA_MODELS]: ollamaModels });
  const ollamaOnly = mockFetch({ [OLLAMA_MODELS]: ollamaModels });
  const lmOnly = mockFetch({ [LM_MODELS]: lmModels });
  const pick = async (path, fetched) => (await resolveAiReviewer(autoAi(), { context: machine({ home: dir, path, fetchImpl: fetched.fetchImpl }) }));

  // Nothing installed and nothing listening: machine checks only.
  const none = await pick(bin, mockFetch({}));
  assert.equal(none.provider, 'none');
  assert.deepEqual(none.tiers.map((item) => item.tier), ['openai', 'claude-cli', 'codex-cli', 'agy-cli', 'lmstudio', 'ollama', 'none']);

  // Ollama alone, then LM Studio ahead of it.
  const ollama = await pick(bin, ollamaOnly);
  assert.equal(ollama.provider, 'ollama');
  assert.equal(ollama.models.model, 'llama3.2:3b', 'the first model that is not an embedding model');
  assert.equal((await pick(bin, lmOnly)).provider, 'lmstudio');
  const lm = await pick(bin, both);
  assert.equal(lm.provider, 'lmstudio');
  assert.equal(lm.models.model, 'qwen3-8b');
  assert.equal(lm.endpoint.base_url, 'http://127.0.0.1:1234/v1');

  // agy beats the local servers.
  await fakeAgy(dir);
  assert.equal((await pick(bin, both)).provider, 'agy-cli');

  // A signed-out codex is skipped; a signed-in one wins over agy.
  await fakeLoginCli(dir, 'codex', { loggedIn: false });
  assert.equal((await pick(bin, both)).provider, 'agy-cli');
  await fakeLoginCli(dir, 'codex', { loggedIn: true });
  assert.equal((await pick(bin, both)).provider, 'codex-cli');

  // claude wins over everything.
  await fakeLoginCli(dir, 'claude', { loggedIn: true });
  assert.equal((await pick(bin, both)).provider, 'claude-cli');
});

test('local servers are not probed when discovery is off, but are used when named explicitly', async () => {
  const dir = await tempDir('discovery-off');
  const served = mockFetch({ [LM_MODELS]: lmModels });
  const off = machine({ home: dir, env: { MNEMA_DISCOVERY: 'off' }, fetchImpl: served.fetchImpl });
  assert.equal((await resolveAiReviewer(autoAi(), { context: off })).provider, 'none');
  assert.equal(served.calls.length, 0);
  const named = await resolveAiReviewer(autoAi({ provider: 'lmstudio' }), { context: off });
  assert.equal(named.provider, 'lmstudio');
  assert.equal(named.models.model, 'qwen3-8b');
});

test('a local server review goes to its chat endpoint with the chosen model, without a key', async () => {
  const dir = await tempDir('local-review');
  const served = mockFetch({
    [LM_MODELS]: lmModels,
    'http://127.0.0.1:1234/v1/chat/completions': () => jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(SUPPORTS) } }] }),
  });
  const context = machine({ home: dir, fetchImpl: served.fetchImpl });
  const reviewer = await createAiReviewer(autoAi({ provider: 'lmstudio' }), { context, env: context.env, fetchImpl: served.fetchImpl });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const chat = served.calls.find((call) => call.url.endsWith('/chat/completions'));
  assert.equal(chat.body.model, 'qwen3-8b');
  assert.equal(chat.init.headers.authorization, undefined);
});

test('Ollama uses OLLAMA_HOST for its OpenAI-compatible endpoint', async () => {
  const dir = await tempDir('ollama-host');
  const served = mockFetch({ 'http://10.0.0.5:11434/v1/models': ollamaModels });
  const context = machine({ home: dir, env: { OLLAMA_HOST: 'http://10.0.0.5:11434' }, fetchImpl: served.fetchImpl });
  const resolved = await resolveAiReviewer(autoAi(), { context });
  assert.equal(resolved.provider, 'ollama');
  assert.equal(resolved.endpoint.base_url, 'http://10.0.0.5:11434/v1');
});

// ---------------------------------------------------------------------------
// AI on by default, explicit off still off, offline fallback

test('without policy sections, AI review and embeddings are on', () => {
  const review = normalizeAutoReviewConfig(undefined);
  assert.deepEqual(review.trigger, ['session-end', 'post-commit']);
  assert.equal(review.ai.provider, 'auto');
  const embeddings = normalizeRetrievalConfig(undefined).adapters.embeddings;
  assert.equal(embeddings.enabled, true);
  assert.equal(embeddings.provider, 'auto');
  assert.deepEqual(scaffoldAutoReviewSection(), { trigger: ['session-end', 'post-commit'], ai: { provider: 'auto' } });
});

test('explicit provider none and enabled false still turn AI off', () => {
  const review = normalizeAutoReviewConfig({ trigger: [], ai: { provider: 'none' } });
  assert.deepEqual(review.trigger, []);
  assert.equal(review.ai.provider, 'none');
  const embeddings = normalizeRetrievalConfig({ adapters: { embeddings: { enabled: false } } }).adapters.embeddings;
  assert.equal(embeddings.enabled, false);
});

test('offline with nothing installed: no AI reviewer, local embeddings, and no errors', async () => {
  const dir = await tempDir('offline');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const resolved = await resolveAiReviewer(autoAi(), { context });
  assert.equal(resolved.provider, 'none');
  const reviewer = await createAiReviewer(autoAi(), { context, env: context.env });
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'no AI reviewer configured');
  const embeddings = await resolveAutoProvider({ env: context.env, fetchImpl: context.fetchImpl, context });
  assert.equal(embeddings.provider, 'local');
});

test('a signed-out CLI and a crashing agy fall back without throwing', async () => {
  const dir = await tempDir('fallback');
  await fakeLoginCli(dir, 'claude', { loggedIn: false });
  const agy = await fakeAgy(dir, 'fail');
  const context = machine({ home: dir, path: join(dir, 'bin') });
  const reviewer = await createAiReviewer(autoAi(), { context, env: context.env });
  assert.equal(reviewer.provider, 'agy-cli', 'the signed-out claude is skipped');
  const answer = await reviewer.review(REQUEST);
  assert.equal(answer.ok, false);
  assert.equal((await agy.calls()).length, 1);
});

// ---------------------------------------------------------------------------
// updateUserConfig

test('updateUserConfig sets values and keeps every other key', async () => {
  const home = await tempDir('config');
  const original = {
    version: 1,
    ai: { provider: 'auto', endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'qwen3-8b' }, codex_model: 'gpt-5-codex' },
    embeddings: { endpoint: { base_url: 'http://127.0.0.1:1234/v1', model: 'text-embedding-qwen3' } },
  };
  await writeUserConfig(home, original);
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  const result = await updateUserConfig({ ai: { provider: 'agy-cli', agy_model: 'gemini-3-pro' }, embeddings: { provider: 'lmstudio' } }, context);
  assert.equal(result.changed, true);
  assert.equal(result.path, join(home, '.mnema', 'config.json'));
  const saved = JSON.parse(await readFile(result.path, 'utf8'));
  assert.deepEqual(saved, {
    version: 1,
    ai: { ...original.ai, provider: 'agy-cli', agy_model: 'gemini-3-pro' },
    embeddings: { ...original.embeddings, provider: 'lmstudio' },
  });
  assert.deepEqual(result.config, saved);
  // The first change to an existing file keeps a copy of the original.
  assert.deepEqual(JSON.parse(await readFile(`${result.path}.mnema-backup`, 'utf8')), original);

  // Same patch again changes nothing.
  assert.equal((await updateUserConfig({ ai: { provider: 'agy-cli' } }, context)).changed, false);
});

test('updateUserConfig creates the file when missing and refuses bad input', async () => {
  const home = await tempDir('config-new');
  const context = machine({ home, env: { MNEMA_DISCOVERY: 'on' } });
  const created = await updateUserConfig({ ai: { provider: 'ollama' } }, context);
  assert.equal(created.changed, true);
  assert.deepEqual(JSON.parse(await readFile(created.path, 'utf8')), { version: 1, ai: { provider: 'ollama' } });

  await assert.rejects(updateUserConfig({ ai: { provider: 'bogus' } }, context), /provider/);
  await assert.rejects(updateUserConfig({ ai: { agy_model: 'bad model!' } }, context), /agy_model/);
  assert.equal(JSON.parse(await readFile(created.path, 'utf8')).ai.provider, 'ollama', 'a refused patch changes nothing');

  await writeFile(created.path, '{ not json', 'utf8');
  await assert.rejects(updateUserConfig({ ai: { provider: 'auto' } }, context), /not valid JSON/);
  assert.equal(await readFile(created.path, 'utf8'), '{ not json', 'invalid JSON is reported, never overwritten');
});
