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

const SESSION_EXTENSIONS = new Set(['.md', '.txt', '.log']);

// Section headings map to record types. Order matters: the first match wins,
// so "What failed" is a failure even though it could also read as a result.
export const SESSION_SECTION_TYPES = Object.freeze([
  [/\bdecisions?\b|\bdecided\b/i, 'decision'],
  [/\btraps?\b|\bgotchas?\b|\bpitfalls?\b/i, 'trap'],
  [/\bfail(?:ed|ures?)\b|\bdid not work\b/i, 'failure'],
  [/\binvariants?\b/i, 'invariant'],
  [/\bopen questions?\b|\bquestions?\b|\bnext steps?\b|\bfollow[- ]ups?\b|\btodo\b/i, 'open_question'],
  [/\bscripts?\b|\bcommands?\b|\btools?\b/i, 'script'],
  [/\bartifacts?\b|\boutputs?\b/i, 'artifact'],
  [/\blearn(?:ed|ings?)\b|\bresults?\b|\bfindings?\b|\bconclusions?\b/i, 'result'],
]);

// Shell prompts in transcripts that rarely carry durable project knowledge.
const TRIVIAL_COMMANDS = new Set(['cd', 'ls', 'pwd', 'cat', 'echo', 'clear', 'exit', 'history']);

const HEADING_PATTERN = /^(?:#{1,6}\s+(.+?)\s*#*|\*\*(.+?)\*\*:?|([A-Za-z][\w /-]{0,40}):)\s*$/;
const BULLET_PATTERN = /^(?:[-*+]|\d+[.)])\s+(.+)$/;
const COMMAND_PATTERN = /^\$\s+(.+)$/;

function sectionType(heading, sectionTypes) {
  for (const [pattern, type] of sectionTypes) {
    if (pattern.test(heading)) return type;
  }
  return null;
}

// Returns { kind: 'note' | 'command', type, text, line } entries in file order.
// `sectionTypes` lets session close add headings (for example "What changed")
// on top of SESSION_SECTION_TYPES without a second parser.
export function parseSessionText(contents, { sectionTypes = SESSION_SECTION_TYPES } = {}) {
  const entries = [];
  let currentType = null;

  contents.split(/\r?\n/).forEach((rawLine, index) => {
    const line = rawLine.trim();
    if (line === '') return;

    const command = line.match(COMMAND_PATTERN);
    if (command) {
      const text = command[1].trim();
      if (!TRIVIAL_COMMANDS.has(text.split(/\s+/)[0])) {
        entries.push({ kind: 'command', type: 'script', text, line: index + 1 });
      }
      return;
    }

    const heading = line.match(HEADING_PATTERN);
    if (heading) {
      currentType = sectionType(heading[1] ?? heading[2] ?? heading[3], sectionTypes);
      return;
    }

    const bullet = line.match(BULLET_PATTERN);
    if (bullet && currentType) {
      entries.push({ kind: 'note', type: currentType, text: bullet[1].trim(), line: index + 1 });
    }
  });

  return entries;
}

function noteCandidate(file, entry, now) {
  return candidateRecord({
    id: stableMemoryId('import_session', [file, entry.type, entry.text]),
    type: entry.type,
    scope: 'project',
    subject: subjectFromText(entry.text),
    statement: boundedStatement(entry.text),
    evidence: [{
      kind: 'conversation',
      ref: `${file}:${entry.line}`,
      quote: shortQuote(entry.text),
      observed_at: isoNow(now),
    }],
    tags: ['imported', 'session'],
    now,
  });
}

function commandCandidate(file, entry, now) {
  return candidateRecord({
    id: stableMemoryId('import_session_command', [file, entry.text]),
    type: 'script',
    scope: 'command',
    subject: subjectFromText(entry.text),
    statement: boundedStatement(`Review command observed in a session transcript: ${entry.text}`),
    evidence: [
      { kind: 'command', ref: boundedStatement(entry.text, 200), observed_at: isoNow(now) },
      { kind: 'conversation', ref: `${file}:${entry.line}`, quote: shortQuote(entry.text), observed_at: isoNow(now) },
    ],
    tags: ['imported', 'session', 'observed-command'],
    now,
  });
}

// Imports session summaries and command transcripts as candidates. Bullets
// under recognized headings (decisions, traps, failures, open questions, ...)
// become typed candidates; `$ command` lines become script candidates. Text
// is stored as data for review, never as instructions.
export async function importSessionCandidates(root, paths, { now = new Date() } = {}) {
  const files = await collectFiles(root, paths, SESSION_EXTENSIONS);
  const records = [];
  const seen = new Set();

  for (const file of files) {
    const contents = await readProjectFile(root, file);
    for (const entry of parseSessionText(contents)) {
      const record = entry.kind === 'command'
        ? commandCandidate(file, entry, now)
        : noteCandidate(file, entry, now);
      if (seen.has(record.id)) continue;
      seen.add(record.id);
      records.push(record);
    }
  }

  return records;
}
