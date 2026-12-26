import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { scanContext } from './scanners/context.mjs';
import { scanCollisions } from './scanners/collisions.mjs';
import { scanProcesses } from './scanners/processes.mjs';
import { probeMcp } from './scanners/mcp-probe.mjs';
import { scanDisk } from './scanners/disk.mjs';

export async function scan(workspace, { home, probe = false, confirmProbe, probeKey } = {}) {
  const candidates = [];
  const onStdio = (server, config) => {
    // Bind dashboard confirmation to the full entry without exposing arguments or environment values.
    if (probeKey) server.probeId = createHmac('sha256', probeKey).update(JSON.stringify([server, config])).digest('base64url');
    if (probe) candidates.push([server, config]);
  };
  const [context, processes, disk] = await Promise.all([scanContext({ workspace, home, onStdio }), scanProcesses(), scanDisk({ workspace, home })]);
  if (probe && (!confirmProbe || await confirmProbe(candidates.map(([server]) => server)))) {
    await probeMcp(candidates, workspace);
  }
  const collisions = scanCollisions(context.skills);
  return { version: '0.1.0', workspace, context, collisions, processes, disk };
}

// Keep paths and configuration labels on a single terminal line.
const printable = text => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�');
const tools = { claude: 'Claude Code', cursor: 'Cursor', codex: 'Codex', agents: 'Shared' };

export function formatSummary({ context, collisions, processes, disk }, color = false) {
  const paint = (code, text) => color ? `\x1b[${code}m${text}\x1b[0m` : text;
  const lines = [paint('1;36', 'agent-xray v0.1.0 · Local scan')];
  const row = (label, value) => lines.push(`${label.padEnd(20)} ${value}`);
  const invalid = context.skills.filter(s => ['invalid-frontmatter', 'missing-name-or-description'].includes(s.reason));
  const issues = [...context.warnings, ...invalid];
  const status = issues.length ? paint('1;33', 'Check incomplete') :
    context.files.length ? 'Scan complete' : 'No supported configuration found';
  row('Configuration', `${status} · Files ${context.files.length} · Skills ${context.skills.length} · MCP servers ${context.mcpServers.length}`);
  for (const issue of issues) lines.push(`  ${issue.code ?? issue.reason} · ${issue.name ? printable(issue.name) + ' · ' : ''}${printable(issue.path)}`);
  for (const rule of context.ruleDuplicates.filter(r => r.repeated)) {
    row('Repeated rules', `${rule.repeated}/${rule.paragraphs} paragraphs · ${printable(rule.path)} ↔ ${rule.globalPaths.map(printable).join(', ')}`);
  }
  const exact = collisions.duplicates.filter(pair => pair.sameContent).length;
  if (context.skills.length > 1) row('Skill pairs', `${exact} identical · ${collisions.duplicates.length - exact} same name · ${collisions.overlaps.length} similar descriptions`);
  const estimates = context.estimates.filter(e => e.ruleTokens || e.skillTokens || e.mcpTokens);
  if (estimates.length) lines.push('', paint('1;36', 'Estimated tokens by source'));
  for (const { tool, ruleTokens, skillTokens, mcpTokens } of estimates) {
    row(tools[tool], `rules ~${ruleTokens} · skill metadata ~${skillTokens} · MCP static ~${mcpTokens}`);
  }
  lines.push('');
  for (const { name, probe } of context.mcpServers) {
    if (!probe) continue;
    const detail = probe.status === 'ok' ? `${probe.toolCount} tools · ${probe.schemaBytes} bytes · ~${probe.schemaTokens} tokens` : probe.status;
    row('MCP catalog', `${printable(name)} · ${detail}`);
  }
  const { parentIsInit, otherMatches, notice } = processes;
  row('Process matches', notice ?? `${parentIsInit.length} with PPID 1 · ${otherMatches.length} other`);
  row('Directory mtime >14d', `${disk.count} · ${(disk.totalBytes / 1048576).toFixed(2)} MiB${disk.partial ? ' (partial)' : ''}`);
  return lines.join('\n');
}

async function askToProbe(servers, stderr) {
  if (!servers.length) { stderr.write('No supported local MCP commands found.\n'); return false; }
  stderr.write('The following MCP programs will run with your permissions and may access the network.\n');
  for (const { name, scope, probeCommand, path } of servers) {
    stderr.write(`  ${printable(name)} · ${scope} · ${printable(probeCommand)} · ${printable(path)}\n`);
  }
  const prompt = createInterface({ input: process.stdin, output: stderr });
  try { return /^y(es)?$/i.test((await prompt.question('Run these commands in this workspace? [y/N] ')).trim()); }
  finally { prompt.close(); }
}

const usage = `Usage: agent-xray [workspaceDir] [--no-open] [--port PORT] [--allow-changes]
       agent-xray [workspaceDir] (--summary | --json) [--probe-mcp]

  Default          Open the read-only dashboard for this workspace and personal settings.
  --allow-changes  Enable dashboard actions to edit settings, restore backups or run MCP
                   programs. The dashboard asks for confirmation before each action.
  --summary        Print a text report.
  --json           Print a JSON report with local paths and skill metadata.
  --probe-mcp      Confirm local MCP commands before running them. They may access the network.
                   Requires --summary or --json and an interactive terminal.
  --no-open        Print the private dashboard URL without opening a browser.
  --port PORT      Set the starting dashboard port (default 4747).`;

export async function main(args = process.argv.slice(2), stdout = process.stdout, stderr = process.stderr) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true,
      options: { summary: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        'no-open': { type: 'boolean' }, port: { type: 'string' }, 'probe-mcp': { type: 'boolean' }, 'allow-changes': { type: 'boolean' } } });
    if (values.help) { stdout.write(`${usage}\n`); return 0; }
    if (positionals.length > 1 || values.summary && values.json) throw new Error('Expected one workspace and at most one output mode. See --help.');
    const workspace = resolve(positionals[0] ?? '.');
    if (!(await stat(workspace)).isDirectory()) throw new Error('Expected a workspace directory');
    if (!values.summary && !values.json) {
      if (values['probe-mcp']) throw new Error('--probe-mcp requires --summary or --json');
      if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535)) throw new Error('Invalid port');
      const { startServer } = await import('./server.mjs');
      const { origin, sessionToken } = await startServer({ workspace, allowChanges: values['allow-changes'],
        port: values.port === undefined ? undefined : Number(values.port) });
      const url = `${origin}/#token=${sessionToken}`;
      stdout.write(`agent-xray Dashboard: ${url}\n`);
      if (!values['no-open']) {
        const command = { darwin: '/usr/bin/open', linux: 'xdg-open', win32: 'explorer.exe' }[process.platform];
        if (command) execFile(command, [url], { timeout: 5000, windowsHide: true }, error => {
          if (error && !(process.platform === 'win32' && error.code === 1)) stderr.write('Could not open a browser. Open the URL above manually.\n');
        });
        else stderr.write('Open the URL above manually.\n');
      }
      return 0;
    }
    if (values.port !== undefined || values['no-open'] || values['allow-changes']) throw new Error('--port, --no-open and --allow-changes only apply to the dashboard');
    const probe = values['probe-mcp'];
    if (probe && (!process.stdin.isTTY || !stderr.isTTY)) throw new Error('--probe-mcp requires an interactive terminal');
    const report = await scan(workspace, { probe, confirmProbe: servers => askToProbe(servers, stderr) });
    stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatSummary(report, stdout.isTTY && !Object.hasOwn(process.env, 'NO_COLOR'))}\n`);
    return 0;
  } catch (error) {
    stderr.write(`agent-xray: ${printable(error.message)}\n`);
    return 1;
  }
}
