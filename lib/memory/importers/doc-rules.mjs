// Deterministic (tier a) fact extraction from Markdown docs.
//
// Walks the structure from doc-parse.mjs and turns rule-like text into typed
// fact drafts, each citing the exact lines and a verbatim quote of at most 25
// words:
//
// - list items, tables, and prose sentences whose wording marks a type
//   ("Never", "MUST", "Always", "the operator runs", "we decided", a trailing
//   question mark, ...), or that sit under a heading hinting a type
//   ("Traps", "Invariants", "Decisions", "Open questions", ...; the policy's
//   doc_import.heading_hints are checked first). A data table is one fact for
//   the whole table; a table of commands is one `script` per row;
// - fenced shell blocks: one command becomes a `script`, several become one
//   `workflow`, described by the sentence that introduces the block.
//
// - inside a trusted live-state section (policy doc_import.trusted_sections,
//   trusted-sections.mjs), every "Key: value" list item, line, and table row is
//   a `result` fact even when it is only a few words long: a live value is
//   short by nature. Anything else in such a section follows the rules above.
// - inside a current trusted section, a sub-heading that states a value (a digit
//   and a word besides any date: "Roster - 11 workers since 2026-02-02: ...") is
//   a live fact too, because headings are metadata and the value would
//   otherwise be in no fact.
//
// A draft is { type, statement, subject, section, start, end, quote }. The
// quote is always checked against the cited lines here, so a draft that would
// fail evidence verification is never produced. The heading path is `section`,
// metadata; it is never part of the subject or of a statement (Phase 34.9).
import { normalizeText } from '../evidence-verify.mjs';
import { analyzeTrustedSections, appliedChangeRows, trustedSectionLines } from '../trusted-sections.mjs';
import { parseMarkdownDoc, sectionLabel } from './doc-parse.mjs';
import { changeRowDrafts } from './change-rows.mjs';
import { sectionEntities, touchingDays } from './carry-forward.mjs';

export const QUOTE_WORDS = 25;
const MAX_STATEMENT = 400;
const MAX_COMMANDS = 8;
const MIN_WORDS = 4;
const MAX_FACTS_CAP = 500;
const LINES_PER_FACT = 25;

// Built-in heading hints, checked after the policy's own. Each is a word
// pattern on the lowercased heading.
const BUILT_IN_HINTS = Object.freeze([
  [/\b(traps?|hazards?|pitfalls?|gotchas?|caveats?|warnings?|known (issues?|problems?)|footguns?|do not|don'?t)\b/, 'trap'],
  [/\b(invariants?|rules?|constraints?|principles?|guarantees?|requirements?|conventions?|polic(y|ies)|must)\b/, 'invariant'],
  [/\b(decisions?|adrs?|rationale|design choices?|why we)\b/, 'decision'],
  [/\b(operators?|human[- ]only|manual steps?|owner actions?|approvals?)\b/, 'operator_action'],
  [/\b(open questions?|questions?|todos?|tbd|unknowns?|unresolved)\b/, 'open_question'],
  [/\b(failures?|failed approaches?|dead ends?|abandoned|what didn'?t work)\b/, 'failure'],
  [/\b(results?|findings?|benchmarks?|measurements?|outcomes?|lessons?( learned)?)\b/, 'result'],
]);

// Wording that marks a type, in priority order. Operator actions and open
// questions win over a heading hint; the rest yield to it.
const OPERATOR_PATTERN = /\b(only (the )?(operator|owner|human|maintainer)s?\b|the (operator|owner|human|maintainer) (runs?|presses|approves|does|must|decides|starts|stops)\b|(operator|human|owner)[- ]only\b|ask (the )?(user|operator|owner) (before|first)|requires? (human|operator|manual) (approval|sign-?off)|by hand only\b)/i;
const QUESTION_PATTERN = /^(open question|todo|tbd|unknown|unresolved)\b\s*[:-]/i;
const PHRASE_TYPES = Object.freeze([
  // "Never", "Do not", and "Avoid" mark a trap as an instruction (at the start
  // of the sentence, or after "you"/"agents"), not in a description such as
  // "the cache is never needed".
  ['trap', /(\b(trap|gotcha|pitfall|footgun|beware|caution|careful)\b|\bwarning:|^(never|do not|don'?t|avoid)\b|\b(you|agents?|we|callers?) (must not|should not|never|do not|don'?t)\b|\bmust not\b|\bwill (silently )?(break|fail|corrupt|lose|wipe|delete|hang)\b|\b(silently|corrupts?|corrupted|data loss|race condition|deadlocks?|stalls?)\b)/i],
  ['invariant', /\b(must|always|shall|invariant|at all times|required)\b/i],
  ['decision', /\b(we (chose|decided|picked|prefer|switched|moved|standardi[sz]ed)|decided to|decision:|in favou?r of|instead of|rather than)\b/i],
  ['failure', /\b(did not work|didn'?t work|failed because|was abandoned|we reverted|turned out not to work)\b/i],
  ['result', /(\b(we (found|measured|observed)|turned out|benchmark(ed|s)?|measured|p50|p95|p99|throughput|improved by|regress(ed|ion))\b|\b\d+(\.\d+)?\s?(ms|s|sec|min|h|gb|mb|kb|%)(?=[\s.,;)]|$))/i],
]);
const META_SENTENCE = /^(this (section|page|document|doc|file|guide)|the following|below|see |for (more|details)|read |refer to|note:? see|table of contents|contents)\b/i;

const SHELL_LANGS = new Set(['sh', 'bash', 'shell', 'zsh', 'console', 'terminal', 'shell-session', 'sh-session', 'shellsession']);
const COMMAND_START = /^(\$ |% )?(npm|npx|pnpm|yarn|node|deno|bun|git|make|docker|docker-compose|kubectl|helm|terraform|python3?|pip3?|uv|poetry|cargo|go|ruby|bundle|rake|bash|sh|zsh|ssh|scp|rsync|curl|wget|sudo|systemctl|journalctl|psql|mysql|redis-cli|aws|gcloud|az|gh|brew|apt(-get)?|launchctl|crontab|cd|ls|cat|cp|mv|rm|mkdir|chmod|export|source|\.\/|scripts\/|bin\/|tools\/)(\s|$)/;
const SHELL_PROMPT = /^(\$|%) /;

// ---------------------------------------------------------------------------
// Text helpers

// Markdown inline markup removed for statements: links keep their text,
// emphasis markers go, code spans keep their backticks.
export function cleanInline(text) {
  return String(text ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, '$2')
    .replace(/(^|[\s(])[*_](?=\S)([^*_\n]+?)(?<=\S)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function words(text) {
  return String(text ?? '').trim().split(/\s+/).filter(Boolean);
}

function bounded(text, limit = MAX_STATEMENT) {
  const value = String(text ?? '').trim();
  return value.length > limit ? `${value.slice(0, limit - 3).trimEnd()}...` : value;
}

// Splits prose into sentences on ., ?, or ! followed by space and a capital,
// digit, quote, or backtick. Abbreviations like "e.g." stay intact.
export function splitSentences(text) {
  const parts = [];
  let start = 0;
  const pattern = /(?<!\b(?:e\.g|i\.e|etc|vs|cf|Mr|Dr|No))[.?!](?=\s+["'`(A-Z0-9])/g;
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(start, match.index + 1).trim());
    start = match.index + 1;
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}

// Lowercase subject: the first words of the statement. The section heading is
// deliberately not part of it: a heading is edited and re-dated far more often
// than the fact under it, and a stale heading in the subject made a wrong
// number look current (Phase 34.9). The heading path is stored as `section`.
export function factSubject(statement) {
  const lead = words(String(statement).toLowerCase().replace(/[`*_[\]()"']/g, '')).slice(0, 8).join(' ').replace(/[.,;:!?]+$/, '') || 'doc fact';
  return bounded(lead, 160);
}

// ---------------------------------------------------------------------------
// Classification

// The type hinted by the nearest heading in `path` (outermost first). The
// outermost heading of a deeper section is usually the doc title, so it only
// counts when exactly one built-in hint matches it ("Known Traps" does,
// "Measurements And Open Questions" does not).
export function headingHintType(path, customHints = []) {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const lower = String(path[index]).toLowerCase();
    const custom = customHints.find((hint) => lower.includes(hint.pattern.toLowerCase()));
    if (custom) return custom.type;
    const matches = [...new Set(BUILT_IN_HINTS.filter(([pattern]) => pattern.test(lower)).map(([, type]) => type))];
    if (index === 0 && path.length > 1) {
      if (matches.length === 1) return matches[0];
      continue;
    }
    if (matches.length > 0) return matches[0];
  }
  return null;
}

// The type a piece of text marks by its own wording, or null.
export function phraseType(text) {
  const value = String(text ?? '').trim();
  if (OPERATOR_PATTERN.test(value)) return 'operator_action';
  if (QUESTION_PATTERN.test(value) || /\?\s*$/.test(value)) return 'open_question';
  for (const [type, pattern] of PHRASE_TYPES) if (pattern.test(value)) return type;
  return null;
}

// Heading hints decide the type within their section, except that explicit
// operator, question, failure, or measurement wording wins. Prose
// (`requirePhrase`) needs wording.
const PHRASE_WINS = new Set(['operator_action', 'open_question', 'failure', 'result']);
function decideType(text, hint, { requirePhrase = false } = {}) {
  const phrase = phraseType(text);
  if (PHRASE_WINS.has(phrase)) return phrase;
  if (requirePhrase && !phrase) return null;
  return hint ?? phrase;
}

function isUsefulText(text) {
  const clean = cleanInline(text);
  if (words(clean).length < MIN_WORDS) return false;
  if (META_SENTENCE.test(clean)) return false;
  // A lead-in to a nested list or code block carries no fact of its own.
  if (/:\s*$/.test(clean) && words(clean).length < 12) return false;
  // Only links or paths.
  return /[a-z]{3,}/i.test(clean.replace(/`[^`]*`/g, '').replace(/\S+\/\S+/g, ''));
}

// ---------------------------------------------------------------------------
// Quotes and line ranges

// Finds the smallest line range in `entries` ([{ line, text }]) whose joined,
// whitespace-normalized text contains `quote`. Returns { start, end } or null.
export function locateInLines(entries, quote) {
  const needle = normalizeText(quote);
  if (needle === '') return null;
  const head = normalizeText(words(quote).slice(0, 3).join(' '));
  for (let from = 0; from < entries.length; from += 1) {
    if (!normalizeText(entries.slice(from).map((entry) => entry.text).join(' ')).includes(head)) break;
    let joined = '';
    for (let to = from; to < entries.length; to += 1) {
      joined = normalizeText(`${joined} ${entries[to].text}`);
      if (joined.includes(needle)) {
        // Narrow the start: the quote may not need the first lines.
        let start = from;
        while (start < to && normalizeText(entries.slice(start + 1, to + 1).map((entry) => entry.text).join(' ')).includes(needle)) start += 1;
        return { start: entries[start].line, end: entries[to].line };
      }
    }
  }
  return null;
}

// The first QUOTE_WORDS words of `text` as they appear in the source lines,
// with the lines they span. Falls back to a quote from one source line.
function quoteFor(entries, text) {
  const candidate = words(text).slice(0, QUOTE_WORDS).join(' ');
  const found = locateInLines(entries, candidate);
  if (found) return { quote: candidate, ...found };
  for (const entry of entries) {
    const lineQuote = words(entry.text).slice(0, QUOTE_WORDS).join(' ');
    if (lineQuote && normalizeText(text).includes(normalizeText(words(entry.text).slice(0, 3).join(' ')))) {
      return { quote: lineQuote, start: entry.line, end: entry.line };
    }
  }
  const first = entries[0];
  return first ? { quote: words(first.text).slice(0, QUOTE_WORDS).join(' '), start: first.line, end: first.line } : null;
}

// ---------------------------------------------------------------------------
// Block extractors

function listFacts(block, section, hint) {
  const raw = block.lines.map((entry) => entry.text).join(' ');
  if (!isUsefulText(raw)) return [];
  const statement = bounded(cleanInline(raw));
  const type = decideType(statement, hint);
  if (!type || type === 'script' || type === 'workflow') return [];
  const cited = quoteFor(block.lines, raw);
  return cited ? [{ type, statement, subject: factSubject(statement), ...cited }] : [];
}

// A sentence that opens with "**Label**:" (or "**Label.**", "**Label** -") is a
// rule stated under its own label, even inside a longer paragraph.
const BOLD_LEAD = /(?<=^|[.!?:;)`]\s+)\*\*([^*\n]+?)\*\*(?:\s*[:.]|\s+—)?/g;
const MIN_LABEL_WORDS = 2;
const MAX_LABEL_WORDS = 12;

// The bold-led segments of `raw`: { label, text } where text runs from the
// label to the next bold-led sentence or the end. The label must be followed
// by ":", ".", or " —" (inside or outside the bold) to count.
function boldLedSegments(raw) {
  const starts = [];
  for (const match of raw.matchAll(BOLD_LEAD)) {
    const label = match[1].trim().replace(/[:.]+$/, '').trim();
    const marked = /[:.]\s*$/.test(match[1]) || /^\*\*[^*]+\*\*(\s*[:.]|\s+—)$/.test(match[0]);
    const count = words(label).length;
    if (marked && count >= MIN_LABEL_WORDS && count <= MAX_LABEL_WORDS) starts.push({ index: match.index, end: match.index + match[0].length, label });
  }
  return starts.map((start, i) => ({ label: start.label, rest: raw.slice(start.end, starts[i + 1]?.index ?? raw.length).trim(), text: raw.slice(start.index, starts[i + 1]?.index ?? raw.length).trim() }));
}

// Drafts for bold-led sentences that the sentence pass did not already
// produce. The type comes from the same wording and heading rules; with none,
// there is no fact.
// The text cut where a bold-led sentence starts, so the sentence pass never
// joins one bold-led rule to the sentence before it.
function splitAtBoldLeads(raw) {
  const cuts = boldLedSegments(raw).map((segment) => raw.indexOf(segment.text));
  return [0, ...cuts].map((from, i, all) => raw.slice(from, all[i + 1] ?? raw.length)).filter((piece) => piece.trim() !== '');
}

function boldLabelFacts(block, raw, hint, existing) {
  const facts = [];
  for (const segment of boldLedSegments(raw)) {
    const statement = bounded(cleanInline(`${segment.label}: ${segment.rest}`));
    if (!isUsefulText(statement)) continue;
    // Already produced by the sentence pass (the whole sentence): nothing to add.
    const plain = statement.replace(/[:.]/g, '');
    if (existing.some((fact) => fact.statement.replace(/[:.]/g, '').includes(plain))) continue;
    const type = decideType(statement, hint, { requirePhrase: true });
    if (!type) continue;
    const cited = quoteFor(block.lines, segment.text);
    if (cited) facts.push({ type, statement, subject: factSubject(segment.label), ...cited });
  }
  return facts;
}

function paragraphFacts(block, section, hint) {
  const raw = block.lines.map((entry) => entry.text).join(' ');
  const facts = [];
  for (const sentence of splitAtBoldLeads(raw).flatMap(splitSentences)) {
    if (!isUsefulText(sentence)) continue;
    const statement = bounded(cleanInline(sentence));
    const type = decideType(statement, hint, { requirePhrase: true });
    if (!type) continue;
    const cited = quoteFor(block.lines, sentence);
    if (cited) facts.push({ type, statement, subject: factSubject(statement), ...cited });
  }
  // A bold-led fact that takes in whole sentence facts (the rest of its
  // sentences) replaces them.
  const bold = boldLabelFacts(block, raw, hint, facts);
  const covered = (fact) => bold.some((extra) => extra.statement.replace(/[:.]/g, '').includes(fact.statement.replace(/[:.]/g, '')));
  return [...facts.filter((fact) => !covered(fact)), ...bold];
}

// One data row as "h1 v1, h2 v2" (empty cells and "-" left out).
function renderRow(block, row) {
  return row.cells
    .map((cell, index) => [cleanInline(block.header[index] ?? ''), cleanInline(cell)])
    .filter(([, value]) => value !== '' && value !== '-')
    .map(([label, value]) => (label ? `${label} ${value}` : value))
    .join(', ');
}

// A whole data table as one fact. The statement leads with the sentence that
// introduces the table, else the column headers, then the first rows until
// MAX_STATEMENT characters, then "… (N more rows)". It cites the full table
// (header line to last row) and quotes the header row. Text is only ever
// quoted from the table, never invented. Returns [] when no type applies.
function wholeTableFacts(block, section, hint) {
  const headers = block.header.map(cleanInline).filter(Boolean);
  const lead = leadIn(section, block) ?? headers.join(', ');
  const prefix = `${bounded(lead, 160)}: `;
  const rows = block.rows.map((row) => renderRow(block, row)).filter(Boolean);
  const tail = (omitted) => `; … (${omitted} more rows)`;
  let body = '';
  let shown = 0;
  for (const row of rows) {
    const next = shown === 0 ? row : `${body}; ${row}`;
    const remaining = rows.length - shown - 1;
    // Stop before the statement outgrows its limit (room kept for the tail),
    // but always take the first row.
    if (shown > 0 && prefix.length + next.length + (remaining > 0 ? tail(remaining).length : 0) > MAX_STATEMENT) break;
    body = next;
    shown += 1;
  }
  const omitted = rows.length - shown;
  const suffix = omitted > 0 ? tail(omitted) : '';
  // Only the first row can be too long on its own.
  const statement = `${prefix}${bounded(body, MAX_STATEMENT - prefix.length - suffix.length)}${suffix}`;
  if (!isUsefulText(statement)) return [];
  // The headings and lead-in say what the table is; if they say nothing, the
  // rows' own wording may.
  const type = decideType(`${lead} ${headers.join(' ')}`, hint) ?? decideType(statement, hint);
  if (!type || type === 'script' || type === 'workflow') return [];
  const quote = words(block.headerRaw.trim().replace(/^\|/, '').replace(/\|$/, '').trim()).slice(0, QUOTE_WORDS).join(' ');
  return [{ type, statement, subject: factSubject(statement), quote, start: block.start, end: block.end }];
}

// One fact per row: a command table (one `script` per backticked command) and
// a table with a single data row.
function tableRowFacts(block, hint, commandColumn) {
  const facts = [];
  for (const row of block.rows) {
    const cells = row.cells;
    const inner = row.raw.trim().replace(/^\|/, '').replace(/\|$/, '').trim();
    const commandCell = commandColumn >= 0 ? cells[commandColumn] ?? '' : '';
    const command = commandCell.match(/`([^`]+)`/)?.[1];
    if (command) {
      const others = cells.filter((_, index) => index !== commandColumn).map(cleanInline).filter(Boolean).join(' - ');
      // The row's own description, else its command column's header ("Command",
      // "Usage"): never the section heading.
      const label = others || cleanInline(block.header[commandColumn] ?? '');
      const statement = bounded(label ? `${label}: \`${command}\`` : `\`${command}\``);
      const quote = words(command).slice(0, QUOTE_WORDS).join(' ');
      facts.push({ type: 'script', statement, subject: factSubject(command), quote, start: row.line, end: row.line });
      continue;
    }
    const pairs = cells
      .map((cell, index) => [cleanInline(block.header[index] ?? ''), cleanInline(cell)])
      .filter(([, value]) => value !== '' && value !== '-');
    const text = pairs.map(([label, value]) => (label ? `${label}: ${value}` : value)).join('; ');
    if (!isUsefulText(text)) continue;
    const type = decideType(pairs.map(([, value]) => value).join(' '), hint);
    if (!type || type === 'script' || type === 'workflow') continue;
    const statement = bounded(text);
    facts.push({ type, statement, subject: factSubject(pairs[0]?.[1] ?? statement), quote: words(inner).slice(0, QUOTE_WORDS).join(' '), start: row.line, end: row.line });
  }
  return facts;
}

// A table is one record (Phase 35.3), unless it is a command table, whose rows
// are separate commands, or has fewer than two data rows.
function tableFacts(block, section, hint) {
  const commandColumn = block.header.findIndex((cell) => /\b(command|script|cmd|usage)\b/i.test(cell));
  const hasCommands = commandColumn >= 0 && block.rows.some((row) => /`[^`]+`/.test(row.cells[commandColumn] ?? ''));
  if (hasCommands || block.rows.length < 2) return tableRowFacts(block, hint, commandColumn);
  return wholeTableFacts(block, section, hint);
}

// Commands in a fenced block: prompt lines only when the block uses prompts
// (the rest is output), comments and blank lines skipped, `\` continuations
// joined. Returns [{ command, line, first }] where `first` is the first
// physical line's text (the quote source).
export function fencedCommands(block) {
  const shell = SHELL_LANGS.has(block.lang);
  if (!shell && block.lang !== '') return [];
  const lines = block.lines;
  const prompted = lines.some((line) => SHELL_PROMPT.test(line.trim()));
  if (!shell && !lines.every((line) => line.trim() === '' || line.trim().startsWith('#') || COMMAND_START.test(line.trim()))) return [];
  const commands = [];
  for (let index = 0; index < lines.length && commands.length < MAX_COMMANDS; index += 1) {
    let text = lines[index].trim();
    if (text === '' || text.startsWith('#')) continue;
    if (prompted && !SHELL_PROMPT.test(text)) continue;
    text = text.replace(SHELL_PROMPT, '');
    const first = text;
    const line = block.bodyStart + index;
    // A trailing ` # comment` is documentation, not part of the command.
    text = text.replace(/\s+#\s.*$/, (comment, offset) => ((text.slice(0, offset).match(/['"]/g) ?? []).length % 2 === 0 ? '' : comment));
    while (text.endsWith('\\') && index + 1 < lines.length) {
      index += 1;
      text = `${text.slice(0, -1).trimEnd()} ${lines[index].trim()}`;
    }
    if (words(text).length === 0) continue;
    commands.push({ command: text, line, first });
  }
  return commands;
}

// The sentence right before a block that introduces it (ends with a colon),
// or null.
function leadIn(section, block) {
  const index = section.blocks.indexOf(block);
  const previous = index > 0 ? section.blocks[index - 1] : null;
  if (!previous || previous.kind !== 'paragraph' || block.start - previous.end > 2) return null;
  const sentences = splitSentences(previous.lines.map((entry) => entry.text).join(' '));
  const last = cleanInline(sentences.at(-1) ?? '');
  if (!/:\s*$/.test(last)) return null;
  const text = last.replace(/:\s*$/, '');
  return words(text).length >= 2 ? bounded(text, 200) : null;
}

function codeFacts(block, section) {
  const commands = fencedCommands(block);
  if (commands.length === 0) return [];
  // The sentence that introduces the block, else the commands alone.
  const context = leadIn(section, block);
  const described = (text) => (context ? `${context}: ${text}` : text);
  const first = commands[0];
  const quote = words(first.first).slice(0, QUOTE_WORDS).join(' ');
  if (commands.length === 1) {
    return [{ type: 'script', statement: bounded(described(`\`${bounded(first.command, 300)}\``)), subject: factSubject(first.command), quote, start: first.line, end: first.line }];
  }
  const steps = commands.map((item) => `\`${bounded(item.command, 160)}\``).join(', then ');
  return [{ type: 'workflow', statement: bounded(described(steps)), subject: factSubject(first.command), quote, start: first.line, end: commands.at(-1).line }];
}

// Consecutive ordered-list items that name commands in code spans are one
// procedure: a single `workflow` fact listing the steps in order. Items with
// their own wording still become their own facts too.
function orderedWorkflowFacts(section) {
  const facts = [];
  let run = [];
  const flush = () => {
    if (run.length >= 2 && run.some((block) => /`[^`]+`/.test(block.lines[0].text))) {
      const texts = run.map((block) => bounded(cleanInline(block.lines.map((entry) => entry.text).join(' ')), 160));
      const steps = texts.map((text, position) => `${position + 1}. ${text}`).join(' ');
      const first = run[0];
      // The sentence that introduces the list, else the steps alone.
      const context = leadIn(section, first);
      const statement = bounded(context ? `${context}: ${steps}` : steps);
      facts.push({ type: 'workflow', statement, subject: factSubject(context ?? texts[0]), quote: words(first.lines[0].text).slice(0, QUOTE_WORDS).join(' '), start: first.start, end: run.at(-1).end - 1 < first.start ? first.start : run.at(-1).lines.at(-1).line });
    }
    run = [];
  };
  for (const block of section.blocks) {
    if (block.kind === 'list' && block.ordered && (run.length === 0 || block.indent === run[0].indent)) run.push(block);
    else if (!(block.kind === 'list' && block.indent > (run[0]?.indent ?? 0))) flush();
  }
  flush();
  return facts;
}

// The drafts the ordinary rules read from one block.
function ordinaryFacts(block, section, hint) {
  if (block.kind === 'list') return listFacts(block, section, hint);
  if (block.kind === 'paragraph') return paragraphFacts(block, section, hint);
  if (block.kind === 'table') return tableFacts(block, section, hint);
  if (block.kind === 'code') return codeFacts(block, section);
  if (block.kind === 'procedure') return [block.fact];
  return [];
}

// ---------------------------------------------------------------------------
// Live values (trusted sections)

// "Worker pool size: 12": a label, a colon and a space, then the value. The
// space keeps "https://host" and "key:value" out.
const KEY_VALUE = /^([^:`]{1,100}?):\s+(\S.*)$/;

function keyValue(text) {
  const match = KEY_VALUE.exec(cleanInline(text));
  return match && /\p{L}/u.test(match[1]) ? { statement: bounded(`${match[1].trim()}: ${match[2].trim()}`) } : null;
}

// A live value is the current-state kind of fact: `result` is the type the
// briefing's Current State group and reconciliation's live-state selection
// read (projections.mjs CURRENT_STATE_TYPES, reconcile-ai.mjs LIVE_VALUE_TYPES),
// and the `live` tag is the explicit cue they need, because a bare "Cache TTL:
// 300" says nothing about time. Only a current section earns the tag. A stale
// one is dated by its stamp instead (`as_of`), which every read path prints.
function liveDraft(statement, quote, start, end, live) {
  const current = live.state === 'current';
  return { type: 'result', statement, subject: factSubject(statement), quote, start, end, as_of: current ? '' : live.day, tags: current ? ['live'] : [], trusted_section: live };
}

function liveListFacts(block, live) {
  const raw = block.lines.map((entry) => entry.text).join(' ');
  const pair = keyValue(raw);
  const cited = pair ? quoteFor(block.lines, raw) : null;
  return cited ? [liveDraft(pair.statement, cited.quote, cited.start, cited.end, live)] : null;
}

// Consecutive "Key: value" lines without list markers: one fact per line.
function liveParagraphFacts(block, live) {
  const facts = block.lines.flatMap((entry) => {
    const pair = keyValue(entry.text);
    return pair ? [liveDraft(pair.statement, words(entry.text).slice(0, QUOTE_WORDS).join(' '), entry.line, entry.line, live)] : [];
  });
  return facts.length > 0 ? facts : null;
}

// A table row is a live value too: its first cell is the label and the other
// cells the value. A table of commands keeps its own rules.
function liveTableFacts(block, live) {
  const commandColumn = block.header.findIndex((cell) => /\b(command|script|cmd|usage)\b/i.test(cell));
  if (commandColumn >= 0 && block.rows.some((row) => /`[^`]+`/.test(row.cells[commandColumn] ?? ''))) return null;
  const facts = block.rows.flatMap((row) => {
    const label = cleanInline(row.cells[0] ?? '');
    const value = row.cells.slice(1).map(cleanInline).filter((cell) => cell !== '' && cell !== '-').join(', ');
    if (label === '' || value === '') return [];
    const inner = row.raw.trim().replace(/^\|/, '').replace(/\|$/, '').trim();
    return [liveDraft(bounded(`${label}: ${value}`), words(inner).slice(0, QUOTE_WORDS).join(' '), row.line, row.line, live)];
  });
  return facts.length > 0 ? facts : null;
}

// A sub-heading of a current trusted section that states a value: a digit and
// a word, ignoring any date or time in it ("Roster - 11 workers since
// 2026-02-02T06:50Z: four hand-managed plus 7 of pool B"). Headings are
// metadata (Phase 34.9), so without this the roster count is in no fact. The
// stamped heading itself is the stamp, not a value; a stale section's headings
// are history and stay metadata.
const HEADING_DATE = /\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?Z?)?/g;

function liveHeadingFact(section, live) {
  const undated = section.title.replace(HEADING_DATE, ' ');
  if (!/\d/.test(undated) || !/\p{L}{2,}/u.test(undated)) return null;
  const statement = bounded(cleanInline(section.title));
  return liveDraft(statement, words(section.title).slice(0, QUOTE_WORDS).join(' '), section.start, section.start, live);
}

// The live-value drafts of a block inside a trusted section, or null when the
// block has none (the ordinary rules then read it).
function liveFacts(block, live) {
  if (block.kind === 'list') return liveListFacts(block, live);
  if (block.kind === 'paragraph') return liveParagraphFacts(block, live);
  if (block.kind === 'table') return liveTableFacts(block, live);
  return null;
}

// A live value of a stale trusted section that no applied row after the stamp
// touches is still the live state (Phase 41.1b, carry-forward.mjs): it is read
// like a current value, tagged `carried`. A touched one stays dated history and
// notes the days of the rows that touched it.
function carryForward(draft, rows, entitiesOf) {
  const live = draft.trusted_section;
  if (!live || live.state !== 'stale' || draft.trusted_row) return draft;
  const value = { statement: draft.statement, evidence: [{ quote: draft.quote }] };
  const touched = touchingDays(rows.filter((row) => row.day > live.day), value, entitiesOf(live));
  if (touched.length > 0) return { ...draft, touched_by: touched };
  return { ...draft, as_of: '', tags: ['live', 'carried'], carried: true };
}

// ---------------------------------------------------------------------------
// Entry point

// The fact cap for a document of `lineCount` lines: the configured cap, raised
// to one fact per 25 lines so a long doc is not cut off at the same count as a
// short one, and never above MAX_FACTS_CAP.
export function effectiveFactCap(maxFacts, lineCount) {
  return Math.min(MAX_FACTS_CAP, Math.max(maxFacts, Math.ceil(lineCount / LINES_PER_FACT)));
}

// Returns { drafts, sections, lines, truncated } for one document's text.
// `hints` are the policy's doc_import.heading_hints; `maxFacts` is the
// configured cap on drafts (see effectiveFactCap). `trustedEntries` are the
// policy's trusted_sections that apply to this doc; the drafts read from one
// carry `trusted_section` (its stamp and state) and the sections themselves are
// returned as `trusted`. `truncated` is null, or { at_line, cap }: the line of
// the first draft left out, and the cap used.
export function extractRuleFacts(text, { hints = [], maxFacts = 80, trustedEntries = [] } = {}) {
  const parsed = parseMarkdownDoc(text);
  const cap = effectiveFactCap(maxFacts, parsed.lines.length);
  const trusted = analyzeTrustedSections(parsed, trustedEntries);
  const drafts = [];
  // Change-row facts (Phase 41) follow the ordinary pass and have their own cap.
  const rows = appliedChangeRows(parsed.lines);
  // The entities of each stale trusted section, read once (carry-forward.mjs sectionEntities).
  const entities = new Map();
  const entitiesOf = (info) => {
    if (!entities.has(info)) entities.set(info, sectionEntities(trustedSectionLines(parsed, trusted.owner, info)));
    return entities.get(info);
  };
  const finish = (found, truncated) => ({ drafts: [...found.map((draft) => carryForward(draft, rows, entitiesOf)), ...changeRowDrafts(parsed, trusted.sections)], sections: parsed.sections, lines: parsed.lines, trusted: trusted.sections, truncated });
  // The stamped heading of each trusted section is the first section it owns.
  const stamped = new Set();
  for (const section of parsed.sections) {
    const hint = headingHintType(section.path, hints);
    const live = trusted.owner.get(section) ?? null;
    if (live && live.state === 'current' && stamped.has(live)) {
      const heading = liveHeadingFact(section, live);
      if (heading) {
        if (drafts.length >= cap) return finish(drafts, { at_line: heading.start, cap });
        drafts.push({ ...heading, section: sectionLabel(section.path) });
      }
    }
    if (live) stamped.add(live);
    const procedures = orderedWorkflowFacts(section);
    for (const block of [...section.blocks, ...procedures.map((fact) => ({ kind: 'procedure', fact }))]) {
      // In a trusted section a block with live values is read only as those.
      const found = (live ? liveFacts(block, live) : null) ?? ordinaryFacts(block, section, hint);
      for (const draft of found) {
        if (drafts.length >= cap) return finish(drafts, { at_line: draft.start, cap });
        drafts.push({ ...draft, section: sectionLabel(section.path) });
      }
    }
  }
  return finish(drafts, null);
}
