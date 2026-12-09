// Local scheduling for `mnema upkeep`: `mnema schedule
// install|uninstall|status [--ci github]`, also called by the scaffold.
//
// No external service is involved. The job is a small shell script,
// `<home>/.mnema/schedule/<id>.sh`, run nightly by the user's own
// scheduler:
//
// - macOS: a per-user launchd agent,
//   `<home>/Library/LaunchAgents/com.mnema.upkeep.<id>.plist`, loaded with
//   `launchctl bootstrap gui/<uid>`. launchd runs a calendar job missed during
//   sleep when the machine wakes.
// - Linux: a systemd user timer (`<config>/systemd/user/mnema-upkeep-<id>.
//   {service,timer}`, `Persistent=true`) when `systemctl --user` works, else
//   one line in the user crontab ending with the marker `# mnema-upkeep:<id>`.
//
// `<id>` is the first 12 hex characters of sha256 of the absolute project
// path, so every project gets its own entry and a re-install finds its own.
// Ownership is by that id: install replaces only our files or our crontab
// line, uninstall removes only them, and every other entry is left untouched.
// Files are rewritten only when their content changes, so a re-run is
// idempotent.
//
// The script calls node on `${MNEMA_BIN:-<absolute path of this
// workspace's scripts/mnema.mjs>}`, the same resolution the Phase 12 hooks
// use, and exits 0 when that file or the project's `.mnema/` is gone, so a
// moved workspace or a deleted project never produces scheduler errors.
//
// node (pilot bug B8): a versioned Homebrew Cellar path such as
// /opt/homebrew/Cellar/node/23.7.0/bin/node disappears on `brew upgrade`, so
// the script uses the stable symlink instead (<prefix>/bin/node, or
// <prefix>/opt/node@N/bin/node), and otherwise the installing node's path.
// When that path is gone at run time it falls back to `command -v node` on a
// PATH the script sets itself (launchd and cron start jobs with only
// /usr/bin:/bin:/usr/sbin:/sbin), and the launchd agent sets the same PATH.
// Each run appends a start line, its output, and its exit status to
// `<project>/.mnema/cache/schedule.log` (rotated past 256 KB), so a
// broken job is visible instead of going to /dev/null.
//
// Everything that touches the user's environment goes through the `context`
// argument (home, env, uid, platform, and the launchctl, crontab, and
// systemctl binaries), so tests point it at a temporary HOME and fake
// binaries and never reach the real user crontab or LaunchAgents.
//
// `--ci github` instead writes `.github/workflows/mnema-upkeep.yml` into
// the project, only when that file is absent (see renderGithubWorkflow).
import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { binShellWord, DEFAULT_MEMORY_BIN } from './hook-install.mjs';
import { resolveStoreLayout } from './layout.mjs';
import { loadPolicy } from './policy.mjs';
import { normalizeUpkeepConfig, parseUpkeepTime } from './upkeep-config.mjs';

export const SCHEDULERS = Object.freeze(['launchd', 'systemd', 'cron']);
export const SCHEDULE_MODES = Object.freeze(['local', 'none']);
export const CI_PROVIDERS = Object.freeze(['github']);
export const GITHUB_WORKFLOW_PATH = '.github/workflows/mnema-upkeep.yml';
export const CRON_MARKER_PREFIX = '# mnema-upkeep:';
export const LABEL_PREFIX = 'com.mnema.upkeep.';
export const UNIT_PREFIX = 'mnema-upkeep-';

const COMMAND_TIMEOUT_MS = 10000;
export const SCHEDULE_LOG_FILENAME = 'schedule.log';
// Directories where node usually lives, ahead of the scheduler's own PATH.
const NODE_DIRS = Object.freeze(['/opt/homebrew/bin', '/usr/local/bin']);
const BASE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

function diagnostic(code, path, message) {
  return { code, path, message };
}

// ---------------------------------------------------------------------------
// Context and identity

// The user environment the schedule is installed into. Every field can be
// replaced (tests); defaults are this process's user.
export function scheduleContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  return {
    env,
    home: overrides.home ?? env.HOME ?? homedir(),
    uid: overrides.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0),
    platform: overrides.platform ?? process.platform,
    node: overrides.node ?? process.execPath,
    bin: overrides.bin ?? DEFAULT_MEMORY_BIN,
    bins: { launchctl: 'launchctl', crontab: 'crontab', systemctl: 'systemctl', ...overrides.bins },
  };
}

export function scheduleId(root) {
  return createHash('sha256').update(resolve(root)).digest('hex').slice(0, 12);
}

// The nightly time: upkeep.time, else a fixed time between 02:00 and 04:59
// derived from the project id, so projects on one machine do not all start
// together.
export function scheduleTime(root, config) {
  const parsed = config.time ? parseUpkeepTime(config.time) : null;
  if (parsed) return { ...parsed, source: 'upkeep.time' };
  const id = scheduleId(root);
  return { hour: 2 + (Number.parseInt(id.slice(0, 4), 16) % 3), minute: Number.parseInt(id.slice(4, 8), 16) % 60, source: 'derived from the project path' };
}

function clock({ hour, minute }) {
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function paths(root, context) {
  const id = scheduleId(root);
  const config = context.env.XDG_CONFIG_HOME && context.env.XDG_CONFIG_HOME.startsWith('/') ? context.env.XDG_CONFIG_HOME : join(context.home, '.config');
  return {
    id,
    label: `${LABEL_PREFIX}${id}`,
    script: join(context.home, '.mnema', 'schedule', `${id}.sh`),
    launchdLog: join(context.home, '.mnema', 'schedule', `${id}.log`),
    plist: join(context.home, 'Library', 'LaunchAgents', `${LABEL_PREFIX}${id}.plist`),
    service: join(config, 'systemd', 'user', `${UNIT_PREFIX}${id}.service`),
    timer: join(config, 'systemd', 'user', `${UNIT_PREFIX}${id}.timer`),
    unit: `${UNIT_PREFIX}${id}.timer`,
    marker: `${CRON_MARKER_PREFIX}${id}`,
  };
}

// ---------------------------------------------------------------------------
// node for the job

// A stable path for `execPath`: a versioned Homebrew Cellar node maps to the
// Homebrew symlink that survives upgrades, when it exists. Anything else is
// returned as is. `exists` is injectable for tests.
export function stableNodePath(execPath, { exists = existsSync } = {}) {
  const cellar = String(execPath).match(/^(.*)\/Cellar\/(node(?:@[\w.]+)?)\/[^/]+\/bin\/node$/);
  if (!cellar) return execPath;
  const [, prefix, formula] = cellar;
  const candidates = formula === 'node'
    ? [`${prefix}/bin/node`, `${prefix}/opt/node/bin/node`]
    : [`${prefix}/opt/${formula}/bin/node`];
  return candidates.find((candidate) => exists(candidate)) ?? execPath;
}

// PATH for the job: the usual node locations, the directory of the node that
// installed the job, then the scheduler's minimal PATH.
export function jobPath(context) {
  const dirs = [...NODE_DIRS, dirname(stableNodePath(context.node)), dirname(context.node)];
  return [...new Set([...dirs, ...BASE_PATH.split(':')])].filter((dir) => dir.startsWith('/') && !/[:\s'"$`\\]/.test(dir)).join(':');
}

// ---------------------------------------------------------------------------
// Rendering (pure)

function singleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function xmlEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Project paths go into shell comments and scheduler files, so control
// characters are refused.
function checkRoot(root) {
  return /[\u0000-\u001f\u007f]/.test(root)
    ? [diagnostic('schedule.root', 'root', 'the project path contains a control character; install the schedule by hand')]
    : [];
}

export function renderUpkeepScript(root, context) {
  const storeDir = resolveStoreLayout(root).dirPosix;
  return [
    '#!/bin/sh',
    `# mnema / mnema nightly upkeep for ${root}`,
    '# Installed by `mnema schedule install`; remove with `mnema schedule uninstall --root <project>`.',
    '# Exits quietly when the project memory or the CLI is gone. Each run is logged to',
    `# ${storeDir}/cache/${SCHEDULE_LOG_FILENAME} in the project.`,
    `root=${singleQuote(root)}`,
    '[ -d "$root/.mnema" ] || [ -d "$root/.mnema" ] || exit 0',
    `f=${binShellWord(context.bin)}`,
    '[ -f "$f" ] || exit 0',
    '# Schedulers start jobs with a minimal PATH; add the usual node locations.',
    `PATH=${singleQuote(jobPath(context))}:"$PATH"`,
    'export PATH',
    `d="$root/${storeDir}"`,
    '[ -d "$d" ] || { [ -d "$root/.mnema" ] && d="$root/.mnema" || d="$root/.mnema"; }',
    `log="$d/cache/${SCHEDULE_LOG_FILENAME}"`,
    'mkdir -p "$d/cache"',
    'if [ -f "$log" ] && [ "$(wc -c < "$log")" -gt 262144 ]; then mv -f "$log" "$log.1"; fi',
    `n=${singleQuote(stableNodePath(context.node))}`,
    '[ -x "$n" ] || n=$(command -v node 2>/dev/null)',
    'if [ -z "$n" ]; then',
    '  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep skipped: node not found on PATH $PATH" >> "$log"',
    '  exit 0',
    'fi',
    'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep start ($n)" >> "$log"',
    '"$n" "$f" upkeep --root "$root" --background >> "$log" 2>&1',
    'status=$?',
    'echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) upkeep exit $status" >> "$log"',
    'exit 0',
    '',
  ].join('\n');
}

// `path` sets the agent's PATH; `log` receives launchd-level output (the
// script logs its own runs in the project cache).
export function renderLaunchdPlist(label, script, time, { path = BASE_PATH, log = '/dev/null' } = {}) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    '    <string>/bin/sh</string>',
    `    <string>${xmlEscape(script)}</string>`,
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    '  <dict>',
    '    <key>Hour</key>',
    `    <integer>${time.hour}</integer>`,
    '    <key>Minute</key>',
    `    <integer>${time.minute}</integer>`,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <false/>',
    '  <key>ProcessType</key>',
    '  <string>Background</string>',
    '  <key>LowPriorityIO</key>',
    '  <true/>',
    '  <key>Nice</key>',
    '  <integer>10</integer>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    '    <key>PATH</key>',
    `    <string>${xmlEscape(path)}</string>`,
    '  </dict>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// systemd quoting: `%` and `$` are specifiers and variables, so they double;
// inside double quotes `\` and `"` are escaped.
function systemdQuote(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
}

export function renderSystemdUnits(root, script, time) {
  const description = `mnema nightly upkeep for ${root.replace(/%/g, '%%')}`;
  return {
    service: [
      '[Unit]',
      `Description=${description}`,
      '',
      '[Service]',
      'Type=oneshot',
      'Nice=10',
      `ExecStart=/bin/sh ${systemdQuote(script)}`,
      '',
    ].join('\n'),
    timer: [
      '[Unit]',
      `Description=${description} (timer)`,
      '',
      '[Timer]',
      `OnCalendar=*-*-* ${clock(time)}:00`,
      'Persistent=true',
      '',
      '[Install]',
      'WantedBy=timers.target',
      '',
    ].join('\n'),
  };
}

export function renderCronLine(script, time, marker) {
  // `%` ends a crontab command, so it is escaped.
  return `${time.minute} ${time.hour} * * * /bin/sh ${singleQuote(script).replace(/%/g, '\\%')} ${marker}`;
}

// ---------------------------------------------------------------------------
// Commands

async function run(context, name, args, { input } = {}) {
  const file = context.bins[name];
  return new Promise((resolvePromise) => {
    const child = execFileCallback(file, args, { env: context.env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolvePromise({ ok: true, code: 0, stdout, stderr });
      const code = typeof error.code === 'number' ? error.code : null;
      resolvePromise({ ok: false, code, missing: error.code === 'ENOENT', stdout: stdout ?? '', stderr: stderr ?? '', message: error.message });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

function commandError(name, result) {
  if (result.missing) return `${name} was not found`;
  const detail = String(result.stderr || result.message || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${name} failed (exit ${result.code ?? 'unknown'}${detail ? `: ${detail}` : ''})`;
}

async function readText(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// Writes `contents` when it differs. Returns created, updated, or unchanged.
async function writeIfChanged(path, contents, { dryRun, mode } = {}) {
  const current = await readText(path);
  if (current === contents) return 'unchanged';
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents, 'utf8');
    if (mode !== undefined) await chmod(path, mode);
  }
  return current === null ? 'created' : 'updated';
}

async function removeIfPresent(path, { dryRun }) {
  if (!await exists(path)) return false;
  if (!dryRun) await rm(path, { force: true });
  return true;
}

// ---------------------------------------------------------------------------
// Scheduler selection

async function systemdAvailable(context) {
  const result = await run(context, 'systemctl', ['--user', 'show-environment']);
  return result.ok;
}

// The scheduler for this platform: launchd on macOS; on Linux a systemd user
// timer when the user manager answers, else cron. Returns { scheduler } or
// { scheduler: null, reason }.
export async function selectScheduler(context, requested = 'auto') {
  if (requested !== 'auto') {
    if (!SCHEDULERS.includes(requested)) return { scheduler: null, reason: `unknown scheduler ${requested}; use one of: ${SCHEDULERS.join(', ')}` };
    return { scheduler: requested };
  }
  if (context.platform === 'darwin') return { scheduler: 'launchd' };
  if (context.platform === 'linux') return { scheduler: await systemdAvailable(context) ? 'systemd' : 'cron' };
  return { scheduler: null, reason: `no local scheduler is supported on ${context.platform}; run mnema upkeep from your own scheduler` };
}

// ---------------------------------------------------------------------------
// launchd

function launchdPlistFor(p, time, context) {
  return renderLaunchdPlist(p.label, p.script, time, { path: jobPath(context), log: p.launchdLog });
}

async function launchdLoaded(context, label) {
  return (await run(context, 'launchctl', ['print', `gui/${context.uid}/${label}`])).ok;
}

async function installLaunchd(root, context, p, time, { dryRun }) {
  const changes = [];
  const plist = await writeIfChanged(p.plist, launchdPlistFor(p, time, context), { dryRun });
  changes.push({ path: p.plist, result: plist, reason: `launchd agent ${p.label}, nightly at ${clock(time)} local time` });
  const loaded = await launchdLoaded(context, p.label);
  if (plist === 'unchanged' && loaded) return { changes, load: 'already loaded' };
  if (dryRun) return { changes, load: loaded ? 'would be reloaded' : 'would be loaded' };
  // A changed agent is unloaded first; bootstrap refuses an already loaded one.
  if (loaded) await run(context, 'launchctl', ['bootout', `gui/${context.uid}/${p.label}`]);
  const boot = await run(context, 'launchctl', ['bootstrap', `gui/${context.uid}`, p.plist]);
  if (!boot.ok) return { changes, load: 'not loaded', error: `${commandError('launchctl bootstrap', boot)}; it loads at next login` };
  return { changes, load: loaded ? 'reloaded' : 'loaded' };
}

async function uninstallLaunchd(context, p, { dryRun }) {
  const changes = [];
  const loaded = await launchdLoaded(context, p.label);
  if (loaded && !dryRun) await run(context, 'launchctl', ['bootout', `gui/${context.uid}/${p.label}`]);
  if (await removeIfPresent(p.plist, { dryRun })) changes.push({ path: p.plist, result: 'removed', reason: `launchd agent ${p.label}${loaded ? ' unloaded' : ''}` });
  return changes;
}

// ---------------------------------------------------------------------------
// systemd

async function installSystemd(root, context, p, time, { dryRun }) {
  const units = renderSystemdUnits(root, p.script, time);
  const changes = [
    { path: p.service, result: await writeIfChanged(p.service, units.service, { dryRun }), reason: 'systemd user service (oneshot)' },
    { path: p.timer, result: await writeIfChanged(p.timer, units.timer, { dryRun }), reason: `systemd user timer, nightly at ${clock(time)} local time, catches up after downtime` },
  ];
  const enabled = (await run(context, 'systemctl', ['--user', 'is-enabled', p.unit])).ok;
  const changed = changes.some((change) => change.result !== 'unchanged');
  if (!changed && enabled) return { changes, load: 'already enabled' };
  if (dryRun) return { changes, load: 'would be enabled' };
  const reload = await run(context, 'systemctl', ['--user', 'daemon-reload']);
  if (!reload.ok) return { changes, load: 'not enabled', error: commandError('systemctl --user daemon-reload', reload) };
  const enable = await run(context, 'systemctl', ['--user', 'enable', '--now', p.unit]);
  if (!enable.ok) return { changes, load: 'not enabled', error: commandError('systemctl --user enable', enable) };
  return { changes, load: 'enabled' };
}

async function uninstallSystemd(context, p, { dryRun }) {
  const present = await exists(p.timer) || await exists(p.service);
  if (!present) return [];
  if (!dryRun) await run(context, 'systemctl', ['--user', 'disable', '--now', p.unit]);
  const changes = [];
  for (const path of [p.timer, p.service]) {
    if (await removeIfPresent(path, { dryRun })) changes.push({ path, result: 'removed', reason: 'systemd user unit' });
  }
  if (!dryRun) await run(context, 'systemctl', ['--user', 'daemon-reload']);
  return changes;
}

// ---------------------------------------------------------------------------
// cron

// The user crontab as lines, or { error }. "no crontab" is an empty table.
async function readCrontab(context) {
  const result = await run(context, 'crontab', ['-l']);
  if (result.ok) return { lines: result.stdout.split('\n').filter((line, index, all) => !(index === all.length - 1 && line === '')) };
  if (!result.missing && /no crontab/i.test(result.stderr)) return { lines: [] };
  return { error: commandError('crontab -l', result) };
}

async function writeCrontab(context, lines) {
  const result = await run(context, 'crontab', ['-'], { input: lines.length > 0 ? `${lines.join('\n')}\n` : '' });
  return result.ok ? null : commandError('crontab -', result);
}

function isOurCronLine(line, marker) {
  return line.trimEnd().endsWith(marker);
}

async function installCron(root, context, p, time, { dryRun }) {
  const table = await readCrontab(context);
  if (table.error) return { changes: [], load: 'not installed', error: table.error };
  const wanted = renderCronLine(p.script, time, p.marker);
  const ours = table.lines.filter((line) => isOurCronLine(line, p.marker));
  if (ours.length === 1 && ours[0] === wanted) return { changes: [{ path: 'crontab', result: 'unchanged', reason: `entry ${p.marker}` }], load: 'installed' };
  // Our line is replaced where it was; other lines keep their order.
  let placed = false;
  const next = [];
  for (const line of table.lines) {
    if (!isOurCronLine(line, p.marker)) next.push(line);
    else if (!placed) {
      next.push(wanted);
      placed = true;
    }
  }
  if (!placed) next.push(wanted);
  const result = ours.length === 0 ? 'created' : 'updated';
  const change = { path: 'crontab', result, reason: `entry ${p.marker}, nightly at ${clock(time)} local time; other entries kept` };
  if (dryRun) return { changes: [change], load: 'would be installed' };
  const error = await writeCrontab(context, next);
  return error ? { changes: [], load: 'not installed', error } : { changes: [change], load: 'installed' };
}

async function uninstallCron(context, p, { dryRun }) {
  const table = await readCrontab(context);
  if (table.error) return { changes: [], error: table.error };
  const next = table.lines.filter((line) => !isOurCronLine(line, p.marker));
  if (next.length === table.lines.length) return { changes: [] };
  if (!dryRun) {
    const error = await writeCrontab(context, next);
    if (error) return { changes: [], error };
  }
  return { changes: [{ path: 'crontab', result: 'removed', reason: `entry ${p.marker}; other entries kept` }] };
}

// ---------------------------------------------------------------------------
// Entry points

async function upkeepConfig(root) {
  const policy = await loadPolicy(root);
  if (!policy.ok) return policy;
  return { ok: true, config: normalizeUpkeepConfig(policy.policy.upkeep) };
}

function removalHint(root, scheduler, p, context) {
  const cli = `mnema schedule uninstall --root ${singleQuote(root)}`;
  if (scheduler === 'launchd') return `${cli}, or by hand: launchctl bootout gui/${context.uid}/${p.label}; rm ${singleQuote(p.plist)} ${singleQuote(p.script)}`;
  if (scheduler === 'systemd') return `${cli}, or by hand: systemctl --user disable --now ${p.unit}; rm ${singleQuote(p.timer)} ${singleQuote(p.service)} ${singleQuote(p.script)}`;
  return `${cli}, or by hand: crontab -e and delete the line ending in ${p.marker}; rm ${singleQuote(p.script)}`;
}

// Installs the nightly schedule for `root`. Options: dryRun, scheduler
// ('auto' or one of SCHEDULERS), and `context` (scheduleContext overrides).
// Returns { ok: true, action, scheduler, time, changes, load, error?, remove }
// or { ok: false, diagnostics } for an invalid policy or root. A scheduler
// command that fails is reported in `error` with ok still true.
export async function installSchedule(root, { dryRun = false, scheduler = 'auto', context: overrides } = {}) {
  const projectRoot = resolve(root);
  const rootIssues = checkRoot(projectRoot);
  if (rootIssues.length > 0) return { ok: false, diagnostics: rootIssues };
  const loaded = await upkeepConfig(projectRoot);
  if (!loaded.ok) return loaded;
  const context = scheduleContext(overrides);
  const selected = await selectScheduler(context, scheduler);
  const base = { ok: true, action: 'install', dry_run: dryRun, scheduler: selected.scheduler };
  if (!selected.scheduler) return { ...base, changes: [], load: 'not installed', skipped: selected.reason };
  if (!loaded.config.enabled) return { ...base, changes: [], load: 'not installed', skipped: 'upkeep.enabled is false in the policy' };

  const p = paths(projectRoot, context);
  const time = scheduleTime(projectRoot, loaded.config);
  const script = await writeIfChanged(p.script, renderUpkeepScript(projectRoot, context), { dryRun, mode: 0o755 });
  const installers = { launchd: installLaunchd, systemd: installSystemd, cron: installCron };
  const installed = await installers[selected.scheduler](projectRoot, context, p, time, { dryRun });
  return {
    ...base,
    id: p.id,
    time: { ...time, local: clock(time) },
    changes: [{ path: p.script, result: script, reason: 'upkeep job script' }, ...installed.changes],
    load: installed.load,
    ...(installed.error ? { error: installed.error } : {}),
    remove: removalHint(projectRoot, selected.scheduler, p, context),
  };
}

// Removes our schedule for `root` from every scheduler this platform could
// have used, and the job script. Other entries are never touched.
export async function uninstallSchedule(root, { dryRun = false, context: overrides } = {}) {
  const projectRoot = resolve(root);
  const context = scheduleContext(overrides);
  const p = paths(projectRoot, context);
  const changes = [];
  const errors = [];
  if (context.platform === 'darwin') changes.push(...await uninstallLaunchd(context, p, { dryRun }));
  if (context.platform === 'linux') {
    changes.push(...await uninstallSystemd(context, p, { dryRun }));
    const cron = await uninstallCron(context, p, { dryRun });
    changes.push(...cron.changes);
    if (cron.error && !/was not found/.test(cron.error)) errors.push(cron.error);
  }
  if (await removeIfPresent(p.script, { dryRun })) changes.push({ path: p.script, result: 'removed', reason: 'upkeep job script' });
  await removeIfPresent(p.launchdLog, { dryRun });
  return { ok: true, action: 'uninstall', dry_run: dryRun, id: p.id, changes, ...(errors.length > 0 ? { error: errors.join('; ') } : {}) };
}

// Reports the schedule, the CI workflow, and the last run. Read-only.
export async function scheduleStatus(root, { context: overrides, lastRun = null } = {}) {
  const projectRoot = resolve(root);
  const context = scheduleContext(overrides);
  const p = paths(projectRoot, context);
  const loaded = await upkeepConfig(projectRoot);
  const time = loaded.ok ? scheduleTime(projectRoot, loaded.config) : null;
  const script = await readText(p.script);
  const status = {
    ok: true,
    id: p.id,
    platform: context.platform,
    time: time ? { ...time, local: clock(time) } : null,
    script: { path: p.script, installed: script !== null, current: script === renderUpkeepScript(projectRoot, context) },
    bin: context.env.MNEMA_BIN || context.bin,
    bin_exists: await exists(context.env.MNEMA_BIN || context.bin),
    schedulers: [],
    ci: { path: GITHUB_WORKFLOW_PATH, installed: await exists(join(projectRoot, GITHUB_WORKFLOW_PATH)) },
    last_run: lastRun,
  };
  if (context.platform === 'darwin') {
    const plist = await readText(p.plist);
    status.schedulers.push({
      scheduler: 'launchd',
      path: p.plist,
      installed: plist !== null,
      current: time !== null && plist === launchdPlistFor(p, time, context),
      loaded: plist !== null && await launchdLoaded(context, p.label),
    });
  }
  if (context.platform === 'linux') {
    const timer = await readText(p.timer);
    status.schedulers.push({
      scheduler: 'systemd',
      path: p.timer,
      installed: timer !== null,
      current: time !== null && timer === renderSystemdUnits(projectRoot, p.script, time).timer,
      loaded: timer !== null && (await run(context, 'systemctl', ['--user', 'is-enabled', p.unit])).ok,
    });
    const table = await readCrontab(context);
    const line = table.lines?.find((entry) => isOurCronLine(entry, p.marker)) ?? null;
    status.schedulers.push({
      scheduler: 'cron',
      path: 'crontab',
      installed: line !== null,
      current: time !== null && line === renderCronLine(p.script, time, p.marker),
      loaded: line !== null,
      ...(table.error ? { detail: table.error } : {}),
    });
  }
  status.installed = status.script.installed && status.schedulers.some((entry) => entry.installed);
  return status;
}

// ---------------------------------------------------------------------------
// CI workflow

// The GitHub Actions workflow template. The project checks out its own repo
// and a clone of the Mnema CLI repository (repository variables, optional),
// runs upkeep with the offline embeddings provider, and force-pushes one
// branch and opens (or leaves open) one pull request with gh. Least
// privilege: the workflow has no permissions, the job has contents and
// pull-requests write. Cache, the time-dependent report and digest, and the
// Mnema checkout are never committed.
export function renderGithubWorkflow(time) {
  return `# mnema nightly upkeep: runs \`mnema upkeep\` and opens or updates one pull
# request with the memory, projection, and doc-block changes it made.
# Written by \`mnema schedule install --ci github\`, which never overwrites this file.
#
# Setup (repository settings):
# - Optional variable MNEMA_REPOSITORY: owner/name of the Mnema repository
#   (defaults to AlphaArtrem/mnema; optional MNEMA_REF, default main).
# - Settings > Actions > General > Workflow permissions: allow GitHub Actions to create
#   pull requests.
# Pull requests opened with the default token do not start other workflows; close and
# reopen the pull request to run checks, or use a separate token.
name: mnema upkeep

on:
  schedule:
    - cron: "${time.minute} ${time.hour} * * *"
  workflow_dispatch:

permissions: {}

concurrency:
  group: mnema-upkeep
  cancel-in-progress: false

jobs:
  upkeep:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions:
      contents: write
      pull-requests: write
    env:
      MNEMA_EMBEDDINGS_PROVIDER: local
      MNEMA_REPOSITORY: \${{ vars.MNEMA_REPOSITORY || 'AlphaArtrem/mnema' }}
      UPKEEP_BRANCH: mnema/upkeep
    steps:
      - name: Checkout project
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Checkout Mnema CLI
        uses: actions/checkout@v4
        with:
          repository: \${{ vars.MNEMA_REPOSITORY || 'AlphaArtrem/mnema' }}
          ref: \${{ vars.MNEMA_REF || 'main' }}
          path: .mnema-cli
          persist-credentials: false

      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version: "22"

      # Exit 1 only when memory is invalid; findings and escalations exit 0.
      - name: Run upkeep
        run: node .mnema-cli/bin/mnema.mjs upkeep --root . --time-budget 900

      - name: Open or update the upkeep pull request
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
          set -eu
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add -A -- . \\
            ':(exclude).mnema-cli' \\
            ':(exclude).mnema/cache' \\
            ':(exclude).mnema/projections/report.html' \\
            ':(exclude).mnema/projections/review-digest.md'
          if git diff --cached --quiet; then
            echo "Upkeep changed nothing to commit."
            exit 0
          fi
          git commit -m "chore(memory): nightly mnema upkeep"
          git push --force origin "HEAD:refs/heads/$UPKEEP_BRANCH"
          open_pr=$(gh pr list --head "$UPKEEP_BRANCH" --state open --json number --jq '.[0].number // empty')
          if [ -z "$open_pr" ]; then
            gh pr create --head "$UPKEEP_BRANCH" --base "$GITHUB_REF_NAME" \\
              --title "chore(memory): nightly mnema upkeep" \\
              --body "Automated \\\`mnema upkeep\\\`: accepted or rechecked memory, projections, and mnema doc blocks. Review the ledger changes like any other change. Items that need a human are listed by \\\`mnema review digest\\\`."
          else
            echo "Updated pull request #$open_pr."
          fi
`;
}

// Writes the CI workflow into the project only when the file is absent.
export async function installCiWorkflow(root, { provider = 'github', dryRun = false } = {}) {
  if (!CI_PROVIDERS.includes(provider)) {
    return { ok: false, diagnostics: [diagnostic('schedule.ci', 'ci', `must be one of: ${CI_PROVIDERS.join(', ')}`)] };
  }
  const projectRoot = resolve(root);
  const loaded = await upkeepConfig(projectRoot);
  if (!loaded.ok) return loaded;
  const path = join(projectRoot, GITHUB_WORKFLOW_PATH);
  const base = { ok: true, action: 'install', dry_run: dryRun, ci: provider };
  if (await exists(path)) {
    return { ...base, changes: [{ path: GITHUB_WORKFLOW_PATH, result: 'kept', reason: 'the file exists and is never overwritten; delete it to regenerate' }] };
  }
  // CI runs in UTC; the derived time is used as a UTC time.
  const time = scheduleTime(projectRoot, loaded.config);
  if (!dryRun) {
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, renderGithubWorkflow(time), { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return { ...base, changes: [{ path: GITHUB_WORKFLOW_PATH, result: 'kept', reason: 'the file exists and is never overwritten' }] };
    }
  }
  return {
    ...base,
    changes: [{ path: GITHUB_WORKFLOW_PATH, result: 'created', reason: `nightly at ${clock(time)} UTC; allow Actions to create pull requests` }],
  };
}

// ---------------------------------------------------------------------------
// Rendering

export function renderScheduleChanges(result, { heading = '## Scheduled Upkeep' } = {}) {
  const lines = [heading, ''];
  if (result.skipped) {
    lines.push(`- not installed: ${result.skipped}`, '');
    return lines.join('\n');
  }
  if (result.changes.length === 0) lines.push(result.action === 'uninstall' ? '- nothing to remove' : '- no changes');
  for (const change of result.changes) {
    const verb = result.dry_run && !['unchanged', 'kept'].includes(change.result) ? `would be ${change.result}` : change.result;
    lines.push(`- \`${change.path}\` ${verb}: ${change.reason}`);
  }
  if (result.scheduler) lines.push(`- ${result.scheduler}: ${result.load}${result.time ? `; runs nightly at ${result.time.local} local time (${result.time.source})` : ''}`);
  if (result.error) lines.push(`- problem: ${result.error}`);
  if (result.remove) lines.push('', `This is user-level configuration outside the project. Remove it with ${result.remove}.`);
  lines.push('');
  return lines.join('\n');
}

export function renderScheduleStatus(status) {
  const lines = ['# Project Memory Upkeep Schedule', ''];
  lines.push(`- job script: \`${status.script.path}\` ${status.script.installed ? (status.script.current ? 'installed' : 'installed (out of date; reinstall)') : 'not installed'}`);
  for (const entry of status.schedulers) {
    const state = entry.installed ? `installed${entry.current ? '' : ' (out of date; reinstall)'}, ${entry.loaded ? 'active' : 'not active'}` : 'not installed';
    lines.push(`- ${entry.scheduler}: \`${entry.path}\` ${state}${entry.detail ? `; ${entry.detail}` : ''}`);
  }
  if (status.schedulers.length === 0) lines.push(`- no local scheduler is supported on ${status.platform}`);
  if (status.time) lines.push(`- time: ${status.time.local} local (${status.time.source})`);
  lines.push(`- CLI: ${status.bin}${status.bin_exists ? '' : ' (MISSING: scheduled runs do nothing until MNEMA_BIN or a reinstall fixes it)'}`);
  lines.push(`- CI workflow \`${status.ci.path}\`: ${status.ci.installed ? 'present' : 'not installed (opt-in: mnema schedule install --ci github)'}`);
  const last = status.last_run;
  lines.push(last
    ? `- last run: ${last.status}, finished ${last.finished_at} in ${last.duration_ms} ms; ${last.errors.length} error(s); ${last.needs_review} item(s) need review`
    : '- last run: none recorded');
  lines.push('');
  return lines.join('\n');
}
