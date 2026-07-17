import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parsePs, scanProcesses } from '../scanners/processes.mjs';
import { scanDisk } from '../scanners/disk.mjs';

const exec = promisify(execFile);

export async function reapOrphans(pids, { platform = process.platform, run = exec, signal = process.kill, self = process.pid } = {}) {
  if (!Array.isArray(pids) || pids.length > 32 || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647)) {
    throw Object.assign(new Error('需要最多 32 个有效 PID'), { status: 400 });
  }
  const results = [];
  let estimatedSignaledRssMiB = 0;
  async function inspect(pid) {
    const { stdout } = await run('/bin/ps', ['-ww', '-p', String(pid), '-o', 'pid=,ppid=,rss=,lstart=,command='], {
      timeout: 1000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+([^\r\n]+)\s*$/.exec(stdout);
    if (!row || Number(row[1]) !== pid) return { reason: 'not-found' };
    const [, , ppid, rss, start, command] = row;
    if (Number(ppid) !== 1) return { reason: 'not-orphan' };
    if (!parsePs(`${pid} 1 ${rss} 00:00 ${command}`).orphans.length) return { reason: 'not-agent-process' };
    return { start, command, rss: Number(rss) };
  }
  for (const pid of new Set(pids)) {
    let reason;
    if (pid === self) reason = 'self';
    else if (!['darwin', 'linux'].includes(platform)) reason = 'unsupported-platform';
    else {
      try {
        const first = await inspect(pid);
        if (first.reason) reason = first.reason;
        else {
          const latest = await inspect(pid);
          reason = latest.reason;
          if (!reason && (latest.start !== first.start || latest.command !== first.command)) reason = 'process-changed';
          if (!reason) {
            signal(pid, 'SIGTERM');
            estimatedSignaledRssMiB += latest.rss / 1024;
          }
        }
      } catch { reason = 'verification-or-signal-failed'; }
    }
    results.push({ pid, signaled: !reason, ...(reason ? { reason } : {}) });
  }
  return { results, estimatedSignaledRssMiB, releasedMemoryMiB: null, processes: await scanProcesses({ platform, run }) };
}

const shellQuote = path => `'${path.replaceAll("'", "'\\''")}'`;
export async function previewDiskClean(options) {
  const report = await scanDisk(options);
  return { ...report, dryRun: true, staleDirectories: report.staleDirectories.map(item => ({ ...item,
    command: process.platform === 'win32' ? null : `rm -ri -- ${shellQuote(item.path)}` })) };
}
