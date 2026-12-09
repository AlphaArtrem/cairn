// Trusted live-state sections (Phase 35.4).
//
// A project can keep a section of a doc that is re-verified against the live
// system and says so in its heading ("Service limits - verified 2026-01-10T08:00Z
// against cfg a1b2c3d"). Policy `doc_import.trusted_sections` names those
// sections; this module reads a parsed doc and says, for each, what its stamp
// is and whether it is still the newest word in the doc.
//
// A section is `current` while its stamp is not older than every dated change
// row of the same doc that says the change took effect (APPLIED, DEPLOYED,
// DEPLOY, CHANGED, SET, LIVE). Such a row dated after the stamp means the
// section describes a state that has since moved: `stale`. A row that only
// says PENDING, STAGED or PLANNED never outranks a stamp, and a row on the
// stamp's own day does not either (the stamp wins a tie; day precision).
//
// Pure: it reads text, never the ledger or the disk. The importer
// (importers/doc-rules.mjs, docs.mjs) uses it to mark facts; auto-review
// (auto-review.mjs) and the re-stamp retirement (trusted-restamp.mjs) use it
// to ask the same question again against the doc as it is on disk now.
import { datedRowDate, isAsOfDate } from './era.mjs';
import { classGlobMatches } from './doc-scan.mjs';
import { parseMarkdownDoc } from './importers/doc-parse.mjs';
import { SECTION_MAX_CHARS } from './schema.mjs';
import { sectionEntities, touchingDays } from './importers/carry-forward.mjs';

// "verified <date> against <what>", where the id is the first of these found
// after "against" on the heading line (real headings say "against cfg a1b2c3d",
// "against the box config (`a1b2c3d4`)" and "against `cfg-17`"):
//   1. a backticked token;
//   2. a parenthesised token;
//   3. a hex-looking token (6 or more hex characters);
//   4. the last word.
// One `id` group serves all four: each alternative only skips to its token
// (the lookaheads make a later alternative apply only when an earlier one has
// no token), and a closing backtick or parenthesis is part of the match so the
// stamp is removed whole from a heading's identity.
const STAMP_TOKEN = String.raw`[\w.-]+`;
const STAMP_TICKED = String.raw`[^\x60]*\x60${STAMP_TOKEN}\x60`;
const STAMP_PAREN = String.raw`\(\s*${STAMP_TOKEN}\s*\)`;
const STAMP_HEX = String.raw`\b[0-9a-f]{6,}\b`;
export const DEFAULT_STAMP = [
  String.raw`verified\s+(?<at>\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?Z?)?)\s+against\s+(?:`,
  String.raw`(?=${STAMP_TICKED})[^\x60]*\x60`,
  String.raw`|(?!${STAMP_TICKED})(?=.*${STAMP_PAREN})(?:(?!${STAMP_PAREN}).)*\(\s*`,
  String.raw`|(?!${STAMP_TICKED})(?!.*${STAMP_PAREN})(?=.*${STAMP_HEX})(?:(?!${STAMP_HEX}).)*`,
  String.raw`|(?!${STAMP_TICKED})(?!.*${STAMP_PAREN})(?!.*${STAMP_HEX})(?:\S+\s+)*?(?=${STAMP_TOKEN}\s*$)`,
  String.raw`)(?<id>${STAMP_TOKEN})\x60?\)?`,
].join('');

export const APPLIED_WORDS = /\b(?:APPLIED|DEPLOYED|DEPLOY|CHANGED|SET|LIVE)\b/i;
const PENDING_WORDS = /\b(?:PENDING|STAGED|PLANNED)\b/i;
// Headings are short; a longer one is never tested, so a policy regex cannot
// be handed an arbitrarily long line.
const MAX_TESTED_HEADING = 400;
export const MAX_STAMP_ID = 120;
const STAMP_AT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

const compiled = new Map();

// A policy regex, compiled once. Case-insensitive, like the default stamp.
export function compilePattern(source) {
  if (!compiled.has(source)) compiled.set(source, new RegExp(source, 'i'));
  return compiled.get(source);
}

// The configured entries whose `doc` glob names `path`.
export function trustedEntriesFor(path, entries = []) {
  return entries.filter((entry) => classGlobMatches([entry.doc], path));
}

// A stamp's `at` as a UTC timestamp and its day, or null when it does not start
// with an ISO date. A missing time is midnight; a zone suffix is not read (the
// default stamp prints UTC).
export function normalizeStampAt(at) {
  const match = STAMP_AT.exec(String(at ?? '').trim());
  if (!match || !isAsOfDate(match[1])) return null;
  const [, day, hour = '00', minute = '00', second = '00'] = match;
  return { day, verified_at: `${day}T${hour}:${minute}:${second}Z` };
}

// The first status word of a row decides it: "APPLIED ... a fix is staged for
// later" took effect, "PENDING (applied by hand once ready)" did not. A row's
// status is written before its prose (a kind cell, or right after the date),
// while the prose may mention any status of other work.
const STATUS_WORDS = new RegExp(`${APPLIED_WORDS.source}|${PENDING_WORDS.source}`, 'i');

// In a table row whose cell after the date is short (a kind column: "APPLIED",
// "OPS", "DEPLOY", "APPLIED, then CRASHED"), that cell alone is the status:
// an "OPS | Weekly live read started" row is not a change because its prose
// says "live". A row without such a cell is read from its first status word.
const MAX_KIND_CELL = 40;

function statusText(text) {
  const line = String(text).trim();
  if (!line.startsWith('|')) return line;
  const kind = line.replace(/^\|/, '').split('|')[1]?.trim() ?? '';
  return kind !== '' && kind.length <= MAX_KIND_CELL ? kind : line;
}

function isAppliedRow(text) {
  const first = STATUS_WORDS.exec(statusText(text));
  return first !== null && APPLIED_WORDS.test(first[0]);
}

// The doc's change rows that say the change took effect: dated, and the first
// status word is an applied one. Each is { line (1-based), day, text }.
export function appliedChangeRows(lines) {
  const rows = [];
  lines.forEach((text, index) => {
    const day = datedRowDate(text);
    if (day !== '' && isAppliedRow(text)) rows.push({ line: index + 1, day, text });
  });
  return rows;
}

// The days of those rows.
export function appliedChangeDays(lines) {
  return appliedChangeRows(lines).map((row) => row.day);
}

// The stamp in a heading under one entry, or null.
function stampOf(title, entry) {
  if (title.length > MAX_TESTED_HEADING || title.length > SECTION_MAX_CHARS) return null;
  if (entry.heading !== undefined && !compilePattern(entry.heading).test(title)) return null;
  const match = compilePattern(entry.stamp ?? DEFAULT_STAMP).exec(title);
  const id = match?.groups?.id?.trim();
  const at = normalizeStampAt(match?.groups?.at);
  if (!match || !id || id.length > MAX_STAMP_ID || !at) return null;
  return { id, ...at, matched: match[0] };
}

// A heading without its stamp, so a re-stamped section is still recognised as
// the same section: "Service limits - verified 2026-01-10 against cfg a1b2c3d"
// and the same heading re-verified later both read "Service limits".
export function headingIdentity(title, entries = []) {
  for (const entry of entries) {
    const stamp = stampOf(title, entry);
    if (stamp) return title.replace(stamp.matched, '').replace(/[\s—–:|,(-]+$/u, '').trim();
  }
  return title.trim();
}

// Reads the trusted sections of a parsed doc (parseMarkdownDoc) under the
// entries that apply to it. Returns
//   { sections: [{ heading, identity, stamp, verified_at, day, state, newest_applied }],
//     owner: Map<parsed section, that info> }
// `owner` also maps the sub-sections below a trusted heading to it: a
// "### Pools" under a stamped "## Service limits" is part of the same state.
export function analyzeTrustedSections(parsed, entries = []) {
  const result = { sections: [], owner: new Map() };
  if (entries.length === 0) return result;
  const applied = appliedChangeDays(parsed.lines).sort();
  const newest = applied.at(-1) ?? '';
  let open = null;
  for (const section of parsed.sections) {
    let info = null;
    for (const entry of entries) {
      const stamp = section.level > 0 ? stampOf(section.title, entry) : null;
      if (!stamp) continue;
      info = {
        heading: section.title,
        identity: headingIdentity(section.title, [entry]),
        stamp: stamp.id,
        verified_at: stamp.verified_at,
        day: stamp.day,
        state: newest === '' || stamp.day >= newest ? 'current' : 'stale',
        newest_applied: newest,
      };
      result.sections.push(info);
      open = { level: section.level, info };
      break;
    }
    if (info) result.owner.set(section, info);
    else if (open && section.level > open.level) result.owner.set(section, open.info);
    else open = null;
  }
  return result;
}

// The raw lines of a trusted section and the sub-sections it owns
// (analyzeTrustedSections `owner`).
export function trustedSectionLines(parsed, owner, info) {
  return parsed.sections.filter((section) => owner.get(section) === info)
    .flatMap((section) => parsed.lines.slice(section.start - 1, section.end));
}

// A carried value (Phase 41.1b) is current while its quote is still in the
// section and no applied row after the stamp touches it.
function recheckCarried(parsed, owner, found, trusted, record) {
  if (!record) return { current: false, reason: 'a carried value needs its record to be rechecked' };
  const quotes = (record.evidence ?? []).map((item) => String(item.quote ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
  const lines = trustedSectionLines(parsed, owner, found);
  const sectionText = lines.join(' ').replace(/\s+/g, ' ');
  if (quotes.length === 0 || !quotes.some((quote) => sectionText.includes(quote))) {
    return { current: false, reason: `${trusted.doc} no longer has the quoted value in "${trusted.heading}"` };
  }
  const later = appliedChangeRows(parsed.lines).filter((row) => row.day > found.day);
  const touched = touchingDays(later, record, sectionEntities(lines));
  return touched.length > 0
    ? { current: false, reason: `${trusted.doc} has a change applied on ${touched.at(-1)} that touches this value, after the ${found.day} stamp` }
    : { current: true, reason: `stamp ${found.stamp} of ${found.day} still vouches for this value in ${trusted.doc}; no later change row touches it` };
}

// Is the section a record trusted still current in `text`? `trusted` is the
// record's `trusted` object (with `row_day` for a change-row record). Returns { current, reason }.
export function recheckTrusted(text, entries, trusted, record = null) {
  const parsed = parseMarkdownDoc(text);
  const analysis = analyzeTrustedSections(parsed, entries);
  const found = analysis.sections
    .find((info) => info.heading === trusted.heading && info.stamp === trusted.stamp && info.verified_at === trusted.verified_at);
  if (!found) return { current: false, reason: `${trusted.doc} no longer carries the stamp "${trusted.stamp}" on "${trusted.heading}"` };
  // A change-row record (Phase 41) is current while its own row still stands
  // after the stamp; its section being stale is the reason it exists.
  if (trusted.row_day !== undefined) {
    const row = appliedChangeRows(parsed.lines).some((item) => item.day === trusted.row_day && item.day > found.day);
    return row
      ? { current: true, reason: `the ${trusted.row_day} change row is still applied after the ${found.day} stamp in ${trusted.doc}` }
      : { current: false, reason: `${trusted.doc} no longer has an applied change row dated ${trusted.row_day} after the ${found.day} stamp` };
  }
  if (trusted.carried) return recheckCarried(parsed, analysis.owner, found, trusted, record);
  if (found.state !== 'current') return { current: false, reason: `${trusted.doc} has a change applied on ${found.newest_applied}, after the ${found.day} stamp` };
  return { current: true, reason: `stamp ${found.stamp} of ${found.day} is the newest word in ${trusted.doc}` };
}
