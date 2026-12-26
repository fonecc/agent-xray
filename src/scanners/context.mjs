import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, basename, relative } from 'node:path';
import { filesUnder, readConfig, missing } from './fs.mjs';

export function estimateTokens(text) {
  return Math.ceil((text.match(/[a-z0-9\s]/gi)?.length ?? 0) / 4 +
    (text.match(/[!-\/:-@\[-`{-~]/g)?.length ?? 0) / 2 +
    (text.match(/[^\x00-\x7f\s]/gu)?.length ?? 0));
}

// A deliberately small YAML subset: top-level scalars and folded/literal blocks.
export function parseSkill(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 0) return { reason: 'invalid-frontmatter' };
  const fields = new Map();
  for (let i = 1; i < end; i++) {
    if (/^\s*(?:#.*)?$/.test(lines[i])) continue;
    const entry = /^([\w-]+):(?:\s+(.*)|$)/.exec(lines[i]);
    if (!entry) return { reason: 'invalid-frontmatter' };
    const [, key, raw = ''] = entry;
    const continuation = [];
    while (i + 1 < end && /^(?: +\S|\s*$)/.test(lines[i + 1])) continuation.push(lines[++i].trim());
    if (!['name', 'description', 'enabled', 'disable-model-invocation'].includes(key)) continue;
    if (fields.has(key)) return { reason: 'invalid-frontmatter' };
    let value = raw.trim();
    if (/^[|>][+-]?(?:\s+#.*)?$/.test(value)) value = continuation.join(value[0] === '|' ? '\n' : ' ');
    else if (value.startsWith('"') || value.startsWith("'")) {
      const quoted = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:\s+#.*)?$/.exec(value);
      if (!quoted) return { reason: 'invalid-frontmatter' };
      try { value = value[0] === '"' ? JSON.parse(quoted[1]) : quoted[1].slice(1, -1).replace(/''/g, "'"); }
      catch { return { reason: 'invalid-frontmatter' }; }
    } else {
      value = [value, ...continuation].join(' ').replace(/\s+#.*$/, '').trim();
      if (/^[\[\]{}&*!#]|:\s/.test(value) || /^(?:null|true|false|~)$/i.test(value) && ['name', 'description'].includes(key)) {
        return { reason: 'invalid-frontmatter' };
      }
    }
    fields.set(key, value.trim());
  }
  const name = fields.get('name');
  const description = fields.get('description');
  if (!name || !description) return { reason: 'missing-name-or-description' };
  return { name, description, body: lines.slice(end + 1).join('\n'),
    reason: fields.get('enabled') === 'false' || fields.get('disable-model-invocation') === 'true' ? 'disabled' : null };
}

export function parseCodexMcp(text) {
  const servers = new Map();
  let entry;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const match = /^\s*\[mcp_servers\.(?:([\w-]+)|"([^"]+)"|'([^']+)')\]\s*(?:#.*)?$/.exec(line);
      entry = match && {};
      if (entry) servers.set(match[1] ?? match[2] ?? match[3], entry);
      continue;
    }
    if (!entry) continue;
    if (/^\s*enabled\s*=\s*false\s*(?:#.*)?$/.test(line)) entry.enabled = false;
    if (/^\s*command\s*=\s*["']/.test(line)) entry.command = true;
    if (/^\s*url\s*=\s*["']/.test(line)) entry.url = true;
  }
  return servers;
}

const ruleNames = new Set(['CLAUDE.md', 'AGENTS.md', '.cursorrules']);
const paragraphs = text => new Set(text.split(/\n\s*\n/).map(p => p.trim().replace(/\s+/g, ' ')).filter(Boolean));
const ownEntries = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];

export async function scanContext({ home = homedir(), workspace = process.cwd(), onStdio } = {}) {
  const result = { precision: 'estimated', files: [], skills: [], mcpServers: [], mutedEntries: [], ruleDuplicates: [], warnings: [] };
  const rules = [];
  const seen = new Set();
  for (const [scope, root] of [['global', home], ['workspace', workspace]]) {
    const global = scope === 'global';
    const specs = [
      ['claude', global ? ['.claude.json', '.claude/settings.json', '.claude/CLAUDE.md', 'CLAUDE.md'] : ['CLAUDE.md', '.mcp.json'],
        global ? [['.claude/commands', p => p.endsWith('.md')], ['.claude/skills', p => ['SKILL.md', 'SKILL.md.disabled'].includes(basename(p))]] : [['.claude', () => true]]],
      ['cursor', global ? ['.cursor/mcp.json', '.cursorrules'] : ['.cursor/mcp.json', '.cursorrules'], [['.cursor/rules', p => p.endsWith('.mdc')]]],
      ['codex', global ? ['.codex/config.toml', 'AGENTS.md'] : ['AGENTS.md'], global ? [['.codex/skills', p => ['SKILL.md', 'SKILL.md.disabled'].includes(basename(p))]] : []],
      ['agents', [], [...(global ? [['.gemini/config', () => true]] : []), ['.agents/skills', p => ['SKILL.md', 'SKILL.md.disabled'].includes(basename(p))]]],
    ];
    for (const [tool, explicit, trees] of specs) {
      async function scan(path) {
        if (seen.has(path)) return;
        seen.add(path);
        try {
          const text = await readConfig(path);
          if (text === null) { result.warnings.push({ path, code: 'SKIPPED_NON_TEXT_OR_LARGE' }); return; }
          const file = { path, scope, tool, tokens: estimateTokens(text), turn0Tokens: 0 };
          result.files.push(file);
          const base = basename(path);
          if (base === 'SKILL.md.disabled') {
            const { name } = parseSkill(text);
            result.mutedEntries.push({ kind: 'skill', path: path.slice(0, -9), name, tool });
          } else if (base === 'SKILL.md') {
            const { name, description, body, reason } = parseSkill(text);
            result.skills.push({ path, scope, tool, name, description, reason,
              ineligible: Boolean(reason), hash: createHash('sha256').update(text).digest('hex'),
              residentTokens: reason ? 0 : estimateTokens(`${name}\n${description}`),
              bodyTokens: body === undefined ? null : estimateTokens(body) });
          } else if (ruleNames.has(base) || path.endsWith('.mdc')) {
            // Cursor rules without alwaysApply are conditional, not guaranteed Turn-0 input.
            if (base !== '.cursorrules' && path.endsWith('.mdc') && !/^---\s*\n(?:(?!^---)[\s\S])*?^alwaysApply:\s*true\s*$/m.test(text)) return;
            file.turn0Tokens = file.tokens;
            if (ruleNames.has(base)) rules.push({ ...file, paragraphs: paragraphs(text) });
          } else if (path.endsWith('.toml') || path.endsWith('.json') && !relative(root, path).startsWith('.claude/skills/')) {
            const groups = [];
            if (path.endsWith('.toml')) groups.push([parseCodexMcp(text), []]);
            else {
              const json = JSON.parse(text);
              const disabled = Array.isArray(json?.disabledMcpServers) ? json.disabledMcpServers : [];
              groups.push([ownEntries(json?.mcpServers), disabled, true]);
              for (const [name] of ownEntries(json?._agentXrayMutedMcpServers)) result.mutedEntries.push({ kind: 'mcp', name, path, tool });
              if (base === '.claude.json') {
                const project = Object.hasOwn(json?.projects ?? {}, workspace) ? json.projects[workspace] : null;
                groups.push([ownEntries(project?.mcpServers), Array.isArray(project?.disabledMcpServers) ? project.disabledMcpServers : []]);
              }
            }
            for (const [entries, disabled, rootEntry] of groups) for (const [name, config] of entries) {
              if (!config || typeof config !== 'object' || config.enabled === false || config.disabled === true || disabled.includes(name)) continue;
              if (!config.command && !config.url) continue;
              const server = { name, path, scope, tool, rootEntry: Boolean(rootEntry), transport: config.url ? 'remote' : 'stdio',
                baselineTokens: 64 + estimateTokens(name) + (Array.isArray(config.enabledTools)
                  ? config.enabledTools.filter(tool => typeof tool === 'string').reduce((n, tool) => n + 8 + estimateTokens(tool), 0) : 0), precision: 'estimated' };
              result.mcpServers.push(server);
              if (!config.url && typeof config.command === 'string') onStdio?.(server, config);
            }
          }
        } catch (error) {
          if (!missing(error)) result.warnings.push({ path, code: error.code ?? 'INVALID_CONFIG' });
        }
      }
      for (const path of explicit) await scan(join(root, path));
      for (const [tree, match] of trees) {
        try { for await (const path of filesUnder(join(root, tree))) if (match(path)) await scan(path); }
        catch (error) { result.warnings.push({ path: join(root, tree), code: error.code ?? 'READ_ERROR' }); }
      }
    }
  }
  const names = new Map();
  for (const skill of result.skills) {
    if (skill.ineligible) continue;
    const key = `${skill.tool}:${skill.name.toLowerCase()}`;
    if (!names.has(key)) names.set(key, []);
    names.get(key).push(skill);
  }
  for (const group of names.values()) if (group.length > 1) for (const skill of group) {
    Object.assign(skill, { ineligible: true, reason: 'duplicate-name', residentTokens: 0 });
  }
  for (const local of rules.filter(r => r.scope === 'workspace')) {
    const globals = rules.filter(r => r.scope === 'global' && r.tool === local.tool && basename(r.path) === basename(local.path));
    if (!globals.length) continue;
    const shared = new Set(globals.flatMap(r => [...r.paragraphs]));
    const repeated = [...local.paragraphs].filter(p => shared.has(p)).length;
    result.ruleDuplicates.push({ path: local.path, globalPaths: globals.map(r => r.path), repeated,
      paragraphs: local.paragraphs.size, ratio: local.paragraphs.size ? repeated / local.paragraphs.size : 0 });
  }
  result.turn0Tokens = result.files.reduce((n, f) => n + f.turn0Tokens, 0) +
    result.skills.reduce((n, s) => n + s.residentTokens, 0) + result.mcpServers.reduce((n, s) => n + s.baselineTokens, 0);
  return result;
}
