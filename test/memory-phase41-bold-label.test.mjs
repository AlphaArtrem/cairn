// Bold-led sentences inside a paragraph are rule facts on their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { extractRuleFacts } from '../lib/memory/importers/doc-rules.mjs';
import { RULES_VERSION } from '../lib/memory/importers/docs.mjs';

const extract = (text) => extractRuleFacts(text).drafts;

const PARAGRAPH = [
  '# Notes',
  '',
  '**How to read one.** `x.error` is a pair: element [0] is the signature and element [1] is the reason.',
  '**Codes must be keyed by program**: `alpha` reads 6002 as one error, so a table keyed on the number alone would mislabel a 6004.',
  '',
].join('\n');

test('a bold-led rule sentence inside a paragraph becomes its own fact', () => {
  const facts = extract(PARAGRAPH);
  const rule = facts.find((fact) => fact.statement.startsWith('Codes must be keyed by program:'));
  assert.ok(rule, JSON.stringify(facts));
  assert.equal(rule.type, 'invariant');
  assert.equal(rule.statement, 'Codes must be keyed by program: `alpha` reads 6002 as one error, so a table keyed on the number alone would mislabel a 6004.');
  assert.equal(rule.subject, 'codes must be keyed by program: alpha reads');
  assert.equal(rule.start, 4);
  assert.equal(rule.end, 4);
  assert.match(rule.quote, /^\*\*Codes must be keyed by program\*\*:/);
  assert.equal(facts.filter((fact) => fact.statement.includes('keyed on the number alone')).length, 1);
});

test('a descriptive bold-led sentence with no typing wording yields no fact', () => {
  // "How to read one." carries no trap/invariant/... wording and no heading hint.
  assert.equal(extract(PARAGRAPH).some((fact) => fact.statement.startsWith('How to read one')), false);
});

test('a bold word mid-sentence is not a label', () => {
  const facts = extract('# Notes\n\nIn this case you must check that this is **not** it, and that the value stays.\n');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].statement, 'In this case you must check that this is not it, and that the value stays.');
});

test('a single bold-led sentence already extracted is not duplicated', () => {
  const facts = extract('# Notes\n\n**Never reuse keys**: a reused key silently overwrites the old record.\n');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].type, 'trap');
});

test('a "**Label.** text" sentence is one fact, not two', () => {
  const facts = extract('# Notes\n\n**Never reuse keys.** A reused key silently overwrites the old record.\n');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].type, 'trap');
});

test('a short label that carries the wording takes the rest of its sentences', () => {
  const facts = extract('# Notes\n\n**You must check.** The cache is cold after a restart. Then load it first.\n');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].statement, 'You must check: The cache is cold after a restart. Then load it first.');
  assert.equal(facts[0].type, 'invariant');
});

test('a list item and a table row are unaffected', () => {
  const list = extract('# Notes\n\n- **Never reuse keys**: a reused key silently overwrites the old record.\n');
  assert.equal(list.length, 1);
  assert.equal(list[0].statement, 'Never reuse keys: a reused key silently overwrites the old record.');
  const table = extract('# Rules\n\n| Name | Rule |\n| --- | --- |\n| **Keys must be unique** | always check before writing a key |\n');
  assert.ok(table.every((fact) => !fact.statement.startsWith('Keys must be unique:') || fact.start === 5));
});

test('RULES_VERSION covers bold-led sentences', () => {
  assert.ok(RULES_VERSION >= 43, `rules version ${RULES_VERSION} predates bold-led sentences (43)`);
});
