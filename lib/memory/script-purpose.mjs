// What an imported script record is actually for, when memory does not say.
//
// `tool find` ranks a record still carrying the importer's pre-Phase-20
// placeholder ("Review imported script command node scripts/x.mjs before
// adding it to accepted tool memory") below any described entry point. On a
// project whose script inventory has never been re-reviewed the placeholder is
// all there is, so the answer names a file and says nothing about it: the
// second half of pilot defect D4, and the reason `AGENTS.md`'s "run tool find
// and reuse a current match" sent agents to files they had to open anyway.
//
// When a lookup returns such a record, the purpose is read from the script
// itself - the same first-comment line the importer records - and shown in
// place of the placeholder text, labelled as read from the file so the agent
// knows it is not a reviewed fact. Nothing is written: the record in the
// ledger is untouched and still needs review.
import { resolve, relative, isAbsolute } from 'node:path';
import { readFile } from 'node:fs/promises';
import { isLegacyScriptPlaceholder } from './auto-review-config.mjs';
import { commandFor, scriptDescription } from './importers/scripts.mjs';

// Enough of a script to hold its header comment.
const MAX_HEAD_BYTES = 8192;

// The script a record points at: its first file evidence, without the line
// suffix, and only when it stays inside the project.
export function scriptPathOf(record) {
  const ref = (record?.evidence ?? []).find((entry) => entry.kind === 'file' && typeof entry.ref === 'string')?.ref;
  if (!ref) return null;
  const path = ref.replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, '');
  if (path === '' || isAbsolute(path)) return null;
  return path.split('/').includes('..') ? null : path;
}

async function readHead(root, path) {
  const full = resolve(root, path);
  const inside = relative(resolve(root), full);
  if (inside.startsWith('..') || isAbsolute(inside)) return null;
  const contents = await readFile(full, 'utf8').catch(() => null);
  return contents === null ? null : contents.slice(0, MAX_HEAD_BYTES);
}

// A shallow copy of `record` whose statement says what the script is for, or
// the record unchanged when the file is gone or says nothing.
export async function describeFromFile(root, record) {
  const path = scriptPathOf(record);
  if (!path) return record;
  const head = await readHead(root, path);
  if (head === null) return record;
  const description = scriptDescription(head);
  if (!description) return record;
  return {
    ...record,
    statement: `Script \`${commandFor(path)}\`: ${description}. (Purpose read from ${path}; the memory record is still an unreviewed placeholder.)`,
  };
}

// The same list with every legacy placeholder described from its own file.
// Records of any other kind pass through untouched.
export async function describePlaceholders(root, records) {
  const described = [];
  for (const record of records) {
    described.push(isLegacyScriptPlaceholder(record) ? await describeFromFile(root, record) : record);
  }
  return described;
}

// Every group of a `tool find` result, described the same way.
export async function describeToolMatches(root, matches) {
  const described = {};
  for (const [group, records] of Object.entries(matches)) {
    described[group] = await describePlaceholders(root, records);
  }
  return described;
}
