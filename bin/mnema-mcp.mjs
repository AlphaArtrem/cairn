#!/usr/bin/env node
// Local stdio MCP server for project memory.
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. stdout carries only
// protocol messages; diagnostics go to stderr. Messages are handled one at a
// time, in order, so review writes never interleave.
//
// Project root: `--root <dir>`, else MNEMA_ROOT, else the working directory.
// It is fixed at startup; no tool argument can change it.
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { memoryPaths } from '../lib/memory/store.mjs';
import { JSON_RPC_ERRORS, createMcpHandler, errorResponse } from '../lib/memory/mcp-protocol.mjs';

// A single message larger than this is rejected rather than parsed.
const MAX_MESSAGE_BYTES = 1024 * 1024;
// How much of an oversized message is searched for its request id.
const ID_PREFIX_CHARS = 4096;

// The JSON-RPC id of an oversized message, read from a bounded prefix
// without parsing the message, so the client can match the error to its
// request. Clients write `id` before `params`; an `"id"` key found after
// `"params"` could belong to a tool argument, so it is not trusted. Returns
// null when no safe id is found.
function requestIdFromPrefix(line) {
  const prefix = line.slice(0, ID_PREFIX_CHARS);
  const match = /"id"\s*:\s*("(?:[^"\\]|\\.){0,256}"|-?\d{1,16})\s*[,}]/.exec(prefix);
  if (!match) return null;
  const params = prefix.indexOf('"params"');
  if (params !== -1 && params < match.index) return null;
  try {
    return JSON.parse(match[1]);
  } catch (error) {
    log(`mnema-mcp: unreadable id in an oversized message (${error.message})`);
    return null;
  }
}

function usage() {
  return [
    'Usage: mnema-mcp [--root <dir>]',
    '',
    'Serves project memory over MCP stdio. The root defaults to MNEMA_ROOT,',
    'then the current working directory. Run `mnema init` in the root first.',
  ].join('\n');
}

function parseServerArgs(argv) {
  let root = process.env.MNEMA_ROOT || process.cwd();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[++index];
      if (!value) throw new Error('--root requires a directory');
      root = value;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    throw new Error(`Unknown option: ${arg}`);
  }
  return { root: resolve(root) };
}

function log(message) {
  process.stderr.write(`${message}\n`);
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function warnIfUninitialized(root) {
  try {
    await stat(memoryPaths(root).events);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    log(`mnema-mcp: no project memory at ${memoryPaths(root).dir}; tools will report ledger.missing until mnema init runs.`);
  }
}

async function handleLine(handleMessage, line) {
  if (line.trim() === '') return;
  if (Buffer.byteLength(line, 'utf8') > MAX_MESSAGE_BYTES) {
    send(errorResponse(requestIdFromPrefix(line), JSON_RPC_ERRORS.invalidRequest, `Message exceeds ${MAX_MESSAGE_BYTES} bytes`));
    return;
  }

  let message;
  try {
    message = JSON.parse(line);
  } catch (error) {
    send(errorResponse(null, JSON_RPC_ERRORS.parseError, `Parse error: ${error.message}`));
    return;
  }

  const response = await handleMessage(message);
  if (response) send(response);
}

async function main() {
  const options = parseServerArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  await warnIfUninitialized(options.root);
  const handleMessage = createMcpHandler({ root: options.root, log });
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

  // Serialize handling: each line waits for the previous one to finish.
  let queue = Promise.resolve();
  lines.on('line', (line) => {
    queue = queue
      .then(() => handleLine(handleMessage, line))
      .catch((error) => log(`mnema-mcp: failed to handle message: ${error.stack ?? error.message}`));
  });
  // When stdin closes the process exits on its own once the queue drains and
  // stdout flushes; calling process.exit here could drop buffered responses.
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${error.message}\n\n${usage()}\n`);
  process.exit(1);
}
