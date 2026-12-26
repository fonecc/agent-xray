import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const agent = /(?:@modelcontextprotocol\b|\bmcp-server\b|\bmcp\b|\buvx\b|\bplaywright\b|\bchromium_headless_shell\b)/i;

export function parsePs(text) {
  const result = { parentIsInit: [], otherMatches: [] };
  for (const line of text.split('\n')) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:-]+)\s+(.+)$/.exec(line);
    if (!row) continue;
    const [, pid, ppid, rss, etime, command] = row;
    const match = agent.exec(command);
    if (!match || Number(ppid) < 1) continue;
    const [days, clock] = etime.includes('-') ? etime.split('-') : [0, etime];
    const seconds = clock.split(':').reduce((n, part) => n * 60 + Number(part), 0);
    // Keep only the matched marker: command arguments may contain credentials.
    result[Number(ppid) === 1 ? 'parentIsInit' : 'otherMatches'].push({
      pid: Number(pid), ppid: Number(ppid), rssKiB: Number(rss), rssMiB: Number(rss) / 1024,
      etime, elapsedSeconds: Number(days) * 86400 + seconds, marker: match[0].toLowerCase(),
    });
  }
  return result;
}

export async function scanProcesses({ platform = process.platform, run = exec } = {}) {
  const empty = { parentIsInit: [], otherMatches: [] };
  if (!['darwin', 'linux'].includes(platform)) return { ...empty, notice: 'Process scanning is unavailable on this platform' };
  try {
    const { stdout } = await run('/bin/ps', ['-eo', 'pid,ppid,rss,etime,command'], {
      timeout: 1000, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
    });
    return parsePs(stdout);
  } catch {
    return { ...empty, notice: 'Unable to read the process list' };
  }
}
