import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createActions } from '../src/actions/mute.mjs';
import { startServer } from '../src/server.mjs';
import { main } from '../src/cli.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agent-xray-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(home), mkdir(workspace)]);
  return { home, workspace };
}

const before = Buffer.from('\uFEFF{ "mcpServers": { "demo": { "command": "demo", "args": ["abc"], "env": {"KEY":"value"} } } }\r\n');

test('MCP 开关保留 env/args，按顺序字节级还原两次修改', async t => {
  const opts = await fixture(t);
  const actions = createActions(opts);
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const request = { path, kind: 'mcp', name: 'demo' };
  const backup = await actions.mute({ ...request, enabled: false });
  assert.equal(backup.sha256, createHash('sha256').update(before).digest('hex'));
  assert.deepEqual(await readFile(backup.backupPath), before);
  const muted = await readFile(path);
  const server = { command: 'demo', args: ['abc'], env: { KEY: 'value' } };
  assert.deepEqual(JSON.parse(muted)._agentXrayMutedMcpServers.demo, server);
  await actions.mute({ ...request, enabled: true });
  assert.deepEqual(JSON.parse(await readFile(path)).mcpServers.demo, server);
  assert.equal((await actions.listBackups()).length, 2);
  await actions.restoreLastBackup();
  assert.deepEqual(await readFile(path), muted);
  await actions.restoreLastBackup();
  assert.deepEqual(await readFile(path), before);
  assert.equal(await actions.restoreLastBackup(), null);
});

test('拒绝覆盖外部修改、白名单外文件、符号链接及无法无损重写的 JSON', async t => {
  const opts = await fixture(t);
  const actions = createActions(opts);
  const path = join(opts.workspace, '.mcp.json');
  const unrelated = join(opts.workspace, 'other.json');
  await writeFile(unrelated, before);
  const request = { path, kind: 'mcp', name: 'demo', enabled: false };
  await assert.rejects(actions.mute({ ...request, path: unrelated }), /unsupported/i);
  await assert.rejects(actions.mute({ ...request, path: join(opts.workspace, '.claude/settings.json') }), /unsupported/i);
  if (process.platform !== 'win32') {
    await symlink(unrelated, path);
    await assert.rejects(actions.mute(request));
    await rm(path);
  }
  await writeFile(path, '{"mcpServers":{"demo":{}},"x":9007199254740993}');
  await assert.rejects(actions.mute(request), /number/i);
  await writeFile(path, '{"mcpServers":{"demo":{}},"x":1,"x":2}');
  await assert.rejects(actions.mute(request), /duplicate key/i);
  await writeFile(path, before);
  await actions.mute(request);
  await writeFile(path, '{}');
  await assert.rejects(actions.restoreLastBackup(), /changed/i);
  assert.equal(await readFile(path, 'utf8'), '{}');
  assert.deepEqual(await readFile(unrelated), before);
});

test('重复 Skill 开关不覆盖目标并可无损还原', async t => {
  const opts = await fixture(t);
  const local = join(opts.workspace, '.agents/skills/demo');
  const global = join(opts.home, '.claude/skills/demo');
  await mkdir(local, { recursive: true });
  await mkdir(global, { recursive: true });
  const skill = '---\nname: demo\ndescription: example skill\n---\nbody\n';
  const path = join(local, 'SKILL.md');
  await writeFile(path, skill);
  await writeFile(join(global, 'SKILL.md'), skill);
  const actions = createActions(opts);
  const request = { kind: 'skill', path, enabled: false };
  await writeFile(`${path}.disabled`, 'existing');
  await assert.rejects(actions.mute(request), /already exists/i);
  assert.equal(await readFile(`${path}.disabled`, 'utf8'), 'existing');
  await rm(`${path}.disabled`);
  await actions.mute(request);
  assert.equal(await readFile(`${path}.disabled`, 'utf8'), skill);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await actions.mute({ ...request, enabled: true });
  await actions.restoreLastBackup();
  assert.equal(await readFile(`${path}.disabled`, 'utf8'), skill);
  await actions.restoreLastBackup();
  assert.equal(await readFile(path, 'utf8'), skill);
});

test('restore skips other workspaces, still includes global changes and rejects a stale backup id', async t => {
  const { home, workspace } = await fixture(t);
  const other = join(workspace, 'other');
  await mkdir(other);
  const a = createActions({ home, workspace });
  const b = createActions({ home, workspace: other });
  const local = join(workspace, '.mcp.json');
  const remote = join(other, '.mcp.json');
  const global = join(home, '.claude.json');
  const mute = async (actions, path) => {
    await writeFile(path, before);
    return actions.mute({ kind: 'mcp', name: 'demo', path, enabled: false });
  };
  const first = await mute(a, local);
  const second = await mute(b, remote);
  const otherContents = await readFile(remote);
  assert.equal((await a.restoreLastBackup(first.id)).id, first.id);
  assert.deepEqual(await readFile(local), before);
  assert.deepEqual(await readFile(remote), otherContents);
  assert.equal(await a.restoreLastBackup(), null);
  const shared = await mute(a, global);
  await assert.rejects(b.restoreLastBackup(second.id), { status: 409 });
  assert.equal((await b.restoreLastBackup(shared.id)).id, shared.id);
  assert.deepEqual(await readFile(global), before);
  assert.equal((await b.restoreLastBackup()).id, second.id);
  assert.deepEqual(await readFile(remote), before);
});

test('the dashboard opt-in cannot be combined with one-shot CLI reports', async () => {
  for (const mode of ['--summary', '--json']) {
    let message = '';
    const stream = { write: text => { message += text; } };
    assert.equal(await main([mode, '--allow-changes'], stream, stream), 1);
    assert.match(message, /--allow-changes.*dashboard/);
  }
});

test('default dashboard authenticates reports and refuses every action even with the token', async t => {
  const opts = await fixture(t);
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const { server, origin, sessionToken } = await startServer({ ...opts, port: 0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const headers = { 'X-Agent-Xray-Token': sessionToken };
  for (const invalid of [{}, { 'X-Agent-Xray-Token': 'wrong' }, { ...headers, Origin: 'http://example.invalid' }]) {
    const response = await fetch(`${origin}/api/scan`, { headers: invalid });
    assert.equal(response.status, 403);
    assert.ok(!(await response.text()).includes(opts.workspace));
  }
  const report = await (await fetch(`${origin}/api/scan`, { headers })).json();
  assert.equal(report.readOnly, true);
  assert.deepEqual(report.toggles, []);
  assert.equal(report.backup.latest, null);
  const [entry] = report.context.mcpServers;
  assert.equal(entry.probeId, undefined);
  if (['darwin', 'linux'].includes(process.platform)) assert.equal(entry.probeCommand, 'demo');
  for (const route of ['mute', 'restore', 'probe-mcp']) {
    const response = await fetch(`${origin}/api/${route}`, { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'mcp', path, name: 'demo', enabled: false }) });
    assert.equal(response.status, 403);
  }
  assert.deepEqual(await readFile(path), before);
});

test('回环 API 拒绝缺失/错误 Token、跨源和异常 Host，允许有效操作', async t => {
  const opts = await fixture(t);
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const servers = [{ path, name: 'demo', probeCommand: 'demo', probeId: 'first' }];
  const { server, origin, sessionToken } = await startServer({ ...opts, port: 0, allowChanges: true,
    scanWorkspace: async (_, { probe, confirmProbe }) => ({ approved: probe && confirmProbe(servers) }) });
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  assert.match(sessionToken, /^[a-f0-9]{48}$/);
  const post = (route, headers, payload) => fetch(`${origin}/api/${route}`, { method: 'POST',
    headers: { ...headers, ...(payload ? { 'Content-Type': 'application/json' } : {}) }, body: payload && JSON.stringify(payload) });
  for (const route of ['mute', 'restore', 'probe-mcp', 'unknown']) {
    assert.equal((await post(route)).status, 403);
    assert.equal((await post(route, { 'X-Agent-Xray-Token': 'wrong' })).status, 403);
  }
  const valid = { 'X-Agent-Xray-Token': sessionToken };
  assert.equal((await post('reap', valid, { pids: [] })).status, 404);
  assert.equal((await fetch(`${origin}/api/disk-preview`, { headers: valid })).status, 404);
  assert.equal((await fetch(`${origin}/api/scan`)).status, 403);
  assert.equal((await post('probe-mcp', valid, {})).status, 400);
  assert.equal((await post('probe-mcp', valid, { ids: ['changed'] })).status, 409);
  assert.equal((await post('probe-mcp', valid, { ids: ['first', 'first'] })).status, 409);
  assert.equal((await (await post('probe-mcp', valid, { ids: ['first'] })).json()).approved, true);
  assert.equal((await post('restore', { ...valid, Origin: 'http://example.invalid' })).status, 403);
  const hostStatus = await new Promise((resolve, reject) => {
    get(`${origin}/api/scan`, { headers: { ...valid, Host: 'rebind.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(hostStatus, 403);
  const muted = await post('mute', { ...valid, Origin: origin }, { kind: 'mcp', path, name: 'demo', enabled: false });
  assert.equal(muted.status, 200);
  const { backup } = await muted.json();
  assert.equal(backup.available, true);
  assert.equal(backup.latest.originalPath, path);
  const workspace = join(opts.workspace, 'other');
  await mkdir(workspace);
  const otherPath = join(workspace, '.mcp.json');
  await writeFile(otherPath, before);
  await createActions({ home: opts.home, workspace }).mute({ kind: 'mcp', path: otherPath, name: 'demo', enabled: false });
  const current = await (await fetch(`${origin}/api/scan`, { headers: valid })).json();
  assert.deepEqual(current.backup, backup);
  assert.ok(!JSON.stringify(current).includes(otherPath));
  assert.equal((await post('restore', valid, { id: 'stale' })).status, 409);
  assert.equal((await post('restore', valid, { id: backup.latest.id })).status, 200);
  assert.deepEqual(await readFile(path), before);
  const scan = await (await fetch(`${origin}/api/scan`, { headers: valid })).json();
  assert.equal(scan.backup.available, false);
  assert.ok(!JSON.stringify(scan).includes(sessionToken));
});


test('Dashboard serves complete HTML and scans real files and local system state', async t => {
  const opts = await fixture(t);
  await writeFile(join(opts.workspace, 'CLAUDE.md'), 'Integration fixture rule');
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const { server, origin, sessionToken } = await startServer({ ...opts, port: 0, allowChanges: true });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const html = await page.text();
  assert.match(html, /<!doctype html>[\s\S]+Findings[\s\S]+<\/html>/i);
  assert.match(html, /Context breakdown/i);
  assert.doesNotMatch(html, /Reap Zombies|Apply Recommended Diet|Copy cleanup commands/i);
  assert.ok(!html.includes(sessionToken));
  for (const asset of ['/dashboard.css', '/dashboard.mjs', '/findings.mjs', '/spectrum.mjs']) assert.equal((await fetch(origin + asset)).status, 200);
  const response = await fetch(`${origin}/api/scan`, { headers: { 'X-Agent-Xray-Token': sessionToken } });
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.readOnly, false);
  assert.equal(report.workspace, opts.workspace);
  assert.ok(report.context.files.some(file => file.path.endsWith('CLAUDE.md') && file.turn0Tokens > 0));
  assert.ok(report.context.mcpServers.some(server => server.path === path && server.name === 'demo'));
  assert.ok(report.toggles.some(entry => entry.path === path && entry.enabled));
  assert.ok(Array.isArray(report.processes.parentIsInit));
  assert.ok(Array.isArray(report.processes.otherMatches));
  assert.equal(typeof report.disk.totalBytes, 'number');
  if (['darwin', 'linux'].includes(process.platform)) {
    const { probeId } = report.context.mcpServers[0];
    assert.ok(probeId);
    await writeFile(path, before.toString().replace('abc', 'changed-argument'));
    const stale = await fetch(`${origin}/api/probe-mcp`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Agent-Xray-Token': sessionToken },
      body: JSON.stringify({ ids: [probeId] }) });
    assert.equal(stale.status, 409);
    await writeFile(path, before);
  }
  const result = await fetch(`${origin}/api/mute`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Xray-Token': sessionToken, Origin: origin },
    body: JSON.stringify({ kind: 'mcp', path, name: 'demo', enabled: false }) });
  assert.equal(result.status, 200);
  const updated = await result.json();
  const baseline = data => data.context.estimates.find(row => row.tool === 'claude').mcpTokens;
  assert.ok(baseline(updated) < baseline(report));
  assert.ok(updated.toggles.some(entry => entry.path === path && !entry.enabled));
});
