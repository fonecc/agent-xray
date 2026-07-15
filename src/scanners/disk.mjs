import { lstat, opendir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { missing } from './fs.mjs';

const day = 86400000;

export async function scanDisk({ home = homedir(), workspace = process.cwd(), now = Date.now(),
  timeoutMs = 850, maxDepth = 24, maxEntries = 20000 } = {}) {
  const start = performance.now();
  const deadline = start + Math.min(900, timeoutMs);
  const roots = [...new Set([
    join(workspace, '.claude/worktrees'), join(home, '.claude/worktrees'),
    join(home, '.claude/projects'), join(home, '.claude/cache'),
    join(home, '.codex/worktrees'), join(home, '.gemini/tmp'),
  ])];
  const result = { staleDirectories: [], count: 0, totalBytes: 0, partial: false, timedOut: false, warnings: [] };
  let visited = 0;
  let expired = false;
  const budget = () => {
    if ((expired ||= performance.now() >= deadline) || visited >= maxEntries) {
      result.partial = true;
      return false;
    }
    visited++;
    return true;
  };
  async function size(path, depth) {
    if (!budget()) return null;
    const stat = await lstat(path);
    if (stat.isFile()) return stat.size;
    if (!stat.isDirectory()) return 0;
    let bytes = 0;
    for await (const entry of await opendir(path)) {
      if (depth === 0) { result.partial = true; return null; }
      const child = await size(join(path, entry.name), depth - 1);
      if (child === null) return null;
      bytes += child;
    }
    return bytes;
  }
  const work = async () => {
    for (const root of roots) {
      if (!budget()) return;
      try {
        if (!(await lstat(root)).isDirectory()) continue;
        for await (const entry of await opendir(root)) {
          if (!budget()) return;
          if (!entry.isDirectory()) continue;
          const path = join(root, entry.name);
          try {
            const stat = await lstat(path);
            if (!stat.isDirectory() || now - stat.mtimeMs <= 14 * day) continue;
            const bytes = await size(path, maxDepth);
            if (bytes !== null && !expired && performance.now() < deadline) {
              result.staleDirectories.push({ path, bytes, modifiedAt: stat.mtime.toISOString() });
            }
          } catch (error) {
            result.partial = true;
            if (!missing(error)) result.warnings.push({ path, code: error.code ?? 'READ_ERROR' });
          }
        }
      } catch (error) {
        if (!missing(error)) {
          result.partial = true;
          result.warnings.push({ path: root, code: error.code ?? 'READ_ERROR' });
        }
      }
    }
  };
  let timer;
  try {
    await Promise.race([work(), new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(); }, Math.max(0, deadline - performance.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
  const staleDirectories = [...result.staleDirectories].sort((a, b) => a.path.localeCompare(b.path));
  const timedOut = expired || performance.now() >= deadline;
  return { ...result, staleDirectories, warnings: [...result.warnings], timedOut,
    partial: result.partial || timedOut, count: staleDirectories.length,
    totalBytes: staleDirectories.reduce((n, entry) => n + entry.bytes, 0),
    durationMs: Math.round(performance.now() - start) };
}
