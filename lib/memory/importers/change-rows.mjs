// Current values from applied change rows (Phase 41).
//
// A trusted section (trusted-sections.mjs) goes stale when a change row of the
// same doc is applied after its stamp. The section's values then become dated
// history, and without this module the newer word is in no fact: a question
// about the present state gets the old snapshot or nothing. For each stale
// trusted section this reads every applied change row dated after the stamp
// day and drafts one live `result` fact from it. The row is the newest word,
// so the draft has no `as_of`.
//
// Pure: reads the parsed doc, returns drafts. doc-rules.mjs appends them after
// its ordinary pass; docs.mjs turns them into records carrying `trusted.row_day`.
import { appliedChangeRows, APPLIED_WORDS } from '../trusted-sections.mjs';
import { cleanInline, factSubject, QUOTE_WORDS, splitSentences } from './doc-rules.mjs';
import { sectionLabel } from './doc-parse.mjs';

const MAX_STATEMENT = 400;
// Change-row facts per doc, newest first; separate from the doc's fact cap so a
// long change log never crowds out the doc's ordinary facts or the reverse.
export const MAX_CHANGE_ROW_FACTS = 50;

const TIMESTAMP = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?Z?)?/;
const ARROW = /→|->/;
const BOLD_LEAD = /^\s*\*\*(.+?)\*\*/;

const words = (text) => String(text).trim().split(/\s+/).filter(Boolean);

function bounded(text) {
  return text.length > MAX_STATEMENT ? `${text.slice(0, MAX_STATEMENT - 3).trimEnd()}...` : text;
}

// A hex-looking token of 6+ characters (with at least one a-f, so a plain
// number is not taken for a hash) or a backticked token names a thing, not a value.
function isOpaqueId(token) {
  if (/`/.test(token)) return true;
  const bare = token.replace(/[()[\].,;:!?]/g, '');
  return /^[0-9a-f]{6,}$/i.test(bare) && /[a-f]/i.test(bare);
}

// Does the sentence state a value change: an arrow with a value on each side,
// where at least one arrow is not between two opaque ids?
function statesValueChange(sentence) {
  const parts = sentence.split(/\s*(?:→|->)\s*/);
  if (parts.length < 2) return false;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const left = words(parts[index]).at(-1);
    const right = words(parts[index + 1])[0];
    if (left && right && !(isOpaqueId(left) && isOpaqueId(right))) return true;
  }
  return false;
}

// The parts of one row: the date as written, the kind word, and the text
// that says what changed. null when the row has nothing to say.
function parseRow(rawLine) {
  const kind = APPLIED_WORDS.exec(rawLine)?.[0]?.toUpperCase() ?? '';
  const trimmed = rawLine.trim();
  if (trimmed.startsWith('|')) {
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
    const rest = cells.slice(1).filter((cell) => cell !== '');
    const kindCell = rest.filter((cell) => APPLIED_WORDS.test(cell)).sort((a, b) => a.length - b.length)[0];
    const others = rest.filter((cell) => cell !== kindCell);
    const text = [...others].sort((a, b) => b.length - a.length)[0] ?? (kindCell ?? '').replace(APPLIED_WORDS, '');
    return { date: cleanInline(cells[0]), kind, text };
  }
  const date = TIMESTAMP.exec(trimmed);
  if (!date) return null;
  const text = trimmed.slice(date.index + date[0].length).replace(APPLIED_WORDS, '').replace(/^[\s:|—–-]+/, '').replace(/\*\*\s*\*\*/g, '');
  return { date: date[0], kind, text };
}

// The first sentence (a leading **bold** span counts as one) and the others.
function leadAndRest(text) {
  const bold = BOLD_LEAD.exec(text);
  if (bold) return { lead: cleanInline(bold[1]), rest: splitSentences(cleanInline(text.slice(bold[0].length))) };
  const [lead = '', ...rest] = splitSentences(cleanInline(text));
  return { lead, rest };
}

// "<date> <KIND>: <lead>" plus the value-change sentences that fit, shortest first.
function rowStatement(parsed) {
  const { lead, rest } = leadAndRest(parsed.text);
  if (lead === '') return null;
  let statement = bounded(`${parsed.date} ${parsed.kind}: ${lead}`);
  const extras = rest.filter((sentence) => ARROW.test(sentence) && statesValueChange(sentence)).sort((a, b) => a.length - b.length);
  for (const extra of extras) {
    if (statement.length + 1 + extra.length > MAX_STATEMENT) break;
    statement = `${statement} ${extra}`;
  }
  return { statement, lead };
}

function sectionAt(parsedDoc, line) {
  const owner = parsedDoc.sections.filter((section) => section.start <= line).at(-1);
  return owner ? sectionLabel(owner.path) : '';
}

// The change-row drafts of a parsed doc (parseMarkdownDoc) for the trusted
// section infos (analyzeTrustedSections) that are stale, newest row first.
export function changeRowDrafts(parsedDoc, infos) {
  const rows = appliedChangeRows(parsedDoc.lines);
  const drafts = [];
  for (const info of infos.filter((item) => item.state === 'stale')) {
    const later = rows.filter((row) => row.day > info.day).sort((a, b) => b.day.localeCompare(a.day) || b.line - a.line);
    for (const row of later.slice(0, MAX_CHANGE_ROW_FACTS)) {
      const parsed = parseRow(row.text);
      const fact = parsed ? rowStatement(parsed) : null;
      if (!fact) continue;
      drafts.push({
        type: 'result',
        statement: fact.statement,
        subject: factSubject(fact.lead),
        quote: words(row.text.trim().replace(/^\|/, '').replace(/\|$/, '').trim()).slice(0, QUOTE_WORDS).join(' '),
        start: row.line,
        end: row.line,
        as_of: '',
        tags: ['live', 'change-row'],
        trusted_row: { info, day: row.day },
        section: sectionAt(parsedDoc, row.line),
      });
    }
  }
  return drafts;
}
