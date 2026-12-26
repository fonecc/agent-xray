const tokens = row => row.ruleTokens + row.skillTokens;

export function spectrum(context, selected) {
  const estimates = context.estimates.filter(row => selected === 'all' || row.tool === selected)
    .sort((a, b) => tokens(b) - tokens(a) || a.tool.localeCompare(b.tool));
  const tool = estimates[0]?.tool;
  const total = tool ? tokens(estimates[0]) : 0;
  const tiles = [];
  if (total) {
    for (const file of context.files) {
      if (file.tool !== tool || !file.turn0Tokens) continue;
      tiles.push({ path: file.path, name: file.path.split(/[\\/]/).at(-1), tokens: file.turn0Tokens,
        kind: file.scope === 'global' ? 'personal-rule' : 'project-rule' });
    }
    for (const skill of context.skills) {
      if (skill.tool !== tool || !skill.residentTokens) continue;
      tiles.push({ path: skill.path, name: skill.name, tokens: skill.residentTokens,
        kind: skill.scope === 'global' ? 'personal-skill' : 'project-skill' });
    }
    tiles.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  }
  return { estimates, tool, total, tiles };
}

// Input is sorted by weight. Reserve enough space for a name and token count.
export function layout(tiles, width, height) {
  if (!tiles.length || !width || !height) return [];
  const total = tiles.reduce((n, t) => n + t.tokens, 0);
  const firstSmall = tiles.findIndex((t, i) => i > 0 && width * height * t.tokens / total < 90 * 50);
  if (firstSmall > 0 && firstSmall < tiles.length - 1) {
    const rest = tiles.slice(firstSmall);
    const kind = rest.every(t => t.kind === rest[0].kind) ? rest[0].kind : 'other';
    tiles = [...tiles.slice(0, firstSmall), {
      kind, members: rest, count: rest.length, tokens: rest.reduce((n, t) => n + t.tokens, 0),
    }];
  }

  // Bisect near half the weight, favoring wide rectangles for file names.
  const boxes = [];
  function split(items, sum, x, y, w, h) {
    if (items.length === 1) {
      boxes.push({ ...items[0], x, y, w, h });
      return;
    }
    let i = 1, left = items[0].tokens;
    while (i < items.length - 1 && 2 * left + items[i].tokens <= sum) left += items[i++].tokens;
    const across = w * width > h * height * 2;
    const dx = across ? w * left / sum : 0;
    const dy = across ? 0 : h * left / sum;
    split(items.slice(0, i), left, x, y, dx || w, dy || h);
    split(items.slice(i), sum - left, x + dx, y + dy, w - dx, h - dy);
  }
  split(tiles, total, 0, 0, 1, 1);
  return boxes;
}

// Match the scanner's precedence rules without changing the scan or switching tools.
export function previewTrim({ tool, total: before, tiles }, paths, { skills, warnings = [] }) {
  const selected = tiles.filter(t => paths.has(t.path));
  if (warnings.some(w => w.tool === tool && w.code === 'INCOMPLETE_SKILL_SETTINGS') &&
      selected.some(t => t.kind.endsWith('-skill'))) {
    return { before, after: null, restored: 0 };
  }
  // The scanner skips AGENTS.md when a nonempty override exists, so its weight is unknown.
  if (tool === 'codex' && selected.some(t => t.kind.endsWith('-rule') && t.name === 'AGENTS.override.md')) {
    return { before, after: null, restored: 0 };
  }

  const removed = selected.reduce((n, t) => n + t.tokens, 0);
  let restored = 0;
  if (tool === 'claude' && selected.some(t => t.kind === 'personal-skill')) {
    const personal = new Set(tiles.filter(t => t.kind === 'personal-skill' && !paths.has(t.path))
      .map(t => t.name.toLowerCase()));
    for (const skill of skills) {
      if (skill.tool !== tool || skill.reason !== 'shadowed-by-personal' || personal.has(skill.name.toLowerCase())) continue;
      if (!Number.isFinite(skill.shadowedTokens)) return { before, after: null, restored: 0 };
      restored += skill.shadowedTokens;
    }
  }
  return { before, after: before - removed + restored, restored };
}
