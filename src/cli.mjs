import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scanContext } from './scanners/context.mjs';
import { scanCollisions } from './scanners/collisions.mjs';
import { scanProcesses } from './scanners/processes.mjs';
import { probeMcp } from './scanners/mcp-probe.mjs';
import { scanDisk } from './scanners/disk.mjs';

export function projectDiet(context, collisions, processes) {
  // A ps snapshot cannot establish per-server usage or tool-schema size.
  // Orphans are not proof that any configured server can be disabled.
  const candidates = context.mcpServers.filter(server => server.baselineTokens >= 128);
  const skillByPath = new Map(context.skills.map(skill => [skill.path, skill]));
  const removed = new Set(collisions.redundantPaths);
  for (const { paths: [a, b] } of collisions.overlaps) {
    if (removed.has(a) || removed.has(b)) continue;
    removed.add(skillByPath.get(a).residentTokens >= skillByPath.get(b).residentTokens ? a : b);
  }
  const skillTokens = [...removed].reduce((n, path) => n + skillByPath.get(path).residentTokens, 0);
  const mcpTokens = candidates.reduce((n, server) => n + server.baselineTokens, 0);
  const savedTokens = skillTokens + mcpTokens;
  return { precision: 'estimated', savedTokens, percent: context.turn0Tokens ? 100 * savedTokens / context.turn0Tokens : 0,
    skillTokens, mcpTokens, skillPaths: [...removed], mcpCandidates: candidates, orphanProcesses: processes.orphans.length,
    note: '跨工具合计的候选情景，需人工确认；进程快照不能确定 MCP 闲置情况，静态基线不含工具 schema。' };
}

export async function scan(workspace, { home, probe = false } = {}) {
  const candidates = [];
  const onStdio = probe ? (server, config) => candidates.push([server, config]) : undefined;
  const [context, processes, disk] = await Promise.all([scanContext({ workspace, home, onStdio }), scanProcesses(), scanDisk({ workspace, home })]);
  if (probe) {
    const baseline = candidates.reduce((n, [server]) => n + server.baselineTokens, 0);
    await probeMcp(candidates, workspace);
    context.turn0Tokens += candidates.reduce((n, [server]) => n + server.baselineTokens, 0) - baseline;
  }
  const collisions = scanCollisions(context.skills);
  return { version: '0.1.0', workspace, context, collisions, processes, disk, diet: projectDiet(context, collisions, processes) };
}

export function formatSummary({ context, collisions, processes, disk, diet }, color = false) {
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const rss = rows => `${rows.reduce((n, p) => n + p.rssMiB, 0).toFixed(1)} MiB RSS`;
  const rows = [
    ['Turn-0 tokens', `~${context.turn0Tokens} (estimated)`],
    ['Config files', `${context.files.length} scanned / ${context.warnings.length} warnings`],
    ['Skills', `${context.skills.length} found / ${context.skills.filter(s => s.ineligible).length} ineligible`],
    ['Rule duplicates', `${context.ruleDuplicates.filter(rule => rule.repeated).length} matching files`],
    ['MCP servers', `${context.mcpServers.length} statically enabled${context.mcpServers.some(s => s.probe) ? ` / ${context.mcpServers.filter(s => s.probe?.status === 'ok').length} live catalogs` : ''}`],
    ['Skill collisions', `${collisions.duplicates.length} duplicate pairs / ${collisions.overlaps.length} overlap warnings`],
    ['Orphan processes', `${processes.orphans.length} / ${rss(processes.orphans)}`],
    ['Active processes', `${processes.active.length} / ${rss(processes.active)}`],
    ['Stale directories', `${disk.count} / ${(disk.totalBytes / 1048576).toFixed(2)} MiB / ${disk.durationMs} ms${disk.partial ? ' (partial)' : ''}`],
    ['Diet projection', `~${diet.savedTokens} tokens (${diet.percent.toFixed(1)}%, estimated)`],
  ];
  return [paint('1;36', 'agent-xray v0.1.0 · Local scan'), ...rows.map(([label, value]) =>
    `${label.padEnd(20)} ${paint(label === 'Diet projection' ? '1;32' : '36', value)}`),
  ...(processes.notice ? [processes.notice] : [])].join('\n');
}

const usage = '用法：agent-xray [workspaceDir] [--summary | --json | [--no-open] [--port PORT]] [--probe-mcp]';
export async function main(args = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { summary: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }, 'no-open': { type: 'boolean' }, port: { type: 'string' }, 'probe-mcp': { type: 'boolean' } } });
    if (values.help) { stdout.write(`${usage}\n`); return 0; }
    if (positionals.length > 1 || values.summary && values.json) throw new Error(usage);
    const workspace = resolve(positionals[0] ?? '.');
    if (!(await stat(workspace)).isDirectory()) throw new Error('workspaceDir 必须为目录');
    if (!values.summary && !values.json) {
      if (values.port !== undefined && !/^\d+$/.test(values.port)) throw new Error('无效端口');
      const { startServer } = await import('./server.mjs');
      const { origin, sessionToken } = await startServer({ workspace, initialProbe: values['probe-mcp'], port: values.port === undefined ? undefined : Number(values.port) });
      const url = `${origin}/#token=${sessionToken}`;
      stdout.write(`agent-xray Dashboard: ${url}\n`);
      if (!values['no-open']) {
        const command = { darwin: '/usr/bin/open', linux: 'xdg-open', win32: 'explorer.exe' }[process.platform];
        if (command) execFile(command, [url], { timeout: 5000, windowsHide: true }, error => {
          if (error && !(process.platform === 'win32' && error.code === 1)) stderr.write('无法自动打开浏览器，请手动打开上方地址。\n');
        });
        else stderr.write('请手动打开上方地址。\n');
      }
      return 0;
    }
    if (values.port !== undefined || values['no-open']) throw new Error(usage);
    const report = await scan(workspace, { probe: values['probe-mcp'] });
    stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatSummary(report, stdout.isTTY && !Object.hasOwn(process.env, 'NO_COLOR'))}\n`);
    return 0;
  } catch (error) {
    stderr.write(`agent-xray: ${error.message}\n`);
    return 1;
  }
}
