// Resolves and reads the hand-written docs that marker-block sync and drift
// checks work on. Every path is confined to the project root: lexically (no
// `..` escape or outside absolute path) and after resolving symlinks (realpath
// must stay under the real root). Only prose extensions are accepted, directory
// walks skip symlinks and generated or vendored directories, and file count and
// size are bounded. The same rules apply to the CLI and MCP.
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const DOC_FILE_EXTENSIONS = Object.freeze(['.md', '.mdx', '.markdown', '.txt']);

// Used when no paths are given: the root README and agent instruction files,
// plus docs/, which is the layout the project-docs scaffold creates.
export const DEFAULT_DOC_PATHS = Object.freeze(['README.md', 'AGENTS.md', 'CLAUDE.md', 'docs']);

export const DOC_FILE_LIMITS = Object.freeze({
  paths: 50,
  path: 500,
  files: 500,
  bytes: 1_000_000,
});

const SKIPPED_DIRS = new Set(['.git', '.mnema', '.agents', 'node_modules', 'dist', 'build', 'public']);

function diagnostic(code, path, message) {
  return { code, path, message };
}

function isInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function toPosix(path) {
  return path.split(sep).join('/');
}

async function realpathOrNull(path) {
  try {
    return await realpath(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function walkDocDirectory(directory, found) {
  const entries = (await readdir(directory, { withFileTypes: true }))
    .sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    // Symlinks inside a walk are skipped, so a walk cannot leave the root or loop.
    if (entry.isSymbolicLink()) continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) await walkDocDirectory(absolute, found);
    } else if (entry.isFile() && DOC_FILE_EXTENSIONS.includes(extname(entry.name).toLowerCase())) {
      found.push(absolute);
    }
  }
}

function checkInputPath(input, index) {
  const path = `paths[${index}]`;
  if (typeof input !== 'string' || input.trim() === '') return diagnostic('input.invalid', path, 'must be a non-empty string');
  if (input.length > DOC_FILE_LIMITS.path) return diagnostic('input.invalid', path, `must be at most ${DOC_FILE_LIMITS.path} characters`);
  if (input.includes('\0')) return diagnostic('input.invalid', path, 'must not contain NUL characters');
  return null;
}

// Resolves one input to real absolute file paths under the real root.
async function resolveInput(root, realRoot, input, index, { optional }) {
  const inputIssue = checkInputPath(input, index);
  if (inputIssue) return { diagnostics: [inputIssue], files: [] };

  // The real path decides containment, so a symlink cannot lead outside the
  // root; the lexical check only words the error for paths that do not exist.
  const lexical = resolve(root, input);
  const real = await realpathOrNull(lexical);
  if (real === null) {
    // The working directory may be reported through a symlinked prefix
    // (for example /var and /private/var), so either spelling of the root counts.
    if (!isInside(resolve(root), lexical) && !isInside(realRoot, lexical)) {
      return { diagnostics: [diagnostic('docs.outside_root', input, 'path must be inside the project root')], files: [] };
    }
    return optional
      ? { diagnostics: [], files: [] }
      : { diagnostics: [diagnostic('docs.missing', input, 'path does not exist')], files: [] };
  }
  if (!isInside(realRoot, real)) {
    return { diagnostics: [diagnostic('docs.outside_root', input, 'path resolves outside the project root')], files: [] };
  }

  const info = await stat(real);
  if (info.isDirectory()) {
    const files = [];
    await walkDocDirectory(real, files);
    return { diagnostics: [], files };
  }
  if (!info.isFile()) return { diagnostics: [diagnostic('docs.not_a_file', input, 'path is not a regular file')], files: [] };
  if (!DOC_FILE_EXTENSIONS.includes(extname(real).toLowerCase())) {
    return {
      diagnostics: [diagnostic('docs.extension', input, `only ${DOC_FILE_EXTENSIONS.join(', ')} docs are accepted`)],
      files: [],
    };
  }
  return { diagnostics: [], files: [real] };
}

// Returns `{ ok: true, docs: [{ path, absolute, contents }] }` sorted by path
// (posix, relative to the root), or `{ ok: false, diagnostics }`. With no
// inputs and `useDefaults`, missing default paths are skipped silently.
export async function loadProjectDocs(root, inputs = [], { useDefaults = true } = {}) {
  if (!Array.isArray(inputs) || inputs.length > DOC_FILE_LIMITS.paths) {
    return { ok: false, diagnostics: [diagnostic('input.invalid', 'paths', `must be an array of at most ${DOC_FILE_LIMITS.paths} paths`)] };
  }

  const realRoot = await realpathOrNull(resolve(root));
  if (realRoot === null) return { ok: false, diagnostics: [diagnostic('docs.missing', String(root), 'project root does not exist')] };

  const optional = inputs.length === 0;
  const requested = optional && useDefaults ? DEFAULT_DOC_PATHS : inputs;
  const diagnostics = [];
  const absolutes = new Set();
  for (const [index, input] of requested.entries()) {
    const result = await resolveInput(root, realRoot, input, index, { optional });
    diagnostics.push(...result.diagnostics);
    result.files.forEach((file) => absolutes.add(file));
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics };
  if (absolutes.size > DOC_FILE_LIMITS.files) {
    return { ok: false, diagnostics: [diagnostic('docs.too_many', 'paths', `at most ${DOC_FILE_LIMITS.files} doc files can be checked at once`)] };
  }

  const docs = [];
  for (const absolute of absolutes) {
    const path = toPosix(relative(realRoot, absolute));
    const info = await stat(absolute);
    if (info.size > DOC_FILE_LIMITS.bytes) {
      diagnostics.push(diagnostic('docs.too_large', path, `doc files must be at most ${DOC_FILE_LIMITS.bytes} bytes`));
      continue;
    }
    docs.push({ path, absolute, contents: await readFile(absolute, 'utf8') });
  }
  if (diagnostics.length > 0) return { ok: false, diagnostics };

  // Code-point order, so the result does not depend on the locale.
  docs.sort((left, right) => (left.path < right.path ? -1 : Number(left.path > right.path)));
  return { ok: true, docs };
}
