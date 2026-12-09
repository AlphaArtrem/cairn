// Project stage and session handoff: two light record kinds that pass "where
// are we" and "what is next" between sessions. They are written by dedicated
// commands, accepted at once (reviewed_by auto, never in the inbox), and
// latest-wins: each write supersedes the previous current record of its type
// through the ledger's own supersession links. The text is redacted first.
import { MEMORY_SCHEMA_VERSION } from './schema.mjs';
import { redactSecrets } from './redaction.mjs';
import { stableMemoryId } from './importers/common.mjs';
import { memoryPaths } from './store.mjs';
import { gitShortSha, isCurrent, isLatestWinsRecord, isoSecond, readLedger, writeLatestWins } from './latest-wins.mjs';

export const STAGE_MAX_CHARS = 500;
export const HANDOFF_MAX_CHARS = 6000;
export const HANDOFF_MAX_LINES = 80;

const KINDS = Object.freeze({
  state: { subject: 'project stage', command: 'stage', prefix: 'stage' },
  handoff: { subject: 'session handoff', command: 'handoff', prefix: 'handoff' },
});

// Returns the trimmed text, or throws an Error naming the limit that failed.
export function checkStageText(text) {
  const value = String(text ?? '').trim();
  if (value === '') throw new Error('stage text must not be empty');
  if (value.length > STAGE_MAX_CHARS) throw new Error(`stage text is ${value.length} characters; the limit is ${STAGE_MAX_CHARS}`);
  return value;
}

export function checkHandoffText(text) {
  const value = String(text ?? '').trim();
  if (value === '') throw new Error('handoff text must not be empty');
  if (value.length > HANDOFF_MAX_CHARS) throw new Error(`handoff text is ${value.length} characters; the limit is ${HANDOFF_MAX_CHARS}`);
  const lines = value.split(/\r?\n/).length;
  if (lines > HANDOFF_MAX_LINES) throw new Error(`handoff text is ${lines} lines; the limit is ${HANDOFF_MAX_LINES}`);
  return value;
}

// Every current record of `type`: accepted, no superseded_by, and not named
// in a later record's `supersedes` (so an append-only ledger reads the same
// as one with backlinks). Normally one; two after a merge of two branches
// that each re-recorded it.
// `writable: true` keeps only records the stage/handoff writer made: the fold
// closes only those (store.mjs), so the next write never names a
// hand-appended record it could not close (that would block every write).
export function currentRecords(records, type, { writable = false } = {}) {
  const replaced = new Set();
  for (const record of records) for (const id of record.supersedes ?? []) replaced.add(id);
  return records.filter((record) => record.type === type && (!writable || isLatestWinsRecord(record)) && isCurrent(record) && !replaced.has(record.id));
}

function createdTime(record) {
  const time = Date.parse(record.created_at ?? record.valid_from ?? '');
  return Number.isFinite(time) ? time : -Infinity;
}

// The current record of `type` with the latest created_at (a tie keeps the
// later line), or null. Line order alone would pick whichever branch a merge
// put last.
export function pickCurrent(records, type, { writable = false } = {}) {
  let current = null;
  for (const record of currentRecords(records, type, { writable })) {
    if (current === null || createdTime(record) >= createdTime(current)) current = record;
  }
  return current;
}

function summarize(record) {
  return record ? { id: record.id, text: record.statement, created_at: record.created_at } : null;
}

// { id, text, created_at } of the current record of `type` among already
// loaded records, or null. The card loaders use this so the ledger is not
// read a second and third time for the stage and the handoff.
export function summarizeCurrent(records, type) {
  return summarize(pickCurrent(records, type));
}

async function currentOf(root, type) {
  const { records } = await readLedger(memoryPaths(root).events);
  return summarizeCurrent(records, type);
}

// { id, text, created_at } of the current stage, or null.
export function currentStage(root) {
  return currentOf(root, 'state');
}

// { id, text, created_at } of the current handoff, or null.
export function currentHandoff(root) {
  return currentOf(root, 'handoff');
}

function buildRecord(kind, text, { now, sha, previous, all = previous ? [previous] : [] }) {
  const at = isoSecond(now);
  const info = KINDS[kind];
  return {
    schema_version: MEMORY_SCHEMA_VERSION,
    id: stableMemoryId(info.prefix, [text, at, previous?.id ?? '']),
    type: kind,
    scope: 'project',
    subject: info.subject,
    statement: text,
    status: 'accepted',
    valid_from: at,
    valid_until: null,
    supersedes: all.map((record) => record.id),
    superseded_by: [],
    evidence: [{ kind: 'conversation', ref: `cli: mnema ${info.command}${sha ? ` @ ${sha}` : ''}`, observed_at: at }],
    confidence: 'high',
    review: { state: 'reviewed', reviewed_by: 'auto', reviewed_at: at },
    tags: [info.command],
    created_by: 'agent',
    created_at: at,
  };
}

// Records `text` as the current stage or handoff. Returns
// { changed, record: {id,text,created_at}, superseded } or { ok:false, diagnostics }.
// An identical text is a no-op (changed: false).
export async function writeStageOrHandoff(root, kind, rawText, { now = new Date(), evidenceDir } = {}) {
  const text = redactSecrets(kind === 'state' ? checkStageText(rawText) : checkHandoffText(rawText));
  const sha = await gitShortSha(evidenceDir ?? root);
  const result = await writeLatestWins(root, {
    purpose: `${KINDS[kind].command} write`,
    journal: 'stage-handoff',
    findCurrent: (records) => pickCurrent(records, kind, { writable: true }),
    // Every current one is closed by the next write, not only the newest.
    findAllCurrent: (records) => currentRecords(records, kind, { writable: true }),
    isUnchanged: (current) => current.statement === text,
    build: (previous, all) => buildRecord(kind, text, { now, sha, previous, all }),
  });
  if (!result.ok) return result;
  if (!result.changed) return { ok: true, changed: false, record: summarize(result.current), superseded: null };
  return { ok: true, changed: true, record: summarize(result.record), superseded: result.superseded };
}
