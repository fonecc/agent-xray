const stop = new Set('a an and for of or the to use when with is in on this that you your'.split(' '));
const words = new Intl.Segmenter('en', { granularity: 'word' });
const terms = text => new Set([...words.segment(text.normalize('NFKC').toLowerCase())]
  .filter(part => part.isWordLike && !stop.has(part.segment)).map(part => part.segment));

export function scanCollisions(skills, { threshold = 0.6 } = {}) {
  const duplicates = [];
  const overlaps = [];
  skills = skills.filter(s => !s.ineligible || s.reason === 'shadowed-by-personal');
  const vocabulary = skills.map(s => terms(s.description ?? ''));
  for (let i = 0; i < skills.length; i++) {
    const a = skills[i];
    for (let j = i + 1; j < skills.length; j++) {
      const b = skills[j];
      const sameName = Boolean(a.name && b.name && a.name.toLowerCase() === b.name.toLowerCase());
      const sameContent = Boolean(a.hash && a.hash === b.hash);
      const crossTool = a.tool !== b.tool;
      if (sameName || sameContent) {
        duplicates.push({ paths: [a.path, b.path], sameName, sameContent, crossTool });
        continue;
      }
      if (a.ineligible || b.ineligible) continue;
      const shared = [...vocabulary[i]].filter(word => vocabulary[j].has(word)).length;
      const union = vocabulary[i].size + vocabulary[j].size - shared;
      const overlap = union ? shared / union : 0;
      if (shared >= 2 && overlap >= threshold) overlaps.push({ paths: [a.path, b.path], overlap, crossTool });
    }
  }
  return { duplicates, overlaps };
}
