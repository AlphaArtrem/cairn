// File write primitives shared by every memory writer.
//
// - atomicWriteFile: whole-file replacement through a uniquely named temp file
//   and a rename, so a reader sees the old or the new file, never a mix, and
//   two writers never share a temp file. `fsync` (default on) flushes the temp
//   file before the rename.
// - appendDurably: one append of a whole line batch through a single write
//   call on an O_APPEND handle, then fsync. A crash can leave at most a
//   truncated last line, which self-repair quarantines (write-layer.mjs).
//
// Temp files carry TEMP_MARKER in their name so self-repair can recognize
// orphans a crashed writer left behind.
import { randomBytes } from 'node:crypto';
import { chmod, open, rename, rm } from 'node:fs/promises';

export const TEMP_MARKER = '.mnema-tmp-';

export function tempPathFor(path) {
  return `${path}${TEMP_MARKER}${process.pid}-${randomBytes(4).toString('hex')}`;
}

// Writes `contents` to a new file (exclusive create by default) and fsyncs it.
export async function writeFileDurably(path, contents, { flag = 'wx', mode, fsync = true } = {}) {
  const handle = await open(path, flag, mode);
  try {
    await handle.writeFile(contents, typeof contents === 'string' ? 'utf8' : undefined);
    if (fsync) await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function atomicWriteFile(path, contents, { mode, fsync = true } = {}) {
  const tempPath = tempPathFor(path);
  try {
    await writeFileDurably(tempPath, contents, { fsync });
    if (mode !== undefined) await chmod(tempPath, mode);
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}

// Appends `text` with one write call (looping only on a short write, which
// local file systems do not produce for regular files) and fsyncs.
export async function appendDurably(path, text, { fsync = true } = {}) {
  if (text.length === 0) return;
  const buffer = Buffer.from(text, 'utf8');
  const handle = await open(path, 'a');
  try {
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
      offset += bytesWritten;
    }
    if (fsync) await handle.sync();
  } finally {
    await handle.close();
  }
}

// Flushes a directory entry change (a rename or create). Some platforms do not
// allow opening or syncing a directory; the data files are already synced, so
// that is reported to the caller as false rather than thrown.
export async function fsyncDirectory(dir) {
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
    return true;
  } catch (error) {
    if (['EISDIR', 'EPERM', 'EINVAL', 'EACCES', 'ENOTSUP', 'EBADF'].includes(error.code)) return false;
    throw error;
  } finally {
    await handle?.close();
  }
}
