// Values a stale trusted section still holds (Phase 41.1b).
//
// When a trusted section goes stale (a change row applied after its stamp),
// the values no later row touched are still the live state: the stamp vouched
// for them and nothing since says otherwise. This module decides, for one
// value, which applied rows after the stamp touch it. Both the importer
// (doc-rules.mjs) and the recheck (trusted-sections.mjs) ask it, so import and
// review agree.
//
// A row touches a value when its FULL text names the value's label as a
// phrase, names an identifier-like part of the label (letters and digits, such
// as the tail of a long id), names one of its config keys, or names an entity
// of the section (sectionEntities) that the value also names. Erring towards
// "touched" is the safe direction: a touched value stays dated history, and
// the change row is the current word. Phase 41.1d: the entity rule is
// field-aware. A row about one column of an entity's table row ("Anglio target
// 40%") does not touch a value about another column ("Anglio ticket 0.20")
// unless the row retires the entity or either side names no known column.
//
// Pure: strings in, days out.
import { configKeys } from '../value-claims.mjs';

const MIN_IDENTIFIER = 4;
const MIN_SEGMENT = 8;

// Lowercase words of a text, a trailing "s" dropped from words over 3 chars.
export function stemTokens(text) {
  return String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
}

// The label of a "Label: value" statement, markdown and backticks stripped,
// or '' when the statement has no label.
export function valueLabel(statement) {
  const text = String(statement ?? '');
  const at = text.indexOf(': ');
  return at > 0 ? text.slice(0, at).replace(/[`*_]/g, '').trim() : '';
}

const isIdentifier = (token) => token.length >= MIN_IDENTIFIER && /\p{L}/u.test(token) && /\d/.test(token);

function hasPhrase(rowTokens, phrase) {
  if (phrase.length === 0) return false;
  for (let index = 0; index + phrase.length <= rowTokens.length; index += 1) {
    if (phrase.every((token, offset) => rowTokens[index + offset] === token)) return true;
  }
  return false;
}

// The things a section's values are about: the first cell of each table body
// row, when it is one word of 4+ letters, and the identifier-like parts of
// longer first cells. A row that changes one of them ("X and Y retired")
// changes every value in the section that names it ("overrides: X + Z"), not
// only the row labelled X. Header rows and "Key: value" keys are not entities:
// a key names a setting, which the label rule already covers. `lines` are the
// section's raw lines (its sub-sections included).
const TABLE_SEPARATOR = /^\|?[\s:|-]+\|?$/;

export function sectionEntities(lines) {
  const entities = new Set();
  const all = (lines ?? []).map((raw) => String(raw ?? '').trim());
  const bodies = []; // [line, column names] of each body row, for the field map
  let columns = [];
  all.forEach((line, index) => {
    if (!line.startsWith('|')) columns = [];
    if (!line.startsWith('|') || TABLE_SEPARATOR.test(line)) return;
    // A header row is the one right above the separator.
    if (TABLE_SEPARATOR.test(all[index + 1] ?? '') && (all[index + 1] ?? '').includes('-')) {
      columns = line.replace(/^\|/, '').replace(/\|$/, '').split('|');
      return;
    }
    bodies.push([line, columns]);
    const first = line.replace(/^\|/, '').split('|')[0] ?? '';
    const tokens = stemTokens(first.replace(/[`*_]/g, ''));
    if (tokens.length === 1 && tokens[0].length >= MIN_IDENTIFIER && /^\p{L}+$/u.test(tokens[0])) entities.add(tokens[0]);
    for (const token of tokens) if (isIdentifier(token)) entities.add(token);
  });
  entities.fields = fieldMap(bodies, entities);
  return entities;
}

// token -> Set of column names (columns 1+) whose header or body cells use it.
// Only plain words of 4+ letters that are not entities name a field.
function fieldMap(bodies, entities) {
  const fields = new Map();
  const add = (cell, name) => {
    for (const word of stemTokens(cell.replace(/[`*_]/g, ''))) {
      if (!/^\p{L}{4,}$/u.test(word) || entities.has(word)) continue;
      if (!fields.has(word)) fields.set(word, new Set());
      fields.get(word).add(name);
    }
  };
  const seen = new Set();
  for (const [line, columns] of bodies) {
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|');
    for (let col = 1; col < cells.length; col += 1) {
      const name = stemTokens(columns[col] ?? '').join(' ');
      if (!name) continue;
      add(cells[col], name);
      if (!seen.has(columns)) add(columns[col], name);
    }
    seen.add(columns);
  }
  return fields;
}

// The column names the stemmed words of `text` belong to (empty without a map).
function fieldsOf(text, fields) {
  const found = new Set();
  for (const token of stemTokens(text)) for (const name of fields?.get(token) ?? []) found.add(name);
  return found;
}

// A row with one of these words changes the whole entity, whatever the column.
const ENTITY_WIDE = new Set(stemTokens('retired removed renamed replaced drained paused swapped dropped'));

// Is the value (a record-shaped { statement, evidence }) touched by `text`?
// `entities` (sectionEntities) adds the rule that a row naming an entity
// touches every value that names the same entity.
export function rowTouches(text, value, entities = new Set()) {
  const label = stemTokens(valueLabel(value.statement));
  const rowTokens = stemTokens(text);
  if (hasPhrase(rowTokens, label)) return true;
  if (entities.size > 0) {
    const valueTokens = new Set(stemTokens([value.statement, ...(value.evidence ?? []).map((item) => item.quote)].join(' ')));
    if (rowTokens.some((token) => entities.has(token) && valueTokens.has(token))) {
      const rowF = fieldsOf(text, entities.fields);
      const recF = fieldsOf(value.statement, entities.fields);
      if (rowTokens.some((token) => ENTITY_WIDE.has(token)) || rowF.size === 0 || recF.size === 0
        || [...rowF].some((name) => recF.has(name))) return true;
      // Different columns of the same entity: fall through to the other rules.
    }
  }
  if (label.some((token) => isIdentifier(token) && rowTokens.includes(token))) return true;
  const lower = text.toLowerCase();
  const keys = configKeys(value);
  if (keys.some((key) => lower.includes(key))) return true;
  // configKeys lowercases; the camelCase test needs the written form.
  const written = [value.statement, ...(value.evidence ?? []).map((item) => item.quote)].join(' ');
  return [...written.matchAll(/`([^`]+)`/g)].some(([, span]) => {
    const segment = span.split('.').at(-1);
    return span.includes('.') && segment.length >= MIN_SEGMENT && /[a-z][A-Z]/.test(segment)
      && keys.some((key) => key.endsWith(segment.toLowerCase())) && lower.includes(segment.toLowerCase());
  });
}

// The days (ascending, unique) of the `rows` ({ day, text }) that touch the
// value. `rows` are the applied change rows dated after the stamp.
export function touchingDays(rows, value, entities = new Set()) {
  return [...new Set(rows.filter((row) => rowTouches(row.text, value, entities)).map((row) => row.day))].sort();
}
