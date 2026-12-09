// Write-ahead intent journal for operations that change more than one memory
// file (a review: ledger append or backlink rewrite plus the inbox rewrite; a
// bundle import: ledger, inbox, freshness log, policy, schema lock).
//
// commitJournaled, always under the memory lock:
//   1. stage: every whole-file replacement is written to a staged temp file
//      and fsynced; appends are kept in the journal itself
//   2. journal: `<stateDir>/journal.json` is written atomically and fsynced;
//      from here on the operation is committed
//   3. apply: each step in order (append with one write call; replace by
//      hard-linking the old file as a backup, then renaming the staged file)
//   4. clear: remove the journal, then the backups
//
// recoverJournal runs at the next lock acquisition (and at CLI and MCP
// startup). It is deterministic:
//   - roll forward when every step is applied, not yet applied, or a partial
//     append whose bytes are a prefix of the journaled text;
//   - otherwise roll back: truncate appended bytes, restore replaced files from
//     their backups, and quarantine the journal with a report. That happens
//     only when something outside the lock changed a file mid-operation, or a
//     staged file was lost.
// A crash before the journal is written leaves only staged temp files, which
// self-repair removes as orphans: nothing was applied, so that is a roll back.
//
// Test hook: MNEMA_TEST_CRASH=<op>:<point> kills the process with SIGKILL
// at that point (before-journal, after-journal, partial-step-N, after-step-N,
// before-clear), so tests can prove recovery from each step. It has no other
// effect and is never set outside tests.
import { createHash, randomBytes } from 'node:crypto';
import { copyFile, link, open, readFile, rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { appendDurably, atomicWriteFile, fsyncDirectory, TEMP_MARKER, writeFileDurably } from './atomic-file.mjs';

export const JOURNAL_FILENAME = 'journal.json';
export const JOURNAL_SCHEMA = 'mnema.journal.v1';
export const BACKUP_MARKER = '.mnema-base-';
export const TEST_CRASH_ENV = 'MNEMA_TEST_CRASH';

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function journalPath(stateDir) {
  return join(stateDir, JOURNAL_FILENAME);
}

export function crashPoint(op, point) {
  const wanted = process.env[TEST_CRASH_ENV];
  if (wanted && wanted === `${op}:${point}`) process.kill(process.pid, 'SIGKILL');
}

async function readOrNull(path) {
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function sizeOrNull(path) {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readRange(path, start, end) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(end - start);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, start + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

// Keeps the pre-change file reachable for a roll back. A hard link costs no
// copy; file systems without hard links get a copy.
async function backupFile(path, backup) {
  try {
    await link(path, backup);
  } catch (error) {
    if (!['EPERM', 'ENOTSUP', 'EXDEV', 'EMLINK', 'ENOSYS'].includes(error.code)) throw error;
    await copyFile(path, backup);
  }
}

async function prepareStep(step, token) {
  if (typeof step.append === 'string') {
    return { path: step.path, mode: 'append', base_size: (await sizeOrNull(step.path)) ?? 0, text: step.append };
  }
  const base = await readOrNull(step.path);
  const staged = `${step.path}${TEMP_MARKER}journal-${token}`;
  await writeFileDurably(staged, step.contents);
  return {
    path: step.path,
    mode: 'replace',
    base_sha: base === null ? null : sha256(base),
    target_sha: sha256(Buffer.from(step.contents, 'utf8')),
    staged,
    backup: base === null ? null : `${step.path}${BACKUP_MARKER}${token}`,
  };
}

async function applyStep(entry, op, index) {
  if (entry.mode === 'append') {
    if (process.env[TEST_CRASH_ENV] === `${op}:partial-step-${index + 1}`) {
      await appendDurably(entry.path, entry.text.slice(0, Math.max(1, Math.floor(entry.text.length / 2))));
      crashPoint(op, `partial-step-${index + 1}`);
    }
    await appendDurably(entry.path, entry.text);
    return;
  }
  if (entry.backup) {
    // A backup from an interrupted earlier attempt links the same base file.
    await rm(entry.backup, { force: true });
    await backupFile(entry.path, entry.backup);
  }
  await rename(entry.staged, entry.path);
}

async function cleanup(journal, dir) {
  await rm(journalPath(dir), { force: true });
  for (const entry of journal.steps) {
    if (entry.mode !== 'replace') continue;
    await rm(entry.staged, { force: true });
    if (entry.backup) await rm(entry.backup, { force: true });
  }
}

// Applies `steps` ({ path, append } or { path, contents }) as one journaled
// operation named `op`. The caller holds the memory lock and has validated the
// result. Empty appends are dropped. On an error while applying, the journal
// is rolled back before the error is rethrown.
export async function commitJournaled(stateDir, op, steps) {
  const wanted = steps.filter((step) => typeof step.contents === 'string' || (typeof step.append === 'string' && step.append.length > 0));
  if (wanted.length === 0) return { applied: 0 };
  const token = randomBytes(8).toString('hex');
  const journal = { schema: JOURNAL_SCHEMA, id: token, op, created_at: new Date().toISOString(), pid: process.pid, steps: [] };
  try {
    for (const step of wanted) journal.steps.push(await prepareStep(step, token));
  } catch (error) {
    await cleanup(journal, stateDir);
    throw error;
  }
  crashPoint(op, 'before-journal');
  await atomicWriteFile(journalPath(stateDir), `${JSON.stringify(journal)}\n`);
  await fsyncDirectory(stateDir);
  crashPoint(op, 'after-journal');

  try {
    for (const [index, entry] of journal.steps.entries()) {
      await applyStep(entry, op, index);
      crashPoint(op, `after-step-${index + 1}`);
    }
  } catch (error) {
    await recoverJournal(stateDir, { prefer: 'back' });
    throw error;
  }
  crashPoint(op, 'before-clear');
  await cleanup(journal, stateDir);
  return { applied: journal.steps.length };
}

// ---------------------------------------------------------------------------
// Recovery

async function classifyAppend(entry) {
  const size = await sizeOrNull(entry.path);
  const text = Buffer.from(entry.text, 'utf8');
  if (size === null) return entry.base_size === 0 ? 'pending' : 'conflict';
  if (size === entry.base_size) return 'pending';
  if (size < entry.base_size) return 'conflict';
  const end = Math.min(size, entry.base_size + text.length);
  const written = await readRange(entry.path, entry.base_size, end);
  if (!written.equals(text.subarray(0, written.length))) return 'conflict';
  if (written.length < text.length) return 'partial';
  // Bytes after ours were appended later (outside the lock): applied, but a
  // roll back must not truncate them.
  return size > end ? 'applied-extended' : 'applied';
}

async function classifyReplace(entry) {
  const current = await readOrNull(entry.path);
  const currentSha = current === null ? null : sha256(current);
  if (currentSha === entry.target_sha) return 'applied';
  if (currentSha !== entry.base_sha) return 'conflict';
  const staged = await readOrNull(entry.staged);
  return staged !== null && sha256(staged) === entry.target_sha ? 'pending' : 'lost';
}

function classify(entry) {
  return entry.mode === 'append' ? classifyAppend(entry) : classifyReplace(entry);
}

const FORWARD_STATES = new Set(['applied', 'applied-extended', 'pending', 'partial']);

async function rollForward(journal, states) {
  for (const [index, entry] of journal.steps.entries()) {
    const state = states[index];
    if (state === 'applied' || state === 'applied-extended') continue;
    if (state === 'partial') await truncate(entry.path, entry.base_size);
    await applyStep(entry, journal.op, index);
  }
}

async function rollBack(journal, states) {
  const notes = [];
  for (const [index, entry] of [...journal.steps.entries()].reverse()) {
    const state = states[index];
    if (entry.mode === 'append') {
      if (state === 'applied' || state === 'partial') await truncate(entry.path, entry.base_size);
      else if (state === 'applied-extended' || state === 'conflict') notes.push(`${entry.path}: left as found (${state})`);
      continue;
    }
    if (state !== 'applied') {
      if (state === 'conflict') notes.push(`${entry.path}: left as found (changed outside the operation)`);
      continue;
    }
    if (entry.backup && await sizeOrNull(entry.backup) !== null) await rename(entry.backup, entry.path);
    else if (entry.base_sha === null) await rm(entry.path, { force: true });
    else notes.push(`${entry.path}: backup missing; left at the new contents`);
  }
  return notes;
}

// Recovers an interrupted journaled operation in `stateDir`. Returns null when
// there is none, else { action, op, id, created_at, steps, notes, journal }.
// `quarantine(text, report)` receives the journal when it is unreadable or was
// rolled back because of a conflict. `prefer: 'back'` rolls back even when a
// roll forward is possible (an operation that failed while applying).
export async function recoverJournal(stateDir, { prefer = 'forward', quarantine = null } = {}) {
  const path = journalPath(stateDir);
  const raw = await readOrNull(path);
  if (raw === null) return null;
  let journal;
  try {
    journal = JSON.parse(raw.toString('utf8'));
    if (journal?.schema !== JOURNAL_SCHEMA || !Array.isArray(journal.steps)) throw new Error('not an mnema journal');
  } catch (error) {
    // The journal is written by rename, so an unreadable one was damaged
    // outside mnema. Nothing can be applied from it.
    if (quarantine) await quarantine(raw, { reason: `unreadable journal (${error.message})` });
    await rm(path, { force: true });
    return { action: 'quarantined', op: null, id: null, created_at: null, steps: [], notes: [`unreadable journal: ${error.message}`] };
  }

  const states = [];
  for (const entry of journal.steps) states.push(await classify(entry));
  const forward = prefer === 'forward' && states.every((state) => FORWARD_STATES.has(state));
  let notes = [];
  if (forward) await rollForward(journal, states);
  else {
    notes = await rollBack(journal, states);
    const damaged = states.some((state) => state === 'conflict' || state === 'lost' || state === 'applied-extended');
    if (damaged && quarantine) await quarantine(raw, { reason: 'journaled operation rolled back after a conflict', states, notes });
  }
  await cleanup(journal, stateDir);
  return {
    action: forward ? 'rolled-forward' : 'rolled-back',
    op: journal.op,
    id: journal.id,
    created_at: journal.created_at,
    steps: journal.steps.map((entry, index) => ({ path: entry.path, mode: entry.mode, state: states[index] })),
    notes,
  };
}
