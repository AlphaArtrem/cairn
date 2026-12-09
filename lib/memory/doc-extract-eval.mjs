// Scores doc fact extraction against a hand-labeled expected list (the eval
// fixture in scripts/fixtures/memory-doc-extract/). Used by the regression
// test and by scripts/memory-doc-extract-eval.mjs.
//
// An extracted record matches an expected fact when one of its file evidence
// entries cites the same file with an overlapping line range and its type is
// one of the expected types. Recall is the share of expected facts matched at
// least once; precision is the share of extracted records that match an
// expected fact, leaving out records that only match an `optional` entry.
import { parseFileRef } from './evidence-verify.mjs';

function citations(record) {
  return (record.evidence ?? [])
    .filter((entry) => entry.kind === 'file')
    .map((entry) => parseFileRef(entry.ref))
    .filter((parsed) => parsed && parsed.start !== null);
}

function overlaps(citation, entry) {
  return citation.path === entry.file && citation.start <= entry.lines[1] && entry.lines[0] <= citation.end;
}

function matchesFact(record, fact) {
  return fact.types.includes(record.type) && citations(record).some((citation) => overlaps(citation, fact));
}

function matchesOptional(record, entry) {
  return citations(record).some((citation) => overlaps(citation, entry));
}

// Returns { expected, extracted, matched, recall, precision, missed, false_positives, per_file }.
export function scoreExtraction(records, expected) {
  const facts = expected.facts;
  const hit = new Set();
  let truePositives = 0;
  let counted = 0;
  const falsePositives = [];
  for (const record of records) {
    const matching = facts.filter((fact) => matchesFact(record, fact));
    if (matching.length > 0) {
      truePositives += 1;
      counted += 1;
      for (const fact of matching) hit.add(fact);
      continue;
    }
    if ((expected.optional ?? []).some((entry) => matchesOptional(record, entry))) continue;
    counted += 1;
    falsePositives.push({ id: record.id, type: record.type, ref: record.evidence?.[0]?.ref, statement: record.statement });
  }
  const perFile = {};
  for (const fact of facts) {
    perFile[fact.file] ??= { expected: 0, matched: 0, extracted: 0 };
    perFile[fact.file].expected += 1;
    if (hit.has(fact)) perFile[fact.file].matched += 1;
  }
  for (const record of records) {
    const file = citations(record)[0]?.path;
    if (file) {
      perFile[file] ??= { expected: 0, matched: 0, extracted: 0 };
      perFile[file].extracted += 1;
    }
  }
  const round = (value) => Math.round(value * 1000) / 1000;
  return {
    expected: facts.length,
    extracted: records.length,
    matched: hit.size,
    recall: facts.length === 0 ? 1 : round(hit.size / facts.length),
    precision: counted === 0 ? 1 : round(truePositives / counted),
    missed: facts.filter((fact) => !hit.has(fact)).map((fact) => ({ file: fact.file, lines: fact.lines, fact: fact.fact })),
    false_positives: falsePositives,
    per_file: perFile,
  };
}
