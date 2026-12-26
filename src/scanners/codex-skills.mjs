import { isAbsolute } from 'node:path';

// Skip examples in multiline strings and comments, preserving # inside quoted paths.
const stringsAndComments = /"""(?:\\[\s\S]|[^\\])*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/g;

export function parseCodexSkills(text) {
  const entries = [];
  let entry, incomplete = false, inSkills = false;
  function finish() {
    if (!entry) return;
    const { name, path, enabled } = entry;
    const byName = path === undefined && typeof name === 'string' && name.trim();
    const byPath = name === undefined && typeof path === 'string' && isAbsolute(path);
    if ((byName || byPath) && typeof enabled === 'boolean') entries.push(entry);
    else incomplete = true;
  }

  const config = text.replace(stringsAndComments, s => s[0] === '#' ? '' : /^(?:"""|''')/.test(s) ? '?' : s);
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      finish();
      entry = /^\[\[\s*skills\s*\.\s*config\s*\]\]$/.test(line) ? {} : null;
      inSkills = /^\[\s*skills\s*\]$/.test(line);
      if (!entry && /^\[\[?\s*skills\s*\.\s*config\b/.test(line)) incomplete = true;
      continue;
    }
    if (!entry) {
      if (inSkills && /^config\s*=/.test(line) || /^skills\s*\.\s*config\s*=/.test(line)) incomplete = true;
      continue;
    }
    const field = /^(path|name|enabled)\s*=\s*(.*)$/.exec(line);
    if (!field || Object.hasOwn(entry, field[1])) {
      incomplete = true;
      entry = null;
      continue;
    }
    const [, key, value] = field;
    try { entry[key] = /^'[^']*'$/.test(value) ? value.slice(1, -1) : JSON.parse(value); }
    catch { incomplete = true; entry = null; }
  }
  finish();
  return { entries, incomplete };
}

export function isCodexSkillDisabled(entries, skill) {
  const match = entries.findLast(e => e.path ? e.path === skill.path : e.name === skill.name);
  return match?.enabled === false;
}
