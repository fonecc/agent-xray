import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanContext, estimateTokens, parseSkill } from '../src/scanners/context.mjs';
import { scanCollisions } from '../src/scanners/collisions.mjs';
import { scanProcesses } from '../src/scanners/processes.mjs';
import { scanDisk } from '../src/scanners/disk.mjs';
import { projectDiet, formatSummary } from '../src/cli.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agent-xray-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  async function put(root, file, text) {
    const path = join(root, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return { home, workspace, put };
}

const skill = (name, description = 'Generate visual dashboard analytics') =>
  `---\nname: ${name}\ndescription: ${description}\n---\n按需读取正文\n`;

test('估算区分 ASCII、代码标点和 CJK，解析块描述及损坏头部', () => {
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens('你好世界'), 4);
  assert.ok(estimateTokens('{}[]') > estimateTokens('word'));
  assert.equal(parseSkill('---\nname: demo\ndescription: >-\n  hello\n  world\n---\nbody').description, 'hello world');
  assert.equal(parseSkill('---\nname: demo').reason, 'invalid-frontmatter');
  assert.equal(parseSkill('---\nname: [broken\ndescription: demo\n---').reason, 'invalid-frontmatter');
});

test('真实夹具：规则重复、MCP 静态开销、同工具重名和损坏 Skill', async t => {
  const { home, workspace, put } = await fixture(t);
  await put(home, '.claude/CLAUDE.md', 'Shared paragraph\n\nGlobal only');
  await put(workspace, 'CLAUDE.md', 'Shared  paragraph\n\nWorkspace only');
  await put(home, '.claude/skills/a/SKILL.md', skill('same'));
  await put(workspace, '.claude/skills/b/SKILL.md', skill('same'));
  await put(workspace, '.agents/skills/c/SKILL.md', '---\nname: broken');
  await put(workspace, '.cursor/rules/always.mdc', '---\nalwaysApply: true\n---\nAlways apply');
  await put(workspace, '.cursor/rules/optional.mdc', '---\nalwaysApply: false\n---\nOnly sometimes');
  await put(workspace, '.mcp.json', JSON.stringify({ mcpServers: { local: { command: 'not-executed', env: { KEY: 'SECRET' } }, disabled: { command: 'no', enabled: false } } }));
  await put(home, '.codex/config.toml', '[mcp_servers."remote.server"]\nurl = "https://example.invalid"\n[mcp_servers.off]\nenabled = false # off\ncommand = "no"\n');
  const report = await scanContext({ home, workspace });
  assert.equal(report.ruleDuplicates[0].ratio, 0.5);
  assert.equal(report.skills.filter(s => s.reason === 'duplicate-name').length, 2);
  assert.equal(report.skills.filter(s => s.reason === 'invalid-frontmatter').length, 1);
  assert.ok(report.skills.every(s => s.ineligible && s.residentTokens === 0));
  assert.ok(report.files.find(f => f.path.endsWith('always.mdc')).turn0Tokens > 0);
  assert.equal(report.files.find(f => f.path.endsWith('optional.mdc')).turn0Tokens, 0);
  assert.deepEqual(report.mcpServers.map(m => m.name).sort(), ['local', 'remote.server']);
  assert.ok(report.mcpServers.every(m => m.precision === 'estimated'));
  assert.doesNotMatch(JSON.stringify(report), /SECRET|example\.invalid/);
  assert.deepEqual(report.warnings, []);
});

test('跨工具重复、描述触发重叠及瘦身不重复计量', async t => {
  const { home, workspace, put } = await fixture(t);
  await put(home, '.claude/skills/dashboard/SKILL.md', skill('dashboard'));
  await put(home, '.codex/skills/dashboard/SKILL.md', skill('dashboard'));
  await put(workspace, '.agents/skills/analytics/SKILL.md', skill('analytics'));
  const context = await scanContext({ home, workspace });
  const collisions = scanCollisions(context.skills);
  assert.equal(collisions.duplicates.length, 1);
  assert.equal(collisions.duplicates[0].sameContent, true);
  assert.equal(collisions.overlaps.length, 3);
  assert.equal(collisions.wastedTokens, context.skills[0].residentTokens);
  assert.ok(context.skills.every(s => s.bodyTokens > 0));
  const processes = { orphans: [], active: [] };
  const diet = projectDiet(context, collisions, processes);
  assert.equal(new Set(diet.skillPaths).size, 2);
  assert.ok(diet.savedTokens < context.turn0Tokens);
  assert.match(formatSummary({ context, collisions, processes, disk: { count: 0, totalBytes: 0, durationMs: 1 }, diet }, true), /\x1b\[/);
});

test('ps 区分 PPID，解析 RSS 和时长，Windows 不执行命令', async () => {
  const run = async (command, args) => {
    assert.equal(command, '/bin/ps');
    assert.deepEqual(args, ['-eo', 'pid,ppid,rss,etime,command']);
    return { stdout: 'PID PPID RSS ELAPSED COMMAND\n 10 1 2048 1-02:03:04 node mcp-server --key=secret\n 11 10 512 05:01 uvx example\n 12 1 333 00:10 unrelated\n 13 0 128 00:10 playwright\n' };
  };
  const report = await scanProcesses({ platform: 'darwin', run });
  assert.deepEqual(report.orphans.map(p => p.pid), [10]);
  assert.deepEqual(report.active.map(p => p.pid), [11]);
  assert.equal(report.orphans[0].rssMiB, 2);
  assert.equal(report.orphans[0].elapsedSeconds, 93784);
  assert.equal(report.active[0].elapsedSeconds, 301);
  assert.doesNotMatch(JSON.stringify(report), /secret/);
  assert.deepEqual((await scanProcesses({ platform: 'win32', run: assert.fail })).orphans, []);
  assert.ok((await scanProcesses({ platform: 'linux', run: async () => { throw new Error(); } })).notice);
});

test('磁盘按目录 mtime、递归字节数和扫描预算统计', async t => {
  const { home, workspace, put } = await fixture(t);
  const now = Date.now();
  const old = new Date(now - 15 * 86400000);
  await put(workspace, '.claude/worktrees/old/nested/file', 'abc');
  await put(home, '.claude/projects/archived/log', '12345');
  await put(home, '.claude/projects/fresh/log', 'omit');
  await utimes(join(workspace, '.claude/worktrees/old'), old, old);
  await utimes(join(home, '.claude/projects/archived'), old, old);
  const result = await scanDisk({ home, workspace, now });
  assert.equal(result.count, 2);
  assert.equal(result.totalBytes, 8);
  assert.equal(result.partial, false);
  assert.equal((await scanDisk({ home, workspace, now, maxDepth: 0 })).partial, true);
  assert.equal((await scanDisk({ home, workspace, now, timeoutMs: 0 })).timedOut, true);
});
