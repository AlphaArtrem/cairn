// Coding-agent CLIs as AI reviewers: Claude Code (`claude -p`), Codex
// (`codex exec`), and Antigravity (`agy -p`), run headless with the owner's existing login, so no API key
// is needed.
//
// Discovery, per tool (cached for a minute per environment):
// 1. MNEMA_CLAUDE_BIN / MNEMA_CODEX_BIN: an absolute path to use, or
//    `none` to disable that CLI. An unusable path is reported, not searched
//    past, so a typo is visible in `mnema ai status`.
// 2. With discovery on (MNEMA_DISCOVERY is not off): PATH, then a few
//    install locations a launchd job cannot see on its minimal PATH
//    (~/.local/bin, ~/.claude/local, /opt/homebrew/bin, /usr/local/bin).
// 3. macOS, Claude only: the newest Claude Code build bundled with the
//    desktop app, ~/Library/Application Support/Claude/claude-code/<version>/
//    <build-hash>/claude.app/Contents/MacOS/claude (highest semver; within a
//    version, a hash directory holding a `.verified` file first, then the
//    newest binary; the older <version>/claude.app/... layout is a fallback;
//    `claude-code-vm` and anything that is not a version directory are ignored).
//
// Every headless call:
// - runs in a fresh temporary directory (removed afterwards), so the reviewer
//   cannot read or change the project;
// - gets no tools: Claude with `--tools ""`, a deny list, `--permission-mode
//   dontAsk`, no MCP servers, no slash commands, user settings only with all
//   hooks disabled, and no session persistence; Codex with `--sandbox read-only`;
// - gets a minimal environment (no API keys; MNEMA_HOOKS_DISABLED=1 so a
//   project hook can never fire recursively inside the reviewer);
// - sends the prompt on stdin (never argv), capped in size, with the project
//   data inside the <review_data> block built by ai-reviewer.mjs;
// - has a hard timeout and an output cap; stderr is read (up to 8 KiB) only so
//   ai-health.mjs can tell a usage limit from a crash, and is never logged or
//   returned verbatim;
// - is parsed strictly: anything but the verdict JSON is an error, which
//   auto-review turns into an escalation.
import { spawn } from 'node:child_process';
import { access, constants, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { discoveryEnabled } from './ai-config.mjs';
import { HEADLESS_REVIEWER_ENV } from './headless-guard.mjs';

export const CLI_TOOLS = Object.freeze({
  claude: { env: 'MNEMA_CLAUDE_BIN', binary: 'claude', provider: 'claude-cli', label: 'Claude Code CLI' },
  codex: { env: 'MNEMA_CODEX_BIN', binary: 'codex', provider: 'codex-cli', label: 'Codex CLI' },
  agy: { env: 'MNEMA_AGY_BIN', binary: 'agy', provider: 'agy-cli', label: 'Antigravity CLI' },
});

export const HOOKS_DISABLED_ENV = 'MNEMA_HOOKS_DISABLED';
export const CLI_LIMITS = Object.freeze({
  maxPromptChars: 200000,
  maxOutputBytes: 1024 * 1024,
  discoveryCacheMs: 60000,
  // How much of a CLI's stderr is kept for classifying a failure.
  maxStderrBytes: 8 * 1024,
});

// Built-in Claude Code tools denied on top of `--tools ""`, in case a version
// ignores the empty tool list.
const CLAUDE_DENIED_TOOLS = Object.freeze([
  'Bash', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'LS',
  'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'KillShell', 'BashOutput', 'SlashCommand', 'Skill',
]);

// Environment variables passed to a headless CLI. Everything else, including
// every API key, is left out.
const CHILD_ENV_ALLOWLIST = Object.freeze([
  'HOME', 'USER', 'LOGNAME', 'PATH', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
]);

// ---------------------------------------------------------------------------
// Discovery

let discoveryCache = new Map();

export function clearCliDiscoveryCache() {
  discoveryCache = new Map();
}

async function isExecutableFile(path) {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Parses `2.1.271` (optionally with a pre-release tail). Returns null for
// anything else.
export function parseVersion(name) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(name);
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function desktopClaudeRoot(home) {
  return join(home, 'Library', 'Application Support', 'Claude', 'claude-code');
}

const DESKTOP_BINARY = ['claude.app', 'Contents', 'MacOS', 'claude'];

// The executable binaries of one version directory, best first: each build-hash
// directory (verified before unverified, then newest binary), then the older
// one-level <version>/claude.app layout as a fallback.
async function desktopVersionCandidates(versionDir) {
  let entries;
  try {
    entries = await readdir(versionDir, { withFileTypes: true });
  } catch {
    return []; // unreadable or vanished: this version has no candidates
  }
  const hashed = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'claude.app') continue;
    const path = join(versionDir, entry.name, ...DESKTOP_BINARY);
    if (!(await isExecutableFile(path))) continue;
    const verified = await pathExists(join(versionDir, entry.name, '.verified'));
    hashed.push({ path, verified, mtimeMs: (await stat(path)).mtimeMs });
  }
  hashed.sort((left, right) => Number(right.verified) - Number(left.verified) || right.mtimeMs - left.mtimeMs);
  const legacy = join(versionDir, ...DESKTOP_BINARY);
  return [...hashed.map((item) => item.path), ...(await isExecutableFile(legacy) ? [legacy] : [])];
}

async function pathExists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false; // missing or unreadable: not there as far as discovery goes
  }
}

// The desktop app's bundled Claude Code builds, newest version first:
// [{ version, path }], one per version directory, with the best executable
// binary of that version (see desktopVersionCandidates).
export async function desktopClaudeBuilds(home) {
  let entries;
  try {
    entries = await readdir(desktopClaudeRoot(home), { withFileTypes: true });
  } catch {
    return [];
  }
  const builds = [];
  for (const entry of entries) {
    const version = entry.isDirectory() ? parseVersion(entry.name) : null;
    if (!version) continue;
    const [path] = await desktopVersionCandidates(join(desktopClaudeRoot(home), entry.name));
    if (path) builds.push({ version: entry.name, parsed: version, path });
  }
  return builds.sort((left, right) => compareVersions(right.parsed, left.parsed)).map(({ version, path }) => ({ version, path }));
}

function searchDirs(context) {
  const pathDirs = String(context.env.PATH ?? '').split(delimiter).filter((dir) => dir !== '' && isAbsolute(dir));
  const extra = [join(context.home, '.local', 'bin'), join(context.home, '.claude', 'local'), ...context.systemDirs];
  return [...new Set([...pathDirs, ...extra])];
}

// Finds one CLI. Returns { found, path, source, reason }: `source` is `env`,
// `path`, `desktop`, or null.
export async function discoverCli(tool, context) {
  const spec = CLI_TOOLS[tool];
  const explicit = typeof context.env[spec.env] === 'string' ? context.env[spec.env].trim() : '';
  const cacheKey = JSON.stringify([tool, explicit, context.env.PATH ?? '', context.home, context.platform, discoveryEnabled(context.env), context.systemDirs]);
  const cached = discoveryCache.get(cacheKey);
  if (cached && context.now() - cached.at < CLI_LIMITS.discoveryCacheMs) return cached.result;

  const result = await findCli(tool, spec, explicit, context);
  discoveryCache.set(cacheKey, { at: context.now(), result });
  return result;
}

async function findCli(tool, spec, explicit, context) {
  if (explicit.toLowerCase() === 'none') return { found: false, path: null, source: null, reason: `disabled by ${spec.env}=none` };
  if (explicit !== '') {
    if (!isAbsolute(explicit)) return { found: false, path: null, source: null, reason: `${spec.env} must be an absolute path or none` };
    return await isExecutableFile(explicit)
      ? { found: true, path: explicit, source: 'env', reason: `${spec.env}` }
      : { found: false, path: null, source: null, reason: `${spec.env} is not an executable file` };
  }
  if (!discoveryEnabled(context.env)) return { found: false, path: null, source: null, reason: 'discovery is off (MNEMA_DISCOVERY=off)' };
  for (const dir of searchDirs(context)) {
    const candidate = join(dir, spec.binary);
    if (await isExecutableFile(candidate)) return { found: true, path: candidate, source: 'path', reason: `found at ${candidate}` };
  }
  if (tool === 'claude' && context.platform === 'darwin') {
    const [newest] = await desktopClaudeBuilds(context.home);
    if (newest) return { found: true, path: newest.path, source: 'desktop', reason: `bundled with the Claude desktop app (${newest.version})` };
  }
  return { found: false, path: null, source: null, reason: `${spec.binary} not found on PATH${tool === 'claude' ? ', in the usual install locations, or in the Claude desktop app' : ' or in the usual install locations'}` };
}

// ---------------------------------------------------------------------------
// Headless runs

// The environment a headless CLI runs with: allowlisted variables only, no
// API keys, the recursion guard for mnema hooks, and the marker that makes
// mnema refuse writes from this process (headless-guard.mjs).
export function headlessEnv(env) {
  const child = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    if (typeof env[name] === 'string') child[name] = env[name];
  }
  child[HOOKS_DISABLED_ENV] = '1';
  child[HEADLESS_REVIEWER_ENV] = '1';
  return child;
}

// Arguments for one Claude Code review. The prompt goes on stdin.
export function claudeReviewArgs({ model, instructions, schema }) {
  return [
    '-p',
    '--output-format', 'json',
    '--model', model,
    '--system-prompt', instructions,
    '--json-schema', JSON.stringify(schema),
    '--tools', '',
    '--disallowedTools', CLAUDE_DENIED_TOOLS.join(','),
    '--permission-mode', 'dontAsk',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources', 'user',
    '--settings', JSON.stringify({ disableAllHooks: true }),
    '--no-session-persistence',
  ];
}

// Arguments for one Codex review in `cwd`; the last message is written to
// `outputFile` and the prompt is read from stdin (`-`).
//
// Unlike Claude's `--strict-mcp-config`, Codex has no flag that turns off the
// MCP servers in the user's config: `-c mcp_servers={}` is merged into the
// config rather than replacing it (checked with `codex mcp list`), and a
// per-server `-c mcp_servers.<name>.enabled=false` needs the server's name.
// So a user-configured mnema MCP server stays reachable here; the
// MNEMA_HEADLESS_REVIEWER marker in headlessEnv makes mnema refuse its
// writes (headless-guard.mjs), provided Codex passes its environment on.
export function codexReviewArgs({ model, cwd, outputFile }) {
  return [
    'exec',
    '--sandbox', 'read-only',
    '--skip-git-repo-check',
    '--cd', cwd,
    '--color', 'never',
    '--output-last-message', outputFile,
    ...(model ? ['--model', model] : []),
    '-',
  ];
}

// The fixed instruction `agy -p` gets. Antigravity documents no plain-text
// stdin, so the full review request is written to ./review-request.md in the
// temporary working folder and this short line points at it.
export const AGY_REVIEW_PROMPT = 'Read ./review-request.md in the current folder and answer exactly as it asks. Output only the requested JSON.';

// Arguments for one Antigravity review: headless print mode, JSON output, plan
// mode (no edits), and a timeout in whole seconds (rounded up).
export function agyReviewArgs({ model, timeoutMs }) {
  return [
    '-p', AGY_REVIEW_PROMPT,
    '--output-format', 'json',
    '--mode', 'plan',
    '--print-timeout', `${Math.max(1, Math.ceil(timeoutMs / 1000))}s`,
    ...(model ? ['--model', model] : []),
  ];
}

// Reads `agy --output-format json` output: { conversation_id, status,
// response, error? }. Returns { ok, text } or { ok: false, error, failureText? }.
export function parseAgyOutput(stdout) {
  let message;
  try {
    message = JSON.parse(String(stdout).trim());
  } catch {
    return { ok: false, error: 'Antigravity CLI output is not valid JSON' };
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return { ok: false, error: 'Antigravity CLI output is not a JSON object' };
  if (message.status !== 'SUCCESS') {
    const detail = typeof message.error === 'string' ? message.error.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    return {
      ok: false,
      error: `Antigravity CLI returned an error${detail ? `: ${detail}` : ''}`,
      ...(detail ? { failureText: detail } : {}),
    };
  }
  if (typeof message.response === 'string' && message.response.trim() !== '') return { ok: true, text: message.response };
  return { ok: false, error: 'Antigravity CLI returned no answer' };
}

// Spawns `bin` without a shell in `cwd`, writes `input` to stdin, and
// collects stdout up to `maxBytes`. Resolves { code, signal, stdout, stderr } or
// rejects with a fixed-text error (never the input). `stderr` (the first
// CLI_LIMITS.maxStderrBytes) is on the result, and on a rejection as
// `error.stderr`, for failure classification only (ai-health.mjs): callers
// never log it or return it verbatim.
export function runHeadless(bin, args, { input, cwd, env, timeoutMs, maxBytes = CLI_LIMITS.maxOutputBytes, label }) {
  return new Promise((resolvePromise, reject) => {
    let settled = false;
    let timer = null;
    const errorChunks = [];
    let errorBytes = 0;
    const stderrText = () => Buffer.concat(errorChunks).toString('utf8');
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(Object.assign(error, { stderr: stderrText() }));
      else resolvePromise({ ...value, stderr: stderrText() });
    };
    let child;
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    } catch (error) {
      finish(new Error(`${label} could not start (${error.code ?? 'error'})`));
      return;
    }
    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill('SIGKILL');
        finish(new Error(`${label} wrote more than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    // Always drained, so a chatty CLI can never block on a full pipe; only the
    // first maxStderrBytes are kept.
    child.stderr.on('data', (chunk) => {
      if (errorBytes >= CLI_LIMITS.maxStderrBytes) return;
      const kept = chunk.subarray(0, CLI_LIMITS.maxStderrBytes - errorBytes);
      errorBytes += kept.length;
      errorChunks.push(kept);
    });
    child.on('error', (error) => finish(new Error(`${label} could not run (${error.code ?? 'error'})`)));
    child.on('close', (code, signal) => finish(null, { code, signal, stdout: Buffer.concat(chunks).toString('utf8') }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

// ---------------------------------------------------------------------------
// Login status: a CLI that is installed but not signed in cannot review, so
// `auto` skips it instead of escalating every candidate. Checked with
// `claude auth status --json` and `codex login status` (no model call, a few
// hundred milliseconds), cached for a minute per binary. Anything that cannot
// be read as a clear answer is `unknown` and the CLI is still used.

export const LOGIN_HINT = Object.freeze({
  claude: 'run `claude auth login`, or `claude setup-token` for a long-lived token',
  codex: 'run `codex login`',
  agy: 'sign in by running `agy` once interactively',
});
const LOGIN_TIMEOUT_MS = 10000;
let loginCache = new Map();

export function clearCliLoginCache() {
  loginCache = new Map();
}

function loginArgs(tool) {
  return tool === 'claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
}

// Reads one login answer. Returns { state: 'logged-in' | 'logged-out' |
// 'unknown', detail }.
export function parseLoginStatus(tool, { code, stdout }) {
  if (tool === 'claude') {
    try {
      const status = JSON.parse(String(stdout).trim());
      if (status?.loggedIn === true) return { state: 'logged-in', detail: `signed in (${typeof status.authMethod === 'string' && /^[A-Za-z_.-]{1,40}$/.test(status.authMethod) ? status.authMethod : 'unknown method'})` };
      if (status?.loggedIn === false) return { state: 'logged-out', detail: `not logged in; ${LOGIN_HINT.claude}` };
    } catch {
      // Older versions without `auth status`: unknown.
    }
    return { state: 'unknown', detail: 'login status unknown' };
  }
  if (/not logged in/i.test(stdout)) return { state: 'logged-out', detail: `not logged in; ${LOGIN_HINT.codex}` };
  if (code === 0 && /logged in/i.test(stdout)) return { state: 'logged-in', detail: 'signed in' };
  return { state: 'unknown', detail: 'login status unknown' };
}

export async function cliLoginStatus(tool, bin, { env, now = () => Date.now() }) {
  // Antigravity documents no login-status command: always unknown, never skipped.
  if (tool === 'agy') return { state: 'unknown', detail: 'login status unknown' };
  const cached = loginCache.get(bin);
  if (cached && now() - cached.at < CLI_LIMITS.discoveryCacheMs) return cached.result;
  let result;
  try {
    result = await withTempDir(async (dir) => {
      const run = await runHeadless(bin, loginArgs(tool), { input: '', cwd: dir, env: headlessEnv(env), timeoutMs: LOGIN_TIMEOUT_MS, maxBytes: 64 * 1024, label: CLI_TOOLS[tool].label });
      return parseLoginStatus(tool, run);
    });
  } catch {
    result = { state: 'unknown', detail: 'login status unknown' };
  }
  loginCache.set(bin, { at: now(), result });
  return result;
}

// Runs `task(dir)` in a fresh temporary directory that is always removed.
// mkdtemp makes the name unique, so reviews running at once (Phase 36.8) never
// share a directory, and each removes only its own. The discovery and login
// caches above are read when a provider is resolved, not per review, and a
// concurrent writer stores the same answer, so they need no lock.
export async function withTempDir(task) {
  // realpath: on macOS the temp directory is behind the /var symlink.
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'mnema-review-')));
  try {
    return await task(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Extracts the model's answer from `claude -p --output-format json` output:
// the `structured_output` object when `--json-schema` produced one, else the
// `result` text. Returns { ok, value } (an object) or { ok, text } or
// { ok: false, error }. An error result also carries `failureText` (the
// result message, capped), read only to classify the failure (ai-health.mjs).
export function parseClaudeOutput(stdout) {
  let message;
  try {
    message = JSON.parse(String(stdout).trim());
  } catch {
    return { ok: false, error: 'Claude Code output is not valid JSON' };
  }
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return { ok: false, error: 'Claude Code output is not a JSON object' };
  if (message.type !== 'result') return { ok: false, error: 'Claude Code output is not a result message' };
  if (message.is_error === true || message.subtype !== 'success') {
    // The result text is untrusted; only a recognised login failure is named.
    if (typeof message.result === 'string' && /not logged in|\/login/i.test(message.result)) {
      return { ok: false, error: `AI reviewer unavailable: Claude Code is not logged in (${LOGIN_HINT.claude})` };
    }
    const subtype = typeof message.subtype === 'string' && /^[a-z_]{1,64}$/.test(message.subtype) ? message.subtype : 'unknown';
    return {
      ok: false,
      error: `Claude Code returned an error (${subtype})`,
      ...(message.is_error === true && typeof message.result === 'string' ? { failureText: message.result.slice(0, CLI_LIMITS.maxStderrBytes) } : {}),
    };
  }
  if (message.structured_output !== undefined && message.structured_output !== null) {
    return { ok: true, value: message.structured_output };
  }
  if (typeof message.result === 'string' && message.result.trim() !== '') return { ok: true, text: message.result };
  return { ok: false, error: 'Claude Code returned no answer' };
}

// One review through a CLI. `tool` is claude, codex, or agy. Returns
// { ok: true, text | value } or { ok: false, error, failure? }; never throws.
// `failure` ({ exitCode, stderr }) is what ai-health.mjs classifies a failed
// call from: the CLI's stderr and, for Claude, an error result's message. It
// is for classification only and never reaches a log or a report.
export async function runCliReview(tool, { bin, model, instructions, userText, schema, timeoutMs, env }) {
  const label = CLI_TOOLS[tool].label;
  const prompt = tool === 'claude' ? userText : `${instructions}\n\n${userText}`;
  if (prompt.length > CLI_LIMITS.maxPromptChars) return { ok: false, error: `review prompt is longer than ${CLI_LIMITS.maxPromptChars} characters` };
  try {
    return await withTempDir(async (dir) => {
      const childEnv = headlessEnv(env);
      if (tool === 'claude') {
        const run = await runHeadless(bin, claudeReviewArgs({ model, instructions, schema }), { input: prompt, cwd: dir, env: childEnv, timeoutMs, label });
        const parsed = parseClaudeOutput(run.stdout);
        // A failed run still prints a result message that says why.
        if (run.code !== 0) {
          const error = parsed.ok || parsed.error.startsWith('Claude Code output') ? `${label} exited with status ${run.code ?? run.signal}` : parsed.error;
          return { ok: false, error, failure: { exitCode: run.code ?? -1, stderr: [parsed.failureText, run.stderr].filter(Boolean).join('\n') } };
        }
        if (!parsed.ok && parsed.failureText) return { ...parsed, failure: { exitCode: 0, stderr: parsed.failureText } };
        return parsed;
      }
      if (tool === 'agy') {
        await writeFile(join(dir, 'review-request.md'), prompt, 'utf8');
        const run = await runHeadless(bin, agyReviewArgs({ model, timeoutMs }), { input: '', cwd: dir, env: childEnv, timeoutMs, label });
        const parsed = parseAgyOutput(run.stdout);
        if (run.code !== 0) {
          const error = parsed.ok || parsed.error.startsWith('Antigravity CLI output') ? `${label} exited with status ${run.code ?? run.signal}` : parsed.error;
          return { ok: false, error, failure: { exitCode: run.code ?? -1, stderr: [parsed.failureText, run.stderr].filter(Boolean).join('\n') } };
        }
        // Soft-denied tool notices on stderr are not failures.
        return parsed.ok ? parsed : { ...parsed, failure: { exitCode: 0, stderr: parsed.failureText ?? '' } };
      }
      const outputFile = join(dir, 'last-message.txt');
      const run = await runHeadless(bin, codexReviewArgs({ model, cwd: dir, outputFile }), { input: prompt, cwd: dir, env: childEnv, timeoutMs, label });
      if (run.code !== 0) return { ok: false, error: `${label} exited with status ${run.code ?? run.signal}`, failure: { exitCode: run.code ?? -1, stderr: run.stderr } };
      let text;
      try {
        text = await readFile(outputFile, 'utf8');
      } catch {
        return { ok: false, error: `${label} wrote no final message` };
      }
      if (Buffer.byteLength(text) > CLI_LIMITS.maxOutputBytes) return { ok: false, error: `${label} final message is too large` };
      return { ok: true, text };
    });
  } catch (error) {
    return { ok: false, error: String(error.message).slice(0, 200), failure: { exitCode: null, stderr: error.stderr ?? '' } };
  }
}
