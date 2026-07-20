import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createBackupStore } from './backup.mjs';
import { scanContext } from '../scanners/context.mjs';
import { scanCollisions } from '../scanners/collisions.mjs';

const mutedKey = '_agentXrayMutedMcpServers';
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
// Reject inputs that JSON.parse/stringify cannot faithfully reconstruct (for
// example duplicate keys or rounded numbers). Ignore whitespace, string
// escaping; check keys and numeric lexemes against the parsed values.
function assertLosslessJson(text) {
  const tokens = text.match(/"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,]|true|false|null/g) ?? [];
  let i = 0;
  function check() {
    const token = tokens[i++];
    if (token === '{') {
      const keys = new Set();
      while (tokens[i] !== '}') {
        const key = JSON.parse(tokens[i++]);
        if (keys.has(key)) throw fail('JSON 含重复键，拒绝修改', 409);
        keys.add(key);
        i++; // colon
        check();
        if (tokens[i] === ',') i++;
      }
      i++;
    } else if (token === '[') {
      while (tokens[i] !== ']') {
        check();
        if (tokens[i] === ',') i++;
      }
      i++;
    } else if (/^-?\d/.test(token)) {
      const number = Number(token);
      if (!Number.isFinite(number) || (Number.isInteger(number) && !Number.isSafeInteger(number)) ||
          token !== JSON.stringify(number)) throw fail('JSON 数字不能安全重写，拒绝修改', 409);
    }
  }
  check();
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith(`..${sep}`) && resolve(root, rel) === path;
};

export function createActions({ home = homedir(), workspace = process.cwd() } = {}) {
  home = resolve(home);
  workspace = resolve(workspace);
  const configs = new Set([join(home, '.claude.json'), join(home, '.claude/settings.json'),
    join(home, '.cursor/mcp.json'), join(workspace, '.mcp.json'), join(workspace, '.cursor/mcp.json'),
    join(workspace, '.claude/settings.json'), join(workspace, '.claude/settings.local.json')]);
  const roots = [join(home, '.claude/skills'), join(home, '.codex/skills'), join(home, '.agents/skills'),
    join(workspace, '.claude/skills'), join(workspace, '.agents/skills')];
  const validate = async (path, target) => {
    if (typeof path !== 'string' || resolve(path) !== path) throw fail('无效配置路径');
    if (!target && configs.has(path)) return;
    if (roots.some(root => inside(root, path)) && typeof target === 'string' && dirname(path) === dirname(target) &&
        (target === `${path}.disabled` && path.endsWith(`${sep}SKILL.md`) || path === `${target}.disabled` && target.endsWith(`${sep}SKILL.md`))) return;
    throw fail('路径不在操作白名单内');
  };
  const backups = createBackupStore({ home, validate });
  async function mute(input) {
    if (!object(input) || typeof input.enabled !== 'boolean' || typeof input.path !== 'string' || !input.path || input.path.includes('\0')) throw fail('需要 path 和布尔值 enabled');
    const { kind, enabled, name } = input;
    const path = resolve(workspace, input.path);
    if (kind === 'mcp') {
      if (typeof name !== 'string' || !name) throw fail('需要 MCP 名称');
      return backups.change({ path, operation: `${enabled ? 'unmute' : 'mute'} MCP: ${name}`, transform(bytes) {
        const text = bytes.toString('utf8');
        let config;
        try { config = JSON.parse(text.replace(/^﻿/, '')); }
        catch { throw fail('配置不是有效 JSON'); }
        if (!object(config) || [config.mcpServers, config[mutedKey]].some(value => value !== undefined && !object(value))) throw fail('MCP 配置结构无效');
        if (!Buffer.from(text).equals(bytes)) throw fail('配置不是有效 UTF-8', 409);
        assertLosslessJson(text);
        const live = config.mcpServers ??= Object.create(null);
        const muted = config[mutedKey] ??= Object.create(null);
        const [source, destination] = enabled ? [muted, live] : [live, muted];
        if (!Object.hasOwn(source, name) || Object.hasOwn(destination, name)) throw fail('MCP 不存在或目标有同名条目', 409);
        Object.defineProperty(destination, name, { value: source[name], enumerable: true, configurable: true, writable: true });
        delete source[name];
        if (!Object.keys(muted).length) delete config[mutedKey];
        return Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
      } });
    }
    if (kind !== 'skill' || !path.endsWith(`${sep}SKILL.md`)) throw fail('需要 kind: mcp 或 skill；Skill 路径应以 SKILL.md 结尾');
    const disabled = `${path}.disabled`;
    await validate(path, disabled);
    if (!enabled) {
      const { skills } = await scanContext({ home, workspace });
      const collisions = scanCollisions(skills);
      if (![...collisions.duplicates, ...collisions.overlaps].some(pair => pair.paths.includes(path)) &&
          !skills.some(skill => skill.path === path && skill.reason === 'duplicate-name')) throw fail('未发现该 Skill 重复或冲突', 409);
    }
    return backups.change({ path: enabled ? disabled : path, target: enabled ? path : disabled,
      operation: enabled ? 'unmute Skill' : 'mute Skill' });
  }
  const canToggle = async (kind, path) => {
    try { await validate(path, kind === 'skill' ? `${path}.disabled` : null); return true; }
    catch { return false; }
  };
  return { mute, canToggle, listBackups: backups.listBackups, restoreLastBackup: backups.restoreLastBackup };
}
