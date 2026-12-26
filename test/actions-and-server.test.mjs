import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createActions } from '../src/actions/mute.mjs';
import { previewDiskClean, reapOrphans } from '../src/actions/reap.mjs';
import { startServer } from '../src/server.mjs';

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
  await assert.rejects(actions.mute({ ...request, path: unrelated }), /白名单/);
  if (process.platform !== 'win32') {
    await symlink(unrelated, path);
    await assert.rejects(actions.mute(request));
    await rm(path);
  }
  await writeFile(path, '{"mcpServers":{"demo":{}},"x":9007199254740993}');
  await assert.rejects(actions.mute(request), /数字/);
  await writeFile(path, '{"mcpServers":{"demo":{}},"x":1,"x":2}');
  await assert.rejects(actions.mute(request), /重复键/);
  await writeFile(path, before);
  await actions.mute(request);
  await writeFile(path, '{}');
  await assert.rejects(actions.restoreLastBackup(), /已变化/);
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
  await assert.rejects(actions.mute(request), /已经存在/);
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

test('reap 仅向二次核验通过的 PID 发送模拟 SIGTERM', async () => {
  const calls = new Map();
  const signals = [];
  const report = await reapOrphans([8, 9, 10, 11, 8, 12], {
    platform: 'darwin', self: 12, signal: (...args) => signals.push(args),
    run: async (_command, args) => {
      if (args[0] === '-eo') return { stdout: '' };
      const pid = Number(args[2]);
      const n = (calls.get(pid) ?? 0) + 1;
      calls.set(pid, n);
      const ppid = pid === 8 || pid === 9 && n === 2 ? 42 : 1;
      const clock = pid === 10 && n === 2 ? '01:02:04' : '01:02:03';
      return { stdout: `${pid} ${ppid} 2048 Mon Jul  6 ${clock} 2026 node mcp-server\n` };
    },
  });
  assert.deepEqual(signals, [[11, 'SIGTERM']]);
  assert.deepEqual(report.results.map(item => item.reason), ['not-orphan', 'not-orphan', 'process-changed', undefined, 'self']);
  assert.equal(report.estimatedSignaledRssMiB, 2);
  assert.equal(report.releasedMemoryMiB, null);
});

test('磁盘预览只显示清理建议，不删除文件', async t => {
  const opts = await fixture(t);
  const dir = join(opts.home, ".claude/projects/it's stale");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'data'), 'abc');
  const old = new Date(Date.now() - 20 * 86400000);
  await utimes(dir, old, old);
  const result = await previewDiskClean(opts);
  assert.equal(result.dryRun, true);
  assert.equal(result.staleDirectories[0].bytes, 3);
  if (process.platform !== 'win32') assert.match(result.staleDirectories[0].command, /'\\''/);
  assert.equal(await readFile(join(dir, 'data'), 'utf8'), 'abc');
});

test('回环 API 拒绝缺失/错误 Token、跨源和异常 Host，允许有效操作', async t => {
  const opts = await fixture(t);
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const { server, origin, sessionToken } = await startServer({ ...opts, port: 0, scanWorkspace: async () => ({ version: 'fixture' }) });
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, '127.0.0.1');
  assert.match(sessionToken, /^[a-f0-9]{48}$/);
  const post = (route, headers, payload) => fetch(`${origin}/api/${route}`, { method: 'POST',
    headers: { ...headers, ...(payload ? { 'Content-Type': 'application/json' } : {}) }, body: payload && JSON.stringify(payload) });
  for (const route of ['mute', 'reap', 'restore', 'probe-mcp', 'unknown']) {
    assert.equal((await post(route)).status, 403);
    assert.equal((await post(route, { 'X-Agent-Xray-Token': 'wrong' })).status, 403);
  }
  const valid = { 'X-Agent-Xray-Token': sessionToken };
  assert.equal((await post('restore', { ...valid, Origin: 'http://example.invalid' })).status, 403);
  const hostStatus = await new Promise((resolve, reject) => {
    get(`${origin}/api/scan`, { headers: { Host: 'rebind.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(hostStatus, 403);
  const muted = await post('mute', { ...valid, Origin: origin }, { kind: 'mcp', path, name: 'demo', enabled: false });
  assert.equal(muted.status, 200);
  assert.equal((await muted.json()).backup.available, true);
  assert.equal((await post('restore', valid)).status, 200);
  assert.deepEqual(await readFile(path), before);
  const scan = await (await fetch(`${origin}/api/scan`)).json();
  assert.equal(scan.backup.available, false);
  assert.ok(!JSON.stringify(scan).includes(sessionToken));
});


test('Dashboard serves complete HTML and scans real files and local system state', async t => {
  const opts = await fixture(t);
  await writeFile(join(opts.workspace, 'CLAUDE.md'), 'Integration fixture rule');
  const path = join(opts.workspace, '.mcp.json');
  await writeFile(path, before);
  const { server, origin, sessionToken } = await startServer({ ...opts, port: 0 });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  const html = await page.text();
  assert.match(html, /<!doctype html>[\s\S]+Turn-0 Context Spectrum[\s\S]+<\/html>/);
  assert.ok(!html.includes(sessionToken));
  for (const asset of ['/dashboard.css', '/dashboard.mjs']) assert.equal((await fetch(origin + asset)).status, 200);
  const response = await fetch(`${origin}/api/scan`);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.workspace, opts.workspace);
  assert.ok(report.context.files.some(file => file.path.endsWith('CLAUDE.md') && file.turn0Tokens > 0));
  assert.ok(report.context.mcpServers.some(server => server.path === path && server.name === 'demo'));
  assert.ok(report.toggles.some(entry => entry.path === path && entry.enabled));
  assert.ok(Array.isArray(report.processes.orphans));
  assert.equal(typeof report.disk.totalBytes, 'number');
  const result = await fetch(`${origin}/api/mute`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Agent-Xray-Token': sessionToken, Origin: origin },
    body: JSON.stringify({ kind: 'mcp', path, name: 'demo', enabled: false }) });
  assert.equal(result.status, 200);
  const updated = await result.json();
  assert.ok(updated.context.turn0Tokens < report.context.turn0Tokens);
  assert.ok(updated.toggles.some(entry => entry.path === path && !entry.enabled));
});
