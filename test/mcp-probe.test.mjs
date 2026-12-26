import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { scan } from '../src/cli.mjs';
import { probeMcp } from '../src/scanners/mcp-probe.mjs';

const supported = ['darwin', 'linux'].includes(process.platform);
const fixture = `
const readline = require('node:readline');
let ready = false;
readline.createInterface({ input: process.stdin }).on('line', line => {
  const req = JSON.parse(line);
  const send = result => console.log(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }));
  if (req.method === 'initialize') send({ protocolVersion: '2025-11-25', capabilities: { tools: {} } });
  if (req.method === 'notifications/initialized') ready = true;
  if (req.method === 'tools/list' && ready) {
    const second = req.params.cursor === 'next';
    send({ tools: [{ name: second ? 'second' : 'first', inputSchema: { type: 'object' } }], ...(second ? {} : { nextCursor: 'next' }) });
  }
});`;

test('optional probe reads paginated stdio catalog without exposing raw config', { skip: !supported }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'xray-probe-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const home = join(workspace, 'home');
  await mkdir(home);
  await writeFile(join(workspace, '.mcp.json'), JSON.stringify({ mcpServers: {
    local: { command: process.execPath, args: ['-e', fixture], env: { SECRET: 'do-not-report-me' } },
    disabled: { enabled: false, command: process.execPath },
    remote: { url: 'https://example.invalid' },
  } }));
  const plain = await scan(workspace, { home });
  assert.ok(plain.context.mcpServers.every(server => !server.probe));
  assert.equal(plain.context.mcpServers.find(s => s.name === 'local').probeCommand, basename(process.execPath));
  const cancelled = await scan(workspace, { home, probe: true, confirmProbe: servers => {
    assert.deepEqual(servers.map(s => s.name), ['local']);
    assert.doesNotMatch(JSON.stringify(servers), /do-not-report-me|inputSchema/);
    return false;
  } });
  assert.deepEqual(cancelled.context, plain.context);
  const live = await scan(workspace, { home, probe: true });
  assert.equal(live.context.mcpServers.length, 2);
  const local = live.context.mcpServers.find(server => server.name === 'local');
  assert.equal(local.probe.status, 'ok');
  assert.equal(local.probe.toolCount, 2);
  assert.equal(local.probe.precision, 'estimated');
  assert.equal(local.probe.schemaSource, 'live');
  assert.ok(local.probe.schemaBytes > 0);
  assert.equal(local.baselineTokens, plain.context.mcpServers.find(s => s.name === 'local').baselineTokens);
  assert.deepEqual(live.context.estimates, plain.context.estimates);
  assert.equal(live.context.mcpServers.find(server => server.name === 'remote').probe, undefined);
  assert.doesNotMatch(JSON.stringify(live), /do-not-report-me|inputSchema/);
});

test('a hung probe times out and retains the static baseline', { skip: !supported, timeout: 5000 }, async () => {
  const server = { baselineTokens: 80 };
  await probeMcp([[server, { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }]], process.cwd());
  assert.equal(server.probe.status, 'timeout');
  assert.equal(server.baselineTokens, 80);
});
