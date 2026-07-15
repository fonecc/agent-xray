const stop = new Set('a an and for of or the to use when with is in on this that you your'.split(' '));
const words = new Intl.Segmenter('en', { granularity: 'word' });
const terms = text => new Set([...words.segment(text.normalize('NFKC').toLowerCase())]
  .filter(part => part.isWordLike && !stop.has(part.segment)).map(part => part.segment));
const sameSkill = (a, b) => a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase() || a.hash && a.hash === b.hash;

export function scanCollisions(skills, { threshold = 0.6 } = {}) {
  const duplicates = [];
  const overlaps = [];
  const kept = [];
  const redundant = new Set();
  const vocabulary = skills.map(s => terms(s.description ?? ''));
  for (let i = 0; i < skills.length; i++) {
    const a = skills[i];
    for (let j = i + 1; j < skills.length; j++) {
      const b = skills[j];
      if (a.tool !== b.tool && sameSkill(a, b)) {
        duplicates.push({ paths: [a.path, b.path], sameName: Boolean(a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase()),
          sameContent: Boolean(a.hash && a.hash === b.hash) });
      }
      if (a.ineligible || b.ineligible) continue;
      const shared = [...vocabulary[i]].filter(word => vocabulary[j].has(word)).length;
      const union = vocabulary[i].size + vocabulary[j].size - shared;
      const overlap = union ? shared / union : 0;
      if (shared >= 2 && overlap >= threshold) overlaps.push({ paths: [a.path, b.path], overlap, warning: 'overlap' });
    }
  }
  for (const skill of skills.filter(s => !s.ineligible).sort((a, b) => a.residentTokens - b.residentTokens)) {
    if (kept.some(other => other.tool !== skill.tool && sameSkill(skill, other))) redundant.add(skill.path);
    else kept.push(skill);
  }
  return { duplicates, overlaps, redundantPaths: [...redundant], wastedTokens: skills.reduce((n, s) => n +
    (redundant.has(s.path) ? s.residentTokens : 0), 0) };
}
