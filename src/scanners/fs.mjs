import { lstat, opendir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export const missing = error => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code);
const excluded = new Set(['.git', 'node_modules', 'worktrees', 'projects']);

export async function* filesUnder(root, depth = 12) {
  let dir;
  try {
    if (!(await lstat(root)).isDirectory()) return;
    dir = await opendir(root);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  for await (const entry of dir) {
    const path = join(root, entry.name);
    if (entry.isFile()) yield path;
    else if (entry.isDirectory() && depth > 0 && !excluded.has(entry.name)) {
      yield* filesUnder(path, depth - 1);
    }
  }
}

export async function readConfig(path) {
  const limit = 2 * 1024 * 1024;
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) return null;
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > limit || offset > stat.size || buffer.subarray(0, offset).includes(0)) return null;
    return buffer.toString('utf8', 0, offset).replace(/^﻿/, '');
  } finally {
    await handle.close();
  }
}
