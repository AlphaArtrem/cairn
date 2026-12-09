// When two accepted records may be called a dispute (Phase 36.4).
//
// projections.mjs asks the numeric question: do they give one labelled
// quantity two values? This module asks the question that comes first: are
// they two CURRENT claims about ONE thing? A pilot's nine detected disputes
// were all false, and each failed this test rather than the numeric one:
//
//   - two reads of one metric on different days, one of them stored without
//     an `as_of`;
//   - a crash-loop rule against a table of bucket values, which shared number
//     words and nothing else;
//   - the two halves of one rule, split into two records from adjacent lines
//     of one section.
//
// So a pair needs the same focus (`disputeFocus`) and is never a dispute when
// it is history (an era fact, an archive chunk, a "since" statement a newer
// one replaced), a pair of dated reads, two halves of one statement, or a
// trusted fact beside one that is no longer current (precedence, which
// currencyPrecedence orders). Everything here is pure and deterministic;
// `findDisputedFacts` counts each reason it skips a pair.
import { parseFileRef } from './evidence-verify.mjs';
import { sameSubjectFocus, sharedConfigKeys, sharedWords } from './value-claims.mjs';

export const DISPUTE_GATE_LIMITS = Object.freeze({
  // Subject words two records with no stored `section` must share. Stricter
  // than the section route (value-claims.mjs minSharedSubjectTerms): without a
  // section nothing else says the two are about one thing.
  minSharedTermsWithoutSection: 3,
  // Lines between two citations in one section that still read as one
  // statement. Overlapping or identical ranges are 0.
  adjacentLines: 2,
});

// Every reason a pair is skipped, so a counter object always has the same keys.
export const DISPUTE_SKIP_REASONS = Object.freeze(['era', 'since', 'archive', 'adjacent', 'dated_reads', 'no_focus', 'trusted']);

export function emptySkipCounts() {
  return Object.fromEntries(DISPUTE_SKIP_REASONS.map((reason) => [reason, 0]));
}

const sectionOf = (record) => (typeof record?.section === 'string' ? record.section.trim() : '');

// The same setting key, or the same section and subject, or (with no section
// on either side) a longer subject in common. Shared number words never count:
// subject terms are content words (value-claims.mjs subjectTerms).
export function disputeFocus(left, right) {
  const here = sectionOf(left.record);
  const there = sectionOf(right.record);
  if (sharedConfigKeys(left.record, right.record).length > 0) return true;
  if (here !== '' && there !== '') return here === there && sameSubjectFocus(left.terms, right.terms);
  if (here !== '' || there !== '') return false;
  return sameSubjectFocus(left.terms, right.terms)
    && sharedWords(left.terms, right.terms).length >= DISPUTE_GATE_LIMITS.minSharedTermsWithoutSection;
}

// The line ranges a record cites in documents: [{ path, start, end }].
export function citedRanges(record) {
  const ranges = [];
  for (const entry of record?.evidence ?? []) {
    if (entry?.kind !== 'file') continue;
    const ref = parseFileRef(entry.ref);
    if (ref && ref.start !== null) ranges.push(ref);
  }
  return ranges;
}

// Do the two cite the same document and section at lines that touch, overlap,
// or sit within `adjacentLines` of each other? That is one statement split in
// two, whose numbers differ because they are different clauses. A record with
// no section is never judged adjacent: nothing says where its section ends.
export function adjacentCitations(left, right) {
  const section = sectionOf(left);
  if (section === '' || section !== sectionOf(right)) return false;
  const there = citedRanges(right);
  return citedRanges(left).some((a) => there.some((b) => a.path === b.path
    && Math.max(a.start, b.start) - Math.min(a.end, b.end) <= DISPUTE_GATE_LIMITS.adjacentLines));
}
