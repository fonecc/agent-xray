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
        if (keys.has(key)) throw fail('Cannot safely rewrite JSON with duplicate keys', 409);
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
          token !== JSON.stringify(number)) throw fail('Cannot safely rewrite a JSON number', 409);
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
  const configs = new Set([join(home, '.claude.json'), join(home, '.cursor/mcp.json'),
    join(workspace, '.mcp.json'), join(workspace, '.cursor/mcp.json')]);
  const restoreOnly = new Set([join(home, '.claude/settings.json'), join(workspace, '.claude/settings.json'),
    join(workspace, '.claude/settings.local.json')]);
  const roots = [join(home, '.claude/skills'), join(home, '.codex/skills'), join(home, '.agents/skills'),
    join(workspace, '.claude/skills'), join(workspace, '.agents/skills')];
  const allowed = (path, target, restoring = false) => {
    if (typeof path !== 'string' || resolve(path) !== path) return false;
    if (target == null) return configs.has(path) || restoring && restoreOnly.has(path);
    return roots.some(root => inside(root, path)) && typeof target === 'string' && dirname(path) === dirname(target) &&
      (target === `${path}.disabled` && path.endsWith(`${sep}SKILL.md`) || path === `${target}.disabled` && target.endsWith(`${sep}SKILL.md`));
  };
  const backups = createBackupStore({ home, allowed });
  async function mute(input) {
    if (!object(input) || typeof input.enabled !== 'boolean' || typeof input.path !== 'string' || !input.path || input.path.includes('\0')) throw fail('Expected a path and boolean enabled flag');
    const { kind, enabled, name } = input;
    const path = resolve(workspace, input.path);
    if (kind === 'mcp') {
      if (typeof name !== 'string' || !name) throw fail('Missing MCP server name');
      return backups.change({ path, operation: `${enabled ? 'unmute' : 'mute'} MCP: ${name}`, transform(bytes) {
        const text = bytes.toString('utf8');
        let config;
        try { config = JSON.parse(text.replace(/^﻿/, '')); }
        catch { throw fail('Invalid JSON configuration'); }
        if (!object(config) || [config.mcpServers, config[mutedKey]].some(value => value !== undefined && !object(value))) throw fail('Invalid MCP configuration');
        if (!Buffer.from(text).equals(bytes)) throw fail('Invalid UTF-8 configuration', 409);
        assertLosslessJson(text);
        const live = config.mcpServers ??= Object.create(null);
        const muted = config[mutedKey] ??= Object.create(null);
        const [source, destination] = enabled ? [muted, live] : [live, muted];
        if (!Object.hasOwn(source, name) || Object.hasOwn(destination, name)) throw fail('MCP server missing or destination already exists', 409);
        Object.defineProperty(destination, name, { value: source[name], enumerable: true, configurable: true, writable: true });
        delete source[name];
        if (!Object.keys(muted).length) delete config[mutedKey];
        return Buffer.from(`${JSON.stringify(config, null, 2)}\n`);
      } });
    }
    if (kind !== 'skill' || !path.endsWith(`${sep}SKILL.md`)) throw fail('Expected an MCP entry or a Skill path ending in SKILL.md');
    const disabled = `${path}.disabled`;
    if (!allowed(path, disabled)) throw fail('Unsupported Skill path');
    if (!enabled) {
      const { skills } = await scanContext({ home, workspace });
      const collisions = scanCollisions(skills);
      if (![...collisions.duplicates, ...collisions.overlaps].some(pair => pair.paths.includes(path))) throw fail('No matching Skill collision found', 409);
    }
    return backups.change({ path: enabled ? disabled : path, target: enabled ? path : disabled,
      operation: enabled ? 'unmute Skill' : 'mute Skill' });
  }
  const canToggle = (kind, path) => allowed(path, kind === 'skill' ? `${path}.disabled` : null);
  return { mute, canToggle, listBackups: backups.listBackups, latestBackup: backups.latestBackup, restoreLastBackup: backups.restoreLastBackup };
}
