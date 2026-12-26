import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { scanContext, estimateTokens } from '../src/scanners/context.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'xray-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function put(name, contents) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, contents);
  }
  return { home: join(root, 'home'), workspace: join(root, 'repo/app'), put };
}

const skill = '---\nname: sync\ndescription: Sync local data\n---\nBody';

test('Codex loads one nonempty file per level from its home and the nearest Git root to cwd', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/AGENTS.md', 'unrelated');
  await put('home/.codex/AGENTS.md', 'global');
  await put('home/.codex/AGENTS.override.md', '   ');
  await put('AGENTS.md', 'outside the repository');
  await put('repo/.git', 'gitdir: elsewhere');
  await put('repo/AGENTS.md', 'ignored');
  await put('repo/AGENTS.override.md', 'global\n\nroot');
  await put('repo/app/AGENTS.md', 'local');
  await put('repo/.agents/skills/sync/SKILL.md', skill);
  await put('home/.agents/skills/sync/SKILL.md', skill);
  const result = await scanContext({ home, workspace });
  assert.deepEqual(result.files.filter(f => f.tool === 'codex').map(f => f.path),
    [join(home, '.codex/AGENTS.md'), join(workspace, '../AGENTS.override.md'), join(workspace, 'AGENTS.md')]);
  assert.equal(result.ruleDuplicates.find(r => r.repeated === 1).tool, 'codex');
  assert.equal(result.skills.length, 2);
  assert.ok(result.skills.every(s => s.tool === 'agents' && s.duplicateName && !s.ineligible && s.residentTokens > 0));
  assert.equal(result.turn0Tokens, undefined);
  assert.deepEqual(result.estimates.find(e => e.tool === 'codex'), { tool: 'codex',
    ruleTokens: ['global', 'global\n\nroot', 'local'].reduce((sum, text) => sum + estimateTokens(text), 0), skillTokens: 0, mcpTokens: 0 });
  assert.equal(result.estimates.find(e => e.tool === 'agents').skillTokens, 2 * result.skills[0].residentTokens);
});

test('CODEX_HOME is respected for the current home and ignored for an injected home', async t => {
  const { home, workspace, put } = await fixture(t);
  const original = process.env.CODEX_HOME;
  t.after(() => { if (original === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = original; });
  process.env.CODEX_HOME = join(home, 'custom');
  await put('home/custom/AGENTS.override.md', 'custom');
  await put('home/custom/AGENTS.md', 'shadowed');
  await put('home/.codex/AGENTS.md', 'default');
  await put('repo/AGENTS.md', 'outside a non-repository workspace');
  await mkdir(workspace);
  const injected = await scanContext({ home, workspace });
  assert.deepEqual(injected.files.map(f => f.path), [join(home, '.codex/AGENTS.md')]);
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  process.env[key] = home;
  assert.deepEqual((await scanContext({ workspace })).files.map(f => f.path), [join(home, 'custom/AGENTS.override.md')]);
});

test('probe candidates require an explicit JSON configuration and expose only a program name', async t => {
  const { home, workspace, put } = await fixture(t);
  const config = JSON.stringify({ mcpServers: { demo: { command: '/private/program', args: ['sensitive-arg'], env: { KEY: 'secret' } } } });
  await put('home/.claude.json', config);
  await put('repo/app/.mcp.json', config);
  await put('repo/app/.cursor/mcp.json', config);
  await put('repo/app/.claude/examples/config.json', config);
  await put('repo/app/.claude/skills/example/sample.json', config);
  await put('home/.gemini/config/samples/demo.json', config);
  await put('home/.cursor/mcp.json', JSON.stringify({ mcpServers: {
    bad: { command: 'exec --token=secret' }, control: { command: 'run\u001b[2J' }, remote: { url: 'https://example.invalid' },
  } }));
  const candidates = [];
  const result = await scanContext({ home, workspace, onStdio: server => candidates.push(server) });
  assert.equal(result.mcpServers.filter(s => s.name === 'demo').length, 3);
  assert.deepEqual(candidates.map(s => s.probeCommand), ['darwin', 'linux'].includes(process.platform) ? Array(3).fill('program') : []);
  assert.doesNotMatch(JSON.stringify(result), /sensitive-arg|secret|private\/program|samples|examples/);
});

test('per-project Claude entries are distinct from editable root entries in the same file', async t => {
  const { home, workspace, put } = await fixture(t);
  const mcpServers = { demo: { command: 'demo' } };
  await put('home/.claude.json', JSON.stringify({ mcpServers, projects: {
    [workspace]: { mcpServers }, elsewhere: { mcpServers },
  } }));
  const { mcpServers: servers } = await scanContext({ home, workspace });
  assert.deepEqual(servers.map(s => [s.scope, s.rootEntry]), [['global', true], ['workspace', false]]);
});

test('invalid selected Claude project MCP maps warn without hiding valid root servers', async t => {
  const { home, workspace, put } = await fixture(t);
  const projects = { [workspace]: { mcpServers: [] }, elsewhere: { mcpServers: null } };
  await put('home/.claude.json', JSON.stringify({ projects }));
  const broken = await scanContext({ home, workspace });
  assert.deepEqual(broken.warnings, [{ tool: 'claude', path: join(home, '.claude.json'), code: 'INVALID_CONFIG' }]);
  assert.deepEqual(broken.estimates, []);
  await put('home/.claude.json', JSON.stringify({ projects, mcpServers: { demo: { command: 'demo' } } }));
  const mixed = await scanContext({ home, workspace });
  assert.deepEqual(mixed.warnings, broken.warnings);
  assert.deepEqual(mixed.mcpServers.map(s => s.name), ['demo']);
  assert.equal(mixed.estimates[0].mcpTokens, 64 + estimateTokens('demo'));
});

test('Cursor only counts alwaysApply in a closed header at the start of the file', async t => {
  const { home, workspace, put } = await fixture(t);
  const always = '---\r\nalwaysApply: true # required\r\n---\r\nApply this';
  await put('repo/app/.cursor/rules/always.mdc', always);
  await put('repo/app/.cursor/rules/example.mdc', '---\nalwaysApply: false\n---\n# Example\nalwaysApply: true\n---\n');
  await put('repo/app/.cursor/rules/unclosed.mdc', '---\nalwaysApply: true\n');
  const { files, estimates } = await scanContext({ home, workspace });
  assert.equal(files.find(f => f.path.endsWith('example.mdc')).turn0Tokens, 0);
  assert.equal(files.find(f => f.path.endsWith('unclosed.mdc')).turn0Tokens, 0);
  assert.equal(estimates[0].ruleTokens, estimateTokens(always));
});

test('invalid JSON and malformed skills retain source, tool, and parse evidence', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('repo/app/.cursor/mcp.json', 'invalid');
  await put('repo/app/.claude/skills/demo/SKILL.md', '---\nname: demo');
  const result = await scanContext({ home, workspace });
  assert.deepEqual(result.warnings, [{ tool: 'cursor', path: join(workspace, '.cursor/mcp.json'), code: 'INVALID_CONFIG' }]);
  assert.deepEqual(result.files.map(f => f.parseError).sort(), ['INVALID_CONFIG', 'invalid-frontmatter']);
  assert.deepEqual(result.estimates, []);
});

test('Claude defaults missing Skill fields to the directory and the first nonempty body line', async t => {
  const { home, workspace, put } = await fixture(t);
  const meta = '---\ndescription: Review local changes\n---\nBody';
  await put('home/.claude/skills/review/SKILL.md', meta);
  await put('repo/app/.claude/skills/review/SKILL.md', '---\nname: review\n---\n\n  Check a file  \nOther content');
  await put('repo/app/.claude/skills/plain/SKILL.md', '\nPlain text\nMore text');
  await put('repo/app/.claude/skills/old/SKILL.md.disabled', meta);
  await put('home/.agents/skills/review/SKILL.md', meta);
  const { skills, mutedEntries } = await scanContext({ home, workspace });
  const global = skills.find(s => s.tool === 'claude' && s.scope === 'global');
  const local = skills.find(s => s.name === 'review' && s.scope === 'workspace');
  assert.equal(global.name, 'review');
  assert.equal(global.residentTokens, estimateTokens('review\nReview local changes'));
  assert.equal(local.reason, 'shadowed-by-personal');
  assert.equal(local.residentTokens, 0);
  assert.equal(local.shadowedTokens, estimateTokens('review\nCheck a file'));
  assert.equal(skills.find(s => s.name === 'plain').description, 'Plain text');
  assert.equal(mutedEntries[0].name, 'old');
  assert.equal(skills.find(s => s.tool === 'agents').reason, 'missing-name-or-description');
});

test('Claude applies visibility by name across scopes, respecting local settings and frontmatter', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/.claude/skills/sync/SKILL.md', skill);
  await put('repo/app/.claude/skills/sync/SKILL.md', 'Project fallback');
  await put('home/.claude/skills/manual/SKILL.md', 'Manual only');
  await put('home/.claude/skills/private/SKILL.md', '---\ndisable-model-invocation: true\n---\nHidden');
  await put('repo/app/.claude/skills/private/SKILL.md', 'Same command in the project');
  await put('home/.claude/settings.json', JSON.stringify({ skillOverrides: {
    sync: 'off', manual: 'user-invocable-only', private: 'on',
  }, env: { KEY: 'personal-secret' }, mcpServers: { unrelated: { command: 'demo' } } }));
  const off = await scanContext({ home, workspace });
  assert.equal(off.estimates[0].skillTokens, 0);
  assert.ok(off.skills.filter(s => s.name === 'sync').every(s => s.reason === 'disabled-by-settings' && s.ineligible));
  assert.equal(off.skills.find(s => s.name === 'manual').reason, 'user-invocable-only');
  assert.equal(off.skills.find(s => s.name === 'private' && s.scope === 'global').reason, 'disabled');
  assert.equal(off.skills.find(s => s.name === 'private' && s.scope === 'workspace').reason, 'shadowed-by-disabled-personal');
  assert.deepEqual(off.mcpServers, []);
  assert.doesNotMatch(JSON.stringify(off), /personal-secret|unrelated/);
  await put('repo/app/.claude/settings.json', JSON.stringify({ skillOverrides: { sync: 'on' } }));
  const on = await scanContext({ home, workspace });
  assert.equal(on.estimates[0].skillTokens, estimateTokens('sync\nSync local data'));
  await put('repo/app/.claude/settings.local.json', JSON.stringify({ skillOverrides: { sync: 'name-only' } }));
  const names = await scanContext({ home, workspace });
  assert.equal(names.files.length, 8);
  assert.deepEqual(names.warnings, []);
  assert.equal(names.estimates[0].skillTokens, estimateTokens('sync'));
  assert.equal(names.skills.find(s => !s.ineligible).visibility, 'name-only');
  assert.equal(names.skills.find(s => s.reason === 'shadowed-by-personal').shadowedTokens, estimateTokens('sync'));
});

test('Claude skips unrelated settings and reports unreadable overrides without returning their values', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/.claude/settings.json', '{"env":{"KEY":"private"}}');
  await put('repo/app/.claude/settings.json', '{"skillOverrides":{}}');
  const empty = await scanContext({ home, workspace });
  assert.deepEqual(empty.files, []);
  assert.deepEqual(empty.warnings, []);
  await put('home/.claude/settings.json', '{"skillOverrides":{"sensitive-name":"unknown-value"}}');
  await put('repo/app/.claude/settings.json', '{"skillOverrides":[]}');
  await put('repo/app/.claude/settings.local.json', '{"sensitive-field"');
  const broken = await scanContext({ home, workspace });
  assert.equal(broken.warnings.length, 3);
  assert.ok(broken.warnings.every(w => w.tool === 'claude' && w.code === 'INCOMPLETE_SKILL_SETTINGS'));
  assert.doesNotMatch(JSON.stringify(broken), /sensitive-name|sensitive-field|unknown-value/);
});

test('oversized, non-text and unreadable Skill settings make the affected checks incomplete', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/.claude/settings.json', ' '.repeat(2 * 1024 * 1024 + 1));
  await put('home/.codex/config.toml', 'key = "\0"');
  if (process.platform !== 'win32') {
    await mkdir(join(workspace, '.claude'), { recursive: true });
    await symlink(join(home, '.claude/settings.json'), join(workspace, '.claude/settings.json'));
  }
  const { files, warnings } = await scanContext({ home, workspace });
  assert.deepEqual(files, []);
  assert.deepEqual(warnings.slice(0, 2).map(w => w.tool).sort(), ['claude', 'codex']);
  assert.ok(warnings.slice(0, 2).every(w => w.cause === 'SKIPPED_NON_TEXT_OR_LARGE'));
  if (process.platform !== 'win32') assert.equal(warnings[2]?.path, join(workspace, '.claude/settings.json'));
  assert.ok(warnings.every(w => w.code === 'INCOMPLETE_SKILL_SETTINGS'));
});

test('Codex settings affect only Codex Skills and keep partial estimates separate from Shared and Claude', async t => {
  const { home, workspace, put } = await fixture(t);
  for (const dir of ['.codex', '.agents', '.claude']) await put('home/' + dir + '/skills/sync/SKILL.md', skill);
  const path = join(home, '.codex/skills/sync/SKILL.md');
  await put('home/.codex/config.toml', [
    '[[skills.config]]', 'path = ' + JSON.stringify(path), 'enabled = false',
    '[[skills.config]]', 'name = "undisclosed"', 'enabled = "false"',
    '[mcp_servers.demo]', 'command = "demo"',
  ].join('\n'));
  const result = await scanContext({ home, workspace });
  assert.deepEqual(result.warnings, [{ tool: 'codex', path: join(home, '.codex/config.toml'), code: 'INCOMPLETE_SKILL_SETTINGS' }]);
  assert.equal(result.skills.find(s => s.tool === 'codex').reason, 'disabled-by-settings');
  assert.deepEqual(result.estimates.find(e => e.tool === 'codex'), {
    tool: 'codex', ruleTokens: 0, skillTokens: 0, mcpTokens: 64 + estimateTokens('demo'),
  });
  for (const tool of ['claude', 'agents']) {
    assert.equal(result.estimates.find(e => e.tool === tool).skillTokens, estimateTokens('sync\nSync local data'));
  }
  assert.doesNotMatch(JSON.stringify(result), /undisclosed/);
});

test('invalid MCP entries are reported by name without hiding valid neighbors', async t => {
  const { home, workspace, put } = await fixture(t);
  const invalid = { missing: null, bad: { command: 42 }, arguments: { command: 'demo', args: 'secret' },
    noUrl: { type: 'http' }, eventsWithoutUrl: { type: 'sse', command: 'demo' },
    noCommand: { type: 'stdio', url: 'https://example.invalid' } };
  await put('repo/app/.mcp.json', JSON.stringify({ mcpServers: invalid }));
  const broken = await scanContext({ home, workspace });
  assert.deepEqual(broken.warnings, Object.keys(invalid).map(name => ({
    code: 'INVALID_MCP_ENTRY', tool: 'claude', path: join(workspace, '.mcp.json'), name,
  })));
  assert.deepEqual(broken.estimates, []);
  assert.deepEqual(broken.mcpServers, []);
  await put('repo/app/.mcp.json', JSON.stringify({ mcpServers: { ...invalid,
    local: { command: 'demo' }, events: { type: 'sse', url: 'https://example.invalid' },
    api: { type: 'http', url: 'https://example.invalid' }, other: { type: 'custom' },
  } }));
  const candidates = [];
  const mixed = await scanContext({ home, workspace, onStdio: s => candidates.push(s.name) });
  assert.deepEqual(mixed.warnings, broken.warnings);
  assert.deepEqual(mixed.mcpServers.map(s => s.name), ['local', 'events', 'api']);
  assert.equal(mixed.estimates[0].mcpTokens, mixed.mcpServers.reduce((sum, s) => sum + s.baselineTokens, 0));
  assert.deepEqual(candidates, ['darwin', 'linux'].includes(process.platform) ? ['local'] : []);
  assert.doesNotMatch(JSON.stringify(mixed), /secret|example\.invalid/);
});

test('Codex checks static MCP targets without probing, exposing values or counting invalid entries', async t => {
  const { home, workspace, put } = await fixture(t);
  const invalid = [
    '[mcp_servers.docs]', 'command = 42',
    '[mcp_servers.empty]', 'command = ""',
    '[mcp_servers.blank]', "url = '  ' # blank",
    '[mcp_servers.missing]', 'args = ["secret"]',
    '[mcp_servers.off]', 'enabled = false', 'command = 0',
  ];
  await put('home/.codex/config.toml', invalid.join('\n'));
  const broken = await scanContext({ home, workspace });
  assert.deepEqual(broken.warnings.map(w => w.name), ['docs', 'empty', 'blank', 'missing']);
  assert.ok(broken.warnings.every(w => w.code === 'INVALID_MCP_ENTRY' && w.tool === 'codex'));
  assert.deepEqual(broken.estimates, []);
  await put('home/.codex/config.toml', [...invalid,
    '[mcp_servers.local]', "command = 'private-command' # local",
    '[mcp_servers.remote]', 'url = "https://example.invalid/#ok"',
  ].join('\n'));
  const mixed = await scanContext({ home, workspace, onStdio: assert.fail });
  assert.deepEqual(mixed.warnings, broken.warnings);
  assert.deepEqual(mixed.mcpServers.map(s => s.name), ['local', 'remote']);
  assert.equal(mixed.estimates[0].mcpTokens, 128 + estimateTokens('local') + estimateTokens('remote'));
  assert.doesNotMatch(JSON.stringify(mixed), /secret|private-command|example\.invalid/);
});

test('a shared Markdown heading alone does not count as a repeated instruction', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/.claude/CLAUDE.md', '# Testing\n\nRun npm test');
  await put('repo/app/CLAUDE.md', '# Testing\n\nRun pnpm test');
  const { ruleDuplicates } = await scanContext({ home, workspace });
  assert.equal(ruleDuplicates[0].repeated, 0);
  assert.equal(ruleDuplicates[0].paragraphs, 1);
});

test('muted entries retain the scope of their configuration file', async t => {
  const { home, workspace, put } = await fixture(t);
  await put('home/.agents/skills/sync/SKILL.md.disabled', skill);
  await put('repo/app/.mcp.json', JSON.stringify({ _agentXrayMutedMcpServers: { demo: { command: 'demo' } } }));
  const { mutedEntries } = await scanContext({ home, workspace });
  assert.deepEqual(mutedEntries.map(item => [item.kind, item.scope]), [['skill', 'global'], ['mcp', 'workspace']]);
});

test('Atlas example removes one personal paragraph without changing the project rules', async t => {
  const { home, workspace, put } = await fixture(t);
  const repeated = 'In the Atlas repository, run pnpm test before committing. Report failing tests and include the command used to reproduce each failure.';
  const personal = 'Do not edit generated files.\n';
  await put('home/.claude/CLAUDE.md', repeated + '\n\n' + personal);
  await put('repo/app/CLAUDE.md', repeated + '\n\nUse the existing component library.\n');
  const before = await scanContext({ home, workspace });
  assert.equal(before.ruleDuplicates[0].paragraphs, 2);
  assert.equal(before.ruleDuplicates[0].repeated, 1);
  assert.equal(before.estimates[0].ruleTokens, 87);
  await put('home/.claude/CLAUDE.md', personal);
  const after = await scanContext({ home, workspace });
  assert.equal(after.ruleDuplicates[0].repeated, 0);
  assert.equal(after.estimates[0].ruleTokens, 52);
  const count = ({ ruleDuplicates: [rule] }) => `${rule.repeated}/${rule.paragraphs}`;
  t.diagnostic(`Atlas · repeated paragraphs ${count(before)} → ${count(after)} · rules ~${before.estimates[0].ruleTokens} → ~${after.estimates[0].ruleTokens} tok`);
});
