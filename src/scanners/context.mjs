import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, basename, dirname, resolve } from 'node:path';
import { parseCodexSkills, isCodexSkillDisabled } from './codex-skills.mjs';
import { filesUnder, readConfig, missing } from './fs.mjs';

export function estimateTokens(text) {
  return Math.ceil((text.match(/[a-z0-9\s]/gi)?.length ?? 0) / 4 +
    (text.match(/[!-\/:-@\[-`{-~]/g)?.length ?? 0) / 2 +
    (text.match(/[^\x00-\x7f\s]/gu)?.length ?? 0));
}

// A deliberately small YAML subset: top-level scalars and folded/literal blocks.
export function parseSkill(text, claudeName) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const hasHeader = lines[0] === '---';
  const end = hasHeader ? lines.indexOf('---', 1) : -1;
  if (end < 0 && (hasHeader || !claudeName)) return { reason: 'invalid-frontmatter' };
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
  const body = lines.slice(end + 1);
  const name = fields.get('name') || claudeName;
  const description = fields.get('description') || (claudeName && body.find(line => line.trim())?.trim());
  if (!name || !description) return { reason: 'missing-name-or-description' };
  return { name, description, body: body.join('\n'),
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
    const target = /^\s*(command|url)\s*=\s*(.*)$/.exec(line);
    if (target) {
      // Keep only validity flags. TOML targets are never live probe candidates.
      const value = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(target[2]);
      entry[target[1]] = Boolean((value?.[1] ?? value?.[2])?.trim());
    }
  }
  return servers;
}

const ruleNames = new Set(['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', '.cursorrules']);
const skillFile = path => ['SKILL.md', 'SKILL.md.disabled'].includes(basename(path));
const paragraphs = text => new Set(text.split(/\n\s*\n/).map(p => p.trim())
  .filter(p => p && !/^#{1,6}(?:[ \t]+.*)?$/.test(p)).map(p => p.replace(/\s+/g, ' ')));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ownEntries = value => object(value) ? Object.entries(value) : [];

function invalidMcpEntry(config, toml) {
  if (!object(config)) return true;
  const { command, url, type, args, env } = config;
  if (command !== undefined && url !== undefined) return true;
  if (toml) return !command && !url;
  if ([command, url, type].some(v => v !== undefined && (typeof v !== 'string' || !v.trim()))) return true;
  if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== 'string'))) return true;
  if (env !== undefined && (!object(env) || Object.values(env).some(v => typeof v !== 'string'))) return true;
  if (type === 'stdio') return !command;
  if (type === 'http' || type === 'sse') return !url;
  // Other clients may define transports with their own connection fields.
  return !command && !url && !type;
}

async function projectDirs(workspace, warnings) {
  const dirs = [];
  for (let dir = workspace; ; dir = dirname(dir)) {
    dirs.unshift(dir);
    const path = join(dir, '.git');
    try {
      const marker = await lstat(path);
      if (marker.isFile() || marker.isDirectory()) return dirs;
    } catch (error) {
      if (!missing(error)) {
        warnings.push({ path, tool: 'codex', code: error.code ?? 'READ_ERROR' });
        break;
      }
    }
    if (dir === dirname(dir)) break;
  }
  return [workspace];
}

export async function scanContext({ home = homedir(), workspace = process.cwd(), onStdio } = {}) {
  const result = { precision: 'estimated', files: [], skills: [], mcpServers: [], mutedEntries: [], ruleDuplicates: [], warnings: [] };
  const rules = [];
  const claudeOverrides = new Map();
  let codexEntries = [];
  const seen = new Set();
  workspace = resolve(workspace);
  const codexHome = home === homedir() && process.env.CODEX_HOME ? resolve(process.env.CODEX_HOME) : join(home, '.codex');
  const dirs = await projectDirs(workspace, result.warnings);
  for (const [scope, dir] of [['global', home], ...dirs.map(path => ['workspace', path])]) {
    const global = scope === 'global';
    const specs = [
      ['codex', global ? codexHome : dir, global ? ['config.toml'] : [], global ? [['skills', skillFile]] : []],
      ['agents', dir, [], [['.agents/skills', skillFile]]],
    ];
    if (global || dir === workspace) specs.push(
      ['claude', dir, global ? ['.claude.json', '.claude/CLAUDE.md', '.claude/settings.json']
        : ['CLAUDE.md', '.claude/CLAUDE.md', '.mcp.json', '.claude/settings.json', '.claude/settings.local.json'],
        [['.claude/skills', skillFile]]],
      ['cursor', dir, ['.cursor/mcp.json', '.cursorrules'], [['.cursor/rules', path => path.endsWith('.mdc')]]],
    );
    for (const [tool, root, explicit, trees] of specs) {
      async function scan(path) {
        if (seen.has(path)) return;
        seen.add(path);
        const base = basename(path);
        const claudeSettings = tool === 'claude' && (base === 'settings.json' || base === 'settings.local.json');
        const skillSettings = claudeSettings || tool === 'codex' && base === 'config.toml';
        let file;
        function readError(code) {
          const warning = skillSettings ? { path, tool, code: 'INCOMPLETE_SKILL_SETTINGS', cause: code } : { path, tool, code };
          if (file) file.parseError = warning.code;
          result.warnings.push(warning);
        }
        try {
          const text = await readConfig(path);
          if (text === null) return readError('SKIPPED_NON_TEXT_OR_LARGE');
          if (tool === 'codex' && ruleNames.has(base) && !text.trim()) return;
          if (claudeSettings) {
            const json = JSON.parse(text);
            if (!object(json) || json.skillOverrides !== undefined && !object(json.skillOverrides)) {
              throw new Error('Invalid Skill settings');
            }
            const entries = ownEntries(json.skillOverrides);
            const valid = entries.filter(([name, mode]) => name.trim() && ['on', 'off', 'name-only', 'user-invocable-only'].includes(mode));
            if (valid.length !== entries.length) result.warnings.push({ path, tool, code: 'INCOMPLETE_SKILL_SETTINGS' });
            if (!valid.length) return;
            for (const [name, mode] of valid) claudeOverrides.set(name.toLowerCase(), mode);
          }
          file = { path, scope, tool, tokens: estimateTokens(text), turn0Tokens: 0 };
          result.files.push(file);
          if (claudeSettings) return true;
          const claudeName = tool === 'claude' ? basename(dirname(path)) : undefined;
          if (base === 'SKILL.md.disabled') {
            const { name } = parseSkill(text, claudeName);
            result.mutedEntries.push({ kind: 'skill', path: path.slice(0, -9), name, tool, scope });
          } else if (base === 'SKILL.md') {
            const { name, description, body, reason } = parseSkill(text, claudeName);
            if (reason && reason !== 'disabled') file.parseError = reason;
            result.skills.push({ path, scope, tool, name, description, reason,
              ineligible: Boolean(reason), hash: createHash('sha256').update(text).digest('hex'),
              residentTokens: reason ? 0 : estimateTokens(`${name}\n${description}`),
              bodyTokens: body === undefined ? null : estimateTokens(body) });
          } else if (ruleNames.has(base) || path.endsWith('.mdc')) {
            // Cursor rules without alwaysApply are conditional, not guaranteed Turn-0 input.
            if (path.endsWith('.mdc')) {
              const [prefix, header, body] = text.split(/^---[ \t]*$/m, 3);
              if (prefix !== '' || body === undefined || !/^alwaysApply:[ \t]*true(?:[ \t]+#.*)?[ \t]*$/m.test(header)) return;
            }
            file.turn0Tokens = file.tokens;
            if (ruleNames.has(base)) rules.push({ ...file, paragraphs: paragraphs(text) });
          } else if (path.endsWith('.toml') || path.endsWith('.json')) {
            const groups = [];
            let parseError;
            if (path.endsWith('.toml')) {
              const { entries, incomplete } = parseCodexSkills(text);
              codexEntries = entries;
              if (incomplete) result.warnings.push({ path, tool, code: 'INCOMPLETE_SKILL_SETTINGS' });
              groups.push([parseCodexMcp(text), []]);
            } else {
              const json = JSON.parse(text);
              if (!object(json) || json.mcpServers !== undefined && !object(json.mcpServers)) {
                throw new Error('Invalid MCP configuration');
              }
              const disabled = Array.isArray(json.disabledMcpServers) ? json.disabledMcpServers : [];
              groups.push([ownEntries(json.mcpServers), disabled, true]);
              for (const [name] of ownEntries(json._agentXrayMutedMcpServers)) result.mutedEntries.push({ kind: 'mcp', name, path, tool, scope });
              if (base === '.claude.json') {
                const project = Object.hasOwn(json.projects ?? {}, workspace) ? json.projects[workspace] : null;
                if (project?.mcpServers !== undefined && !object(project.mcpServers)) {
                  parseError = 'INVALID_CONFIG';
                  result.warnings.push({ path, tool, code: parseError });
                }
                groups.push([ownEntries(project?.mcpServers), Array.isArray(project?.disabledMcpServers) ? project.disabledMcpServers : []]);
              }
            }
            const start = result.mcpServers.length;
            for (const [entries, disabled, rootEntry] of groups) for (const [name, config] of entries) {
              if (config?.enabled === false || config?.disabled === true || disabled.includes(name)) continue;
              if (invalidMcpEntry(config, path.endsWith('.toml'))) {
                result.warnings.push({ code: 'INVALID_MCP_ENTRY', name, path, tool });
                parseError ??= 'INVALID_MCP_ENTRY';
                continue;
              }
              if (!config.command && !config.url) continue;
              const entryScope = base === '.claude.json' && !rootEntry ? 'workspace' : scope;
              const server = { name, path, scope: entryScope, tool, rootEntry: Boolean(rootEntry), transport: config.url ? 'remote' : 'stdio',
                baselineTokens: 64 + estimateTokens(name) + (Array.isArray(config.enabledTools)
                  ? config.enabledTools.filter(tool => typeof tool === 'string').reduce((n, tool) => n + 8 + estimateTokens(tool), 0) : 0), precision: 'estimated' };
              result.mcpServers.push(server);
              if (['darwin', 'linux'].includes(process.platform) && !config.url && (!config.type || config.type === 'stdio') &&
                  typeof config.command === 'string' && config.command && !/[\s\p{Cc}\p{Cf}]/u.test(config.command)) {
                server.probeCommand = basename(config.command);
                onStdio?.(server, config);
              }
            }
            if (parseError && result.mcpServers.length === start) file.parseError = parseError;
          }
          return true;
        } catch (error) {
          if (!missing(error) || skillSettings && error.code === 'ELOOP') readError(error.code ?? 'INVALID_CONFIG');
        }
      }
      if (tool === 'codex' && !await scan(join(root, 'AGENTS.override.md'))) await scan(join(root, 'AGENTS.md'));
      for (const path of explicit) await scan(join(root, path));
      for (const [tree, match] of trees) {
        try { for await (const path of filesUnder(join(root, tree))) if (match(path)) await scan(path); }
        catch (error) { result.warnings.push({ path: join(root, tree), tool, code: error.code ?? 'READ_ERROR' }); }
      }
    }
  }
  const names = new Map();
  const disabledPersonal = new Set(result.skills
    .filter(s => s.tool === 'claude' && s.scope === 'global' && s.reason === 'disabled')
    .map(s => s.name.toLowerCase()));
  for (const skill of result.skills) {
    if (skill.ineligible) continue;
    // Apply the final per-name policy to both scopes before resolving shadowed Skills.
    const name = skill.name.toLowerCase();
    const mode = skill.tool === 'claude' && claudeOverrides.get(name);
    if (mode === 'off' || skill.tool === 'codex' && isCodexSkillDisabled(codexEntries, skill)) skill.reason = 'disabled-by-settings';
    else if (mode === 'user-invocable-only') skill.reason = mode;
    else if (skill.tool === 'claude' && skill.scope === 'workspace' && disabledPersonal.has(name)) skill.reason = 'shadowed-by-disabled-personal';
    if (skill.reason) {
      Object.assign(skill, { ineligible: true, residentTokens: 0 });
      continue;
    }
    if (mode === 'name-only') {
      skill.visibility = mode;
      skill.residentTokens = estimateTokens(skill.name);
    }
    const key = `${skill.tool}:${name}`;
    if (!names.has(key)) names.set(key, []);
    names.get(key).push(skill);
  }
  for (const group of names.values()) if (group.length > 1) for (const skill of group) {
    skill.duplicateName = true;
    if (skill.tool === 'claude' && skill.scope === 'workspace' && group.some(other => other.scope === 'global')) {
      Object.assign(skill, { ineligible: true, reason: 'shadowed-by-personal', shadowedTokens: skill.residentTokens, residentTokens: 0 });
    }
  }
  for (const local of rules.filter(r => r.scope === 'workspace')) {
    const globals = rules.filter(r => r.scope === 'global' && r.tool === local.tool);
    if (!globals.length) continue;
    const shared = new Set(globals.flatMap(r => [...r.paragraphs]));
    const repeated = [...local.paragraphs].filter(p => shared.has(p)).length;
    result.ruleDuplicates.push({ path: local.path, tool: local.tool, globalPaths: globals.map(r => r.path), repeated,
      paragraphs: local.paragraphs.size, ratio: local.paragraphs.size ? repeated / local.paragraphs.size : 0 });
  }
  const tools = new Set(result.files.filter(f => !f.parseError).map(f => f.tool));
  result.estimates = [...tools].map(tool => ({
    tool,
    ruleTokens: result.files.reduce((n, f) => n + (f.tool === tool ? f.turn0Tokens : 0), 0),
    skillTokens: result.skills.reduce((n, s) => n + (s.tool === tool ? s.residentTokens : 0), 0),
    mcpTokens: result.mcpServers.reduce((n, s) => n + (s.tool === tool ? s.baselineTokens : 0), 0),
  }));
  return result;
}
