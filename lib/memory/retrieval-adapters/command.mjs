// Runs a project-configured retrieval command: argv without a shell, JSON on
// stdin, one JSON object on stdout, bounded by a timeout and an output cap.
// The command is whatever the project put in policy.yaml; Mnema itself makes no
// network call here, and the command's stderr is never echoed. With
// `captureStderr` the first 8 KiB of stderr is attached to a failed run's error
// (`error.stderr`, with `error.exitCode`) so a caller can classify the failure
// (ai-health.mjs); it is never part of a message.
import { spawn } from 'node:child_process';

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

// `maxBytes` caps stdout (default MAX_OUTPUT_BYTES); `env` replaces the child
// environment when given.
const MAX_STDERR_BYTES = 8 * 1024;

export function runJsonCommand(argv, input, { cwd, timeoutMs, maxBytes = MAX_OUTPUT_BYTES, env, captureStderr = false } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', captureStderr ? 'pipe' : 'ignore'], shell: false, ...(env ? { env } : {}) });
    } catch (error) {
      finish(new Error(`could not start ${argv[0]}: ${error.message}`));
      return;
    }

    const chunks = [];
    let bytes = 0;
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`${argv[0]} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        child.kill('SIGTERM');
        finish(new Error(`${argv[0]} wrote more than ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    const errorChunks = [];
    let errorBytes = 0;
    // Drained either way, so a chatty command cannot block on a full pipe.
    child.stderr?.on('data', (chunk) => {
      if (errorBytes >= MAX_STDERR_BYTES) return;
      const kept = chunk.subarray(0, MAX_STDERR_BYTES - errorBytes);
      errorBytes += kept.length;
      errorChunks.push(kept);
    });
    child.on('error', (error) => finish(new Error(`could not run ${argv[0]}: ${error.code ?? error.message}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(Object.assign(new Error(`${argv[0]} exited with status ${code}`), { exitCode: code, stderr: Buffer.concat(errorChunks).toString('utf8') }));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('output is not a JSON object');
        finish(null, parsed);
      } catch (error) {
        finish(new Error(`${argv[0]} returned invalid JSON (${error.message})`));
      }
    });
    // A command that exits without reading stdin raises EPIPE; the close
    // handler reports the exit status instead.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
