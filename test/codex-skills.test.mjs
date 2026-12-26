import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCodexSkills, isCodexSkillDisabled } from '../src/scanners/codex-skills.mjs';

const skill = { name: 'review', path: '/home/my skills/review #1/SKILL.md' };

test('Codex applies the last matching name or absolute Skill file path', () => {
  const { entries, incomplete } = parseCodexSkills(`
    [[skills.config]] # disable by name
    name = 'review'
    enabled = false
    [[skills.config]]
    enabled = true
    path = "/home/my skills/review #1/SKILL.md" # keep this copy
    [[skills.config]]
    path = '/home/my skills/other/SKILL.md'
    enabled = false
    [other]
    enabled = true
  `);
  assert.equal(incomplete, false);
  assert.equal(isCodexSkillDisabled(entries, skill), false);
  assert.equal(isCodexSkillDisabled(entries, { ...skill, path: '/repo/review/SKILL.md' }), true);
  assert.equal(isCodexSkillDisabled(entries, { name: 'other', path: '/home/my skills/other/SKILL.md' }), true);
  assert.equal(isCodexSkillDisabled(entries, { name: 'reviewer', path: '/repo/other/SKILL.md' }), false);
});

test('Codex ignores examples in comments, basic and literal multiline strings', () => {
  const example = '[[skills.config]]\nname = "review"\nenabled = false';
  for (const quote of ['"""', "'''"]) {
    const text = `# ${quote}\n# [[skills.config]]\nnotes = ${quote}\n${example}\n${quote}\n`;
    assert.deepEqual(parseCodexSkills(text), { entries: [], incomplete: false });
    assert.equal(isCodexSkillDisabled(parseCodexSkills(text + example).entries, skill), true);
  }
});

test('uncertain Codex overrides warn without discarding other valid entries', () => {
  for (const invalid of [
    '[[skills.config]]\nname = "review"',
    '[[skills.config]]\nname = "review"\nenabled = "false"',
    '[[skills.config]]\npath = "review/SKILL.md"\nenabled = false',
    '[[skills.config]]\nname = "review"\npath = "/repo/SKILL.md"\nenabled = false',
    '[[skills.config]]\nname = "review"\nenabled = true\nenabled = false',
    '[skills]\nconfig = [{name = "review", enabled = false}]',
  ]) {
    const { entries, incomplete } = parseCodexSkills(invalid + '\n[[skills.config]]\nname = "other"\nenabled = false');
    assert.equal(incomplete, true, invalid);
    assert.deepEqual(entries, [{ name: 'other', enabled: false }]);
  }
});
