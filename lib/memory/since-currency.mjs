// "Since <date>" is current only while it is the newest statement.
//
// A record that says "Roster - 29 wallets since 2026-09-23" reads as the
// present state, and on its own it is: era.mjs deliberately does not treat a
// bare "since" as an era, because a live-config line that says how long a
// value has held is exactly what a reader wants. But the pilot's doc had moved
// on to "Roster - 11 wallets since 2026-10-02" and the older line kept
// answering "how many wallets now".
//
// So currency is relative. Among the records a search ranks together, one that
// says "since <date A>" (or "as of <date A>") is outdated when another record
// about the SAME thing states a newer day: a newer "since", a newer trusted
// stamp, a newer era (`as_of`, a dated subject, a dated row), or a commit the
// ledger dated. The verdict is a ranking-time judgement on the pool - it is
// never written to the ledger, and a record with no newer competitor is
// untouched.
import { isCommitOnly, isAsOfDate, recordEra, storedAsOf } from './era.mjs';
import { sharedFocus } from './value-claims.mjs';

// "since 2026-09-23", "live since 2026-09-23", "as of 2026-09-23".
const SINCE_DATE = /\b(?:since|as\s+of)\s+(\d{4}-\d{2}-\d{2})/gi;

export const SINCE_LIMITS = Object.freeze({
  // Focus comparisons per call. A pool is at most 200 records, so this covers
  // every pair a few "since" records make with the rest of a typical pool.
  maxComparisons: 4000,
});

const dayOf = (value) => (typeof value === 'string' && isAsOfDate(value.slice(0, 10)) ? value.slice(0, 10) : '');

// The newest "since <date>" or "as of <date>" the record's subject or
// statement states, or ''.
export function sinceDate(record) {
  let newest = '';
  for (const match of `${record?.subject ?? ''}\n${record?.statement ?? ''}`.matchAll(SINCE_DATE)) {
    if (isAsOfDate(match[1]) && match[1] > newest) newest = match[1];
  }
  return newest;
}

// The newest day a record states about itself, for comparing it with a
// "since" record: its own "since", a trusted stamp, or an era. A commit read
// from its import time (no stored `as_of`) is left out: that day can be much
// later than the commit, and it must not retire a record on the strength of
// when the importer ran.
function statedDay(record) {
  const days = [sinceDate(record), dayOf(record?.trusted?.verified_at), storedAsOf(record)];
  if (!isCommitOnly(record)) days.push(recordEra(record));
  return days.reduce((newest, day) => (day > newest ? day : newest), '');
}

const isHead = (record) => !(Array.isArray(record?.superseded_by) && record.superseded_by.length > 0);

// A "since" record has no era of its own and no trust, and is still a head.
function isSinceCandidate(record) {
  return !record?.trusted && // a carried value (trusted.carried) is trusted: "since <date>" in it is not outdated
 isHead(record) && recordEra(record) === '' && sinceDate(record) !== '';
}

// Which records of `records` are outdated "since" statements: a Map from id to
// { date, by, by_date } - the record's own day, the record that outdates it,
// and that record's day. Deterministic; ties keep the first record in order.
export function supersededSince(records) {
  const found = new Map();
  const list = Array.isArray(records) ? records : [];
  const candidates = list.filter(isSinceCandidate);
  if (candidates.length === 0) return found;
  const days = new Map(list.map((record) => [record, statedDay(record)]));
  let budget = SINCE_LIMITS.maxComparisons;
  for (const record of candidates) {
    const date = sinceDate(record);
    let best = null;
    for (const other of list) {
      if (other === record || other.id === record.id || !isHead(other)) continue;
      const day = days.get(other);
      if (day <= date || (best !== null && day <= best.by_date)) continue;
      if (budget <= 0) return found;
      budget -= 1;
      if (sharedFocus(record, other)) best = { date, by: other.id, by_date: day };
    }
    if (best !== null) found.set(record.id, best);
  }
  return found;
}
