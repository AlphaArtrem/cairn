// Cross-process advisory locks with no dependencies.
//
// A lock is a file created with exclusive create (`open(path, 'wx')`) that
// holds its owner as one JSON line: pid, host, start time, a random token, and
// a purpose. While held, a heartbeat touches the file's mtime, so a live
// holder never looks stale however long it runs.
//
// A lock is stale when its holder is gone: the recorded pid is dead on this
// host, or the heartbeat is older than `staleMs` (a holder on another host, a
// reused pid, or a frozen process). A stale lock is broken only under a small
// guard file (`<lock>.break`, itself exclusive create), after re-reading the
// lock and confirming it is still the same stale owner, so two waiters cannot
// both break it and then both hold it.
//
// Waiting is bounded: exponential backoff with jitter until `waitMs`, then the
// caller gets null (acquireFileLock) or a LockTimeoutError (withFileLock).
// Release happens in `finally` and removes the file only when it still holds
// this owner's token.
//
// Locks are re-entrant within one async call chain (AsyncLocalStorage): a
// function that holds a lock can call another that takes the same lock. Two
// independent call chains in one process still exclude each other, because the
// second one sees the file and waits like any other process.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { mkdir, open, readFile, rm, stat, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';

export const LOCK_DEFAULTS = Object.freeze({
  waitMs: 30_000,
  staleMs: 30_000,
  heartbeatMs: 5_000,
  minBackoffMs: 5,
  maxBackoffMs: 200,
  // An owner line not yet written (the creator was between create and write)
  // is given this long before the file counts as abandoned.
  emptyGraceMs: 2_000,
  breakGuardStaleMs: 10_000,
});

const LOCK_SCHEMA = 'mnema.lock.v1';
const heldLocks = new AsyncLocalStorage();

export class LockTimeoutError extends Error {
  constructor(path, owner, waitMs) {
    const holder = owner?.pid ? ` (held by pid ${owner.pid} on ${owner.host ?? 'unknown host'} since ${owner.started_at ?? 'unknown'})` : '';
    super(`project memory is busy: could not take ${path} within ${waitMs} ms${holder}; retry, or remove the file if no mnema process is running`);
    this.name = 'LockTimeoutError';
    this.code = 'ELOCKTIMEOUT';
    this.path = path;
    this.owner = owner ?? null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pidIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    if (error.code === 'EPERM') return true;
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

// The lock file's owner and stat, or null when there is no lock file.
export async function inspectLock(path) {
  let info;
  let text;
  try {
    info = await stat(path);
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let owner = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string') owner = parsed;
  } catch {
    // An empty or partial owner line: the creator crashed or is mid-write.
    // lockStaleReason decides with the grace period.
    owner = null;
  }
  return { owner, mtimeMs: info.mtimeMs, ino: info.ino };
}

// Why a lock is stale, or null when it is live.
export function lockStaleReason(lock, { staleMs = LOCK_DEFAULTS.staleMs, emptyGraceMs = LOCK_DEFAULTS.emptyGraceMs, now = Date.now(), host = hostname() } = {}) {
  const age = now - lock.mtimeMs;
  if (!lock.owner) return age > emptyGraceMs ? `unreadable owner, ${Math.round(age)} ms old` : null;
  if (lock.owner.host === host && !pidIsAlive(lock.owner.pid)) return `holder pid ${lock.owner.pid} is not running`;
  if (age > staleMs) return `no heartbeat for ${Math.round(age)} ms`;
  return null;
}

function sameLock(left, right) {
  if (left.owner && right.owner) return left.owner.token === right.owner.token;
  return !left.owner && !right.owner && left.ino === right.ino;
}

// Removes `observed` if it is still the lock at `path` and still stale.
// Returns true when the lock was removed or had already gone.
async function breakStaleLock(path, observed, options) {
  const guard = `${path}.break`;
  let handle;
  try {
    handle = await open(guard, 'wx');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Another waiter is breaking it. A guard left by a crashed breaker is
    // removed once it is old; the next attempt then takes the guard.
    const info = await stat(guard).catch((statError) => {
      if (statError.code === 'ENOENT') return null;
      throw statError;
    });
    if (info && Date.now() - info.mtimeMs > options.breakGuardStaleMs) await rm(guard, { force: true });
    return false;
  }
  try {
    const current = await inspectLock(path);
    if (current === null) return true;
    if (!sameLock(current, observed) || !lockStaleReason(current, options)) return false;
    await rm(path, { force: true });
    return true;
  } finally {
    await handle.close();
    await rm(guard, { force: true });
  }
}

async function writeOwner(path, owner) {
  const handle = await open(path, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(owner)}\n`, 'utf8');
  } catch (error) {
    await handle.close();
    await rm(path, { force: true });
    throw error;
  }
  await handle.close();
}

function startHeartbeat(path, owner, heartbeatMs) {
  const timer = setInterval(() => {
    inspectLock(path)
      .then((current) => {
        if (current?.owner?.token !== owner.token) return undefined;
        const now = new Date();
        return utimes(path, now, now);
      })
      .catch((error) => {
        // The lock was released between the check and the touch.
        if (error.code === 'ENOENT') return;
        // A failed heartbeat only makes the lock look older; the holder keeps
        // running and release still checks the token. Report it once per tick.
        process.emitWarning(`mnema lock heartbeat failed for ${path}: ${error.message}`);
      });
  }, heartbeatMs);
  timer.unref();
  return timer;
}

// Takes the lock at `path`. Returns a held lock ({ path, owner, release }) or
// null when it could not be taken within `waitMs`. `purpose` is recorded for
// diagnostics only.
export async function acquireFileLock(path, options = {}) {
  const settings = { ...LOCK_DEFAULTS, ...options };
  const deadline = Date.now() + settings.waitMs;
  await mkdir(dirname(path), { recursive: true });
  const owner = {
    schema: LOCK_SCHEMA,
    pid: process.pid,
    host: hostname(),
    started_at: new Date().toISOString(),
    token: randomBytes(12).toString('hex'),
    purpose: settings.purpose ?? null,
  };
  let delay = settings.minBackoffMs;
  for (;;) {
    try {
      await writeOwner(path, owner);
      const timer = startHeartbeat(path, owner, settings.heartbeatMs);
      let released = false;
      return {
        path,
        owner,
        async release() {
          if (released) return true;
          released = true;
          clearInterval(timer);
          const current = await inspectLock(path);
          // Only our own lock is removed; if it was broken as stale and taken
          // over, the new holder's file stays.
          if (current?.owner?.token !== owner.token) return false;
          await rm(path, { force: true });
          return true;
        },
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }

    const current = await inspectLock(path);
    if (current === null) continue;
    if (lockStaleReason(current, settings)) {
      if (await breakStaleLock(path, current, settings)) continue;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return null;
    const jitter = Math.random() * delay;
    await sleep(Math.min(remaining, delay + jitter));
    delay = Math.min(delay * 2, settings.maxBackoffMs);
  }
}

// True when the current async call chain holds the lock at `path`.
export function holdsLock(path) {
  return heldLocks.getStore()?.has(path) ?? false;
}

// Runs `fn` while holding the lock at `path`, re-entrantly. `onAcquire` runs
// inside the lock only when this call took it (not when re-entered). Throws
// LockTimeoutError when the lock cannot be taken within `waitMs`.
export async function withFileLock(path, fn, options = {}) {
  if (holdsLock(path)) return fn();
  const settings = { ...LOCK_DEFAULTS, ...options };
  const lock = await acquireFileLock(path, settings);
  if (!lock) {
    const current = await inspectLock(path);
    throw new LockTimeoutError(path, current?.owner ?? null, settings.waitMs);
  }
  const held = new Set(heldLocks.getStore() ?? []);
  held.add(path);
  try {
    return await heldLocks.run(held, async () => {
      if (options.onAcquire) await options.onAcquire();
      return fn();
    });
  } finally {
    await lock.release();
  }
}

// Run locks (`auto-review.lock`, `upkeep.lock`) only serialise whole runs of a
// background job; they never protect data (that is memory.lock, write-layer.mjs).
// A second run does not wait: it skips. The heartbeat keeps a long run (upkeep
// can take an hour) from ever looking stale, and the longer `staleMs` lets a
// holder whose event loop stalled for a while keep its lock; a dead pid on this
// host is still taken over at once.
export const RUN_LOCK_OPTIONS = Object.freeze({ waitMs: 0, staleMs: 120_000 });

// Takes the run lock at `path` without waiting. Returns the held lock, or null
// when a live run holds it.
export function acquireRunLock(path, purpose) {
  return acquireFileLock(path, { ...RUN_LOCK_OPTIONS, purpose });
}

// True when a live run holds the lock at `path` (a stale or absent lock is not
// held). Read-only: used by the checks that decide whether to start a run.
export async function runLockIsHeld(path) {
  const lock = await inspectLock(path);
  return lock !== null && lockStaleReason(lock, RUN_LOCK_OPTIONS) === null;
}
