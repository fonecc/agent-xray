import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { review } from '../src/ui/findings.mjs';
import { scanCollisions } from '../src/scanners/collisions.mjs';
import { scanContext } from '../src/scanners/context.mjs';
import { spectrum, layout, previewTrim } from '../src/ui/spectrum.mjs';

function report({ files = [], skills = [], warnings = [], ruleDuplicates = [] } = {}) {
  return { context: { files, skills, warnings, ruleDuplicates }, collisions: scanCollisions(skills) };
}

test('an unreadable configuration and a malformed Skill cannot give a clean result', () => {
  const scan = report({
    files: [{ path: 'SKILL.md', tool: 'claude' }],
    warnings: [{ path: 'mcp.json', tool: 'cursor', code: 'INVALID_CONFIG' }],
    skills: [{ path: 'SKILL.md', tool: 'claude', ineligible: true, reason: 'invalid-frontmatter' }],
  });
  assert.equal(review(scan).state, 'incomplete');
  assert.deepEqual(review(scan).findings.flatMap(f => f.paths), ['mcp.json', 'SKILL.md']);
  assert.equal(review(scan, 'cursor').state, 'incomplete');
  assert.equal(review(scan, 'claude').state, 'incomplete');
  assert.equal(review(scan, 'codex').state, 'empty');
  assert.equal(review(report({ files: [{ path: 'CLAUDE.md', tool: 'claude' }] })).state, 'clear');
});

test('unresolved Skill settings prevent a definite trim only in the affected scope', () => {
  const scan = report({ warnings: [
    { tool: 'claude', path: 'settings.json', code: 'INCOMPLETE_SKILL_SETTINGS' },
  ] });
  const { context } = scan;
  const finding = review(scan).findings[0];
  assert.match(finding.detail, /Skill visibility/);
  const chart = { tool: 'claude', total: 12, tiles: [
    { kind: 'personal-skill', path: 's', tokens: 8 }, { kind: 'personal-rule', path: 'r', tokens: 4 },
  ] };
  assert.equal(previewTrim(chart, new Set(['s']), context).after, null);
  assert.equal(previewTrim(chart, new Set(['r']), context).after, 8);
  assert.equal(previewTrim({ ...chart, tool: 'agents' }, new Set(['s']), context).after, 4);
});

test('review shows rule counts and both sources, with no preselected changes', () => {
  const scan = report({
    files: [{ tool: 'claude', path: 'CLAUDE.md' }],
    ruleDuplicates: [{ tool: 'claude', path: 'CLAUDE.md', globalPaths: ['global/CLAUDE.md'], repeated: 1, paragraphs: 2 }],
    skills: ['backup', 'restore'].map(name => ({ tool: 'claude', name, path: name + '/SKILL.md',
      description: name + ' production database snapshots' })),
  });
  const { state, findings } = review(scan);
  assert.equal(state, 'review');
  assert.equal(findings.length, 2);
  assert.deepEqual(findings[0].paths, ['global/CLAUDE.md', 'CLAUDE.md']);
  assert.match(findings[0].detail, /1 of 2/);
  assert.match(findings[1].detail, /60%/);
  assert.deepEqual(findings[1].paths, ['backup/SKILL.md', 'restore/SKILL.md']);
  assert.doesNotMatch(JSON.stringify(findings), /recommend|saving|disable/i);
});

test('a personal Claude Skill takes precedence only in its own project pair', () => {
  const scan = report({ skills: [
    { path: 'personal', tool: 'claude', scope: 'global', name: 'sync' },
    { path: 'project', tool: 'claude', scope: 'workspace', name: 'sync', reason: 'shadowed-by-personal', ineligible: true },
    { path: 'shared', tool: 'agents', scope: 'global', name: 'sync' },
  ] });
  const { findings } = review(scan);
  assert.deepEqual(findings.filter(f => f.detail.includes('takes precedence')).map(f => f.paths), [['personal', 'project']]);
});

test('spectrum uses a single source and only includes counted rule and Skill metadata', () => {
  const context = {
    files: [
      { path: '/repo/CLAUDE.md', tool: 'claude', scope: 'workspace', turn0Tokens: 44 },
      { path: '/home/.claude/CLAUDE.md', tool: 'claude', scope: 'global', turn0Tokens: 43 },
      { path: '/repo/AGENTS.md', tool: 'codex', scope: 'workspace', turn0Tokens: 100 },
      { path: 'optional.mdc', tool: 'cursor', turn0Tokens: 0, tokens: 500 },
    ],
    skills: [
      { name: 'deploy', tool: 'claude', scope: 'global', residentTokens: 45, bodyTokens: 500 },
      { name: 'deploy', tool: 'claude', scope: 'workspace', residentTokens: 0, reason: 'shadowed-by-personal' },
    ],
    estimates: [
      { tool: 'codex', ruleTokens: 100, skillTokens: 0, mcpTokens: 2000 },
      { tool: 'claude', ruleTokens: 87, skillTokens: 45, mcpTokens: 66 },
      { tool: 'cursor', ruleTokens: 0, skillTokens: 0, mcpTokens: 500 },
    ],
  };
  const top = spectrum(context, 'all');
  assert.equal(top.tool, 'claude');
  assert.equal(top.total, 132);
  assert.deepEqual(top.tiles.map(t => t.tokens), [45, 44, 43]);
  assert.equal(spectrum(context, 'codex').total, 100);
  assert.deepEqual(spectrum(context, 'cursor').tiles, []);
  assert.equal(spectrum(context, 'agents').total, 0);
  assert.equal(spectrum({ ...context, estimates: [] }, 'all').total, 0);
});

function checkLayout(tiles, width, height) {
  const boxes = layout(tiles, width, height);
  const total = tiles.reduce((n, t) => n + t.tokens, 0);
  assert.equal(boxes.reduce((n, b) => n + (b.count ?? 1), 0), tiles.length);
  assert.equal(boxes.reduce((n, b) => n + b.tokens, 0), total);
  for (const [i, { x, y, w, h, tokens }] of boxes.entries()) {
    assert.ok(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1.000001 && y + h <= 1.000001);
    assert.ok(Math.abs(w * h - tokens / total) < 1e-9);
    for (const b of boxes.slice(0, i)) {
      assert.ok(x + w <= b.x + 1e-9 || b.x + b.w <= x + 1e-9 || y + h <= b.y + 1e-9 || b.y + b.h <= y + 1e-9);
    }
  }
  return boxes;
}

test('shared Skills use the available space and keep their category when grouped', () => {
  const weights = [291, 254, 244, 232, 230, 224, 217, 216, 186, 182, 160, 143, 122, 115, 113, 109, 94, 89, 63];
  const skills = weights.map((residentTokens, i) => ({ tool: 'agents', scope: 'global',
    residentTokens, name: 's' + i, path: 's' + i + '/SKILL.md' }));
  const context = { skills, files: [], estimates: [
    { tool: 'agents', ruleTokens: 0, skillTokens: 3284, mcpTokens: 0 },
  ] };
  const chart = spectrum(context, 'all');
  const { total, tiles } = chart;
  assert.equal(total, 3284);
  assert.deepEqual(tiles.map(t => t.tokens), weights);
  assert.deepEqual(previewTrim(chart, new Set(tiles.slice(0, 3).map(t => t.path)), context),
    { before: 3284, after: 2495, restored: 0 });
  const mobile = checkLayout(tiles, 320, 360);
  const desktop = checkLayout(tiles, 1320, 320);
  assert.ok(desktop.filter(b => b.path).length >= 16);
  assert.ok(mobile.length < desktop.length);
  assert.ok([...mobile, ...desktop].every(b => b.kind === 'personal-skill'));
  // A grouped tile must select the same individual paths after a resize.
  assert.deepEqual(mobile.flatMap(b => (b.members ?? [b]).map(t => t.path)), tiles.map(t => t.path));
  for (const [width, height] of [[890, 396], [670, 408]]) {
    assert.equal(checkLayout(tiles, width, height).length, tiles.length);
  }
});

test('treemap covers the available area without overlaps or minimum weight inflation', () => {
  assert.deepEqual(layout([], 320, 360), []);
  for (const weights of [[1], [99, 1], [1, 1], [6, 3, 1], [1, 1, 1, 1], [44, 43, 22, 12, 11]]) {
    const tiles = weights.map((tokens, i) => ({ name: 's' + i, kind: 'project-rule', tokens }));
    assert.equal(checkLayout(tiles, 1320, 320).length, weights.length);
  }
  const skewed = [10000, 5, 4, 3, 2, 1].map((tokens, i) => ({
    name: 's' + i, kind: i % 2 ? 'personal-skill' : 'project-rule', tokens,
  }));
  const boxes = checkLayout(skewed, 320, 360);
  assert.ok(boxes.some(b => b.name === 's0' && b.tokens === 10000));
  assert.ok(boxes.some(b => b.kind === 'other' && b.count > 1));
});

test('preview matches a rescan when a larger Claude project Skill replaces its personal namesake', async t => {
  const root = await mkdtemp(join(tmpdir(), 'xray-trim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home'), workspace = join(root, 'repo');
  const path = join(home, '.claude/skills/review/SKILL.md');
  const project = join(workspace, '.claude/skills/review/SKILL.md');
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dirname(project), { recursive: true });
  await writeFile(path, '---\nname: review\ndescription: Check docs.\n---\nPersonal');
  const description = 'Run the full set of regression tests for the current repository before merging a pull request.';
  await writeFile(project, '---\nname: review\ndescription: ' + description + '\n---\nUncounted body');
  const context = await scanContext({ home, workspace });
  const chart = spectrum(context, 'all');
  const preview = previewTrim(chart, new Set([path]), context);
  assert.deepEqual(previewTrim(chart, new Set(), context), { before: 5, after: 5, restored: 0 });
  await rename(path, path + '.disabled');
  const actual = spectrum(await scanContext({ home, workspace }), 'claude').total;
  assert.ok(actual > chart.total);
  assert.deepEqual(preview, { before: 5, after: actual, restored: actual });
});

test('only the last personal exclusion activates a matching project Skill and other tools stay separate', () => {
  const context = {
    files: [{ tool: 'codex', scope: 'workspace', path: 'AGENTS.override.md', turn0Tokens: 9 }],
    skills: [
      { tool: 'claude', scope: 'global', name: 'sync', path: 'a', residentTokens: 5 },
      { tool: 'claude', scope: 'global', name: 'Sync', path: 'b', residentTokens: 5 },
      { tool: 'claude', scope: 'workspace', name: 'sync', path: 'c', residentTokens: 0,
        reason: 'shadowed-by-personal', shadowedTokens: 10, bodyTokens: 200 },
    ],
    estimates: [
      { tool: 'claude', ruleTokens: 0, skillTokens: 10, mcpTokens: 70 },
      { tool: 'codex', ruleTokens: 9, skillTokens: 0, mcpTokens: 0 },
    ],
  };
  const chart = spectrum(context, 'all');
  assert.deepEqual(previewTrim(chart, new Set(['a', 'AGENTS.override.md']), context), { before: 10, after: 5, restored: 0 });
  assert.deepEqual(previewTrim(chart, new Set(['a', 'b']), context), { before: 10, after: 10, restored: 10 });
  delete context.skills[2].shadowedTokens;
  assert.equal(previewTrim(chart, new Set(['a', 'b']), context).after, null);
  assert.equal(previewTrim(spectrum(context, 'codex'), new Set(['AGENTS.override.md']), context).after, null);
});
