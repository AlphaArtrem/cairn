import {
  boundedStatement,
  candidateRecord,
  collectFiles,
  isoNow,
  readProjectFile,
  shortQuote,
  stableMemoryId,
  subjectFromText,
} from './common.mjs';

const OUTPUT_EXTENSIONS = new Set(['.txt', '.log', '.tap', '.out']);
const MAX_FAILURES_PER_FILE = 20;

// Failure line formats: TAP / node:test TAP, node:test spec reporter,
// pytest short summary, and jest/vitest style FAIL lines.
const FAILURE_PATTERNS = Object.freeze([
  /^not ok \d+ - (.+?)(?:\s+#.*)?$/,
  /^✖ (.+?)(?: \([\d.]+ms\))?$/,
  /^FAILED (.+?)(?: - .*)?$/,
  /^FAIL:?\s+(.+)$/,
]);

// Summary counters: TAP / node:test ("# pass 3", "ℹ fail 1") and pytest
// ("== 1 failed, 3 passed in 0.1s ==").
const TAP_COUNT_PATTERN = /^[#ℹ] (pass|fail) (\d+)$/;
const PYTEST_COUNT_PATTERN = /(\d+) (passed|failed)/g;

function failureName(line) {
  for (const pattern of FAILURE_PATTERNS) {
    const match = line.match(pattern);
    if (match && !/^failing tests:?$/i.test(match[1].trim())) return match[1].trim();
  }
  return null;
}

function addCounts(counts, line) {
  const tap = line.match(TAP_COUNT_PATTERN);
  if (tap) {
    counts[tap[1]] = Number(tap[2]);
    return;
  }

  if (!/^=+ .* =+$/.test(line)) return;
  for (const match of line.matchAll(PYTEST_COUNT_PATTERN)) {
    counts[match[2] === 'passed' ? 'pass' : 'fail'] = Number(match[1]);
  }
}

// Returns { failures: [{ name, line }], counts: { pass?, fail? } }.
export function parseValidationOutput(contents) {
  const failures = [];
  const seen = new Set();
  const counts = {};

  contents.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line === '') return;

    addCounts(counts, line);

    const name = failureName(line);
    if (!name || seen.has(name) || failures.length >= MAX_FAILURES_PER_FILE) return;
    seen.add(name);
    failures.push({ name, line: index + 1 });
  });

  return { failures, counts };
}

function failureCandidate(file, failure, now) {
  return candidateRecord({
    id: stableMemoryId('import_test_failure', [file, failure.name]),
    type: 'failure',
    scope: 'project',
    subject: subjectFromText(`failing check ${failure.name}`),
    statement: boundedStatement(
      `Validation check failed in ${file}: ${failure.name}. Record the cause and retry conditions before accepting.`,
    ),
    evidence: [{
      kind: 'test',
      ref: `${file}:${failure.line}`,
      quote: shortQuote(failure.name),
      observed_at: isoNow(now),
    }],
    tags: ['imported', 'validation', 'test-failure'],
    now,
  });
}

function summaryCandidate(file, counts, now) {
  const pass = counts.pass ?? 0;
  const fail = counts.fail ?? 0;
  return candidateRecord({
    id: stableMemoryId('import_test_run', [file, String(pass), String(fail)]),
    type: 'experiment',
    scope: 'project',
    subject: subjectFromText(`validation run ${file}`),
    statement: `Validation output ${file} reported ${pass} passing and ${fail} failing check(s).`,
    evidence: [{
      kind: 'test',
      ref: file,
      quote: `pass ${pass} fail ${fail}`,
      observed_at: isoNow(now),
    }],
    tags: ['imported', 'validation'],
    now,
  });
}

// Imports saved test or validation output as candidates: one experiment record
// per file with recognized pass/fail counts and one failure record per failing
// check. Passing checks alone are not durable learning and are not imported.
export async function importTestOutputCandidates(root, paths, { now = new Date() } = {}) {
  const files = await collectFiles(root, paths, OUTPUT_EXTENSIONS);
  const records = [];

  for (const file of files) {
    const { failures, counts } = parseValidationOutput(await readProjectFile(root, file));
    if (counts.pass !== undefined || counts.fail !== undefined) {
      records.push(summaryCandidate(file, counts, now));
    }
    for (const failure of failures) records.push(failureCandidate(file, failure, now));
  }

  return records;
}
