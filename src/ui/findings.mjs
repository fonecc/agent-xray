export const tools = { all: 'All tools', claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', agents: 'Shared' };

export function review({ context, collisions }, selected = 'all') {
  const matches = row => selected === 'all' || row.tool === selected;
  const files = context.files.filter(matches);
  const findings = [];
  for (const { tool, path, code, name } of context.warnings.filter(matches)) {
    const detail = {
      INVALID_CONFIG: 'Check the file syntax and configuration structure, then rescan.',
      INCOMPLETE_SKILL_SETTINGS: 'Could not verify Skill visibility. Check the settings before relying on this estimate.',
      INVALID_MCP_ENTRY: `Check the connection settings for MCP server “${name}”.`,
      SKIPPED_NON_TEXT_OR_LARGE: 'Expected a text file up to 2 MiB.',
    }[code] ?? `Could not read this path (${code}).`;
    findings.push({ kind: 'warning', label: tools[tool], title: 'Could not check configuration', detail, paths: [path] });
  }
  for (const skill of context.skills.filter(matches)) {
    if (!['invalid-frontmatter', 'missing-name-or-description'].includes(skill.reason)) continue;
    findings.push({ kind: 'warning', label: tools[skill.tool], title: 'Could not read Skill metadata',
      detail: skill.reason === 'invalid-frontmatter' ? 'Could not parse this header with the supported YAML subset.' : 'No usable name or description for this estimate.',
      paths: [skill.path] });
  }
  const incomplete = findings.length > 0;
  for (const rule of context.ruleDuplicates.filter(matches)) {
    if (!rule.repeated) continue;
    findings.push({ kind: 'rule', label: tools[rule.tool], title: 'Repeated instructions',
      detail: `Personal instructions repeat in ${rule.repeated} of ${rule.paragraphs} project paragraphs.`,
      paths: [...rule.globalPaths, rule.path] });
  }
  const byPath = new Map(context.skills.map(skill => [skill.path, skill]));
  for (const pair of [...collisions.duplicates, ...collisions.overlaps]) {
    const skills = pair.paths.map(path => byPath.get(path));
    if (!skills.some(matches)) continue;
    const label = [...new Set(skills.map(s => tools[s.tool]))].join(' / ');
    const [a, b] = skills;
    if (pair.sameContent) {
      findings.push({ kind: 'duplicate', label, title: 'Identical Skill files', paths: pair.paths,
        detail: 'The files have the same content. Each location may be intentional.' });
    } else if (pair.sameName) {
      const shadowed = !pair.crossTool && skills.some(s => s.scope === 'global') &&
        skills.some(s => s.reason === 'shadowed-by-personal');
      findings.push({ kind: 'duplicate', label, title: 'Same Skill name, different content', paths: pair.paths,
        detail: `“${a.name}” has different content in these files.${shadowed ? ' The personal Skill takes precedence.' : ''}` });
    } else {
      findings.push({ kind: 'overlap', label, title: 'Similar Skill descriptions', paths: pair.paths,
        detail: `“${a.name}” and “${b.name}” share ${Math.round(pair.overlap * 100)}% of their distinct keywords. Compare their purposes.` });
    }
  }
  const state = incomplete ? 'incomplete' : findings.length ? 'review' : files.length ? 'clear' : 'empty';
  return { files, findings, state };
}
