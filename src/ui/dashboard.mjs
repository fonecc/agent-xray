import { review, tools } from './findings.mjs';
import { spectrum, layout, previewTrim } from './spectrum.mjs';

const $ = id => document.getElementById(id);
let token = new URLSearchParams(location.hash.slice(1)).get('token');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
// Keep only a validated read-only session across refreshes in this tab.
try { token ??= sessionStorage.getItem('agent-xray'); } catch {}
function rememberSession(readOnly) {
  try {
    if (readOnly && token) sessionStorage.setItem('agent-xray', token);
    else sessionStorage.removeItem('agent-xray');
  } catch {} // Storage can be blocked by the browser.
}
const fmt = n => n.toLocaleString('en-US');
const mib = bytes => `${(bytes / 1048576).toFixed(1)} MiB`;
const trimmed = new Set();
let report, chart, selected = 'all';
const matches = row => selected === 'all' || row.tool === selected;
const shortPath = path => path.startsWith(report.workspace + '/') || path.startsWith(report.workspace + '\\')
  ? '.' + path.slice(report.workspace.length) : path;

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

async function update(path = 'scan', body) {
  $('trim').inert = true;
  $('results').inert = true;
  $('filters').inert = true;
  $('rescan').toggleAttribute('disabled', true);
  $('message').hidden = true;
  $('status').textContent = path === 'probe-mcp' ? 'Reading live catalogs…' : 'Updating…';
  try {
    const headers = { 'X-Agent-Xray-Token': token ?? '' };
    const response = await fetch('/api/' + path, body ? {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    } : { cache: 'no-store', headers });
    if (response.status === 403 && path === 'scan') {
      rememberSession(false);
      throw new Error('Open the private Dashboard link printed by agent-xray in your terminal.');
    }
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    report = data;
    rememberSession(report.readOnly);
    $('readOnly').hidden = !report.readOnly;
    $('mode').textContent = report.readOnly ? 'Read-only session' : 'Changes enabled';
    render();
    renderEnvironment(report);
    $('results').hidden = false;
  } catch (error) {
    $('message').textContent = error.message;
    $('message').hidden = false;
    $('status').textContent = report ? 'Showing previous scan' : 'Scan unavailable';
    $('summary').className = 'incomplete';
  } finally {
    $('trim').inert = false;
    $('results').inert = false;
    $('filters').inert = false;
    $('rescan').toggleAttribute('disabled', false);
  }
}

function confirmAction(title, description, targets, action, route, body) {
  const dialog = document.querySelector('dialog');
  $('question').textContent = title;
  $('explain').textContent = description;
  $('targets').replaceChildren(...targets.map(text => el('li', text)));
  $('accept').textContent = action;
  dialog.returnValue = '';
  dialog.onclose = () => { if (dialog.returnValue === 'accept') update(route, body); };
  dialog.showModal();
}

function renderFinding({ kind, title, label, detail, paths }) {
  const row = el('article', '', kind);
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(icon.namespaceURI, 'use');
  use.setAttribute('href', '#' + kind);
  icon.append(use);
  icon.setAttribute('aria-hidden', 'true');
  const heading = el('div', '', 'heading');
  heading.append(el('strong', title), el('span', label, 'label'));
  const sources = el('div', '', 'paths');
  sources.append(...paths.map(path => el('code', shortPath(path))));
  const body = el('div');
  body.append(heading, el('p', detail), sources);
  row.append(icon, body);
  return row;
}

const tooltip = $('tooltip');
function tip(node, text) {
  function show() {
    tooltip.textContent = text;
    tooltip.hidden = false;
    const rect = node.getBoundingClientRect();
    const x = Math.min(rect.left, document.documentElement.clientWidth - tooltip.offsetWidth - 8);
    const above = rect.top - tooltip.offsetHeight - 6;
    tooltip.style.left = Math.max(8, x) + 'px';
    tooltip.style.top = (above > 8 ? above : Math.min(innerHeight - tooltip.offsetHeight - 8, rect.bottom + 6)) + 'px';
  }
  node.onmouseenter = show;
  node.onfocus = () => { if (node.matches(':focus-visible')) show(); };
  node.onmouseleave = node.onblur = () => { tooltip.hidden = true; };
}
document.addEventListener('scroll', () => { tooltip.hidden = true; }, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') tooltip.hidden = true; });

let noticeTimer;
async function copy(text, message) {
  tooltip.hidden = true;
  try {
    await navigator.clipboard.writeText(text);
    $('feedback').textContent = message;
  } catch {
    $('feedback').textContent = 'Clipboard unavailable.';
  }
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('feedback').textContent = ''; }, 2800);
}

const treemap = $('treemap');
const groups = { 'project-rule': 'project rules', 'personal-rule': 'personal rules',
  'project-skill': 'project skills', 'personal-skill': 'personal skills', other: 'sources' };
const percent = n => n / chart.total < 0.001 ? '<0.1%' : (100 * n / chart.total).toFixed(1) + '%';

function renderSpectrum() {
  const { tool, total, tiles } = chart;
  $('spectrum').hidden = !total;
  treemap.replaceChildren();
  if (!total) return;
  const incomplete = report.context.warnings.some(w => w.tool === tool) ||
    report.context.files.some(f => f.tool === tool && f.parseError);
  $('chartSource').textContent = tools[tool] + (incomplete ? ' (partial estimate)' : ' (estimated)');
  treemap.dataset.size = tiles.length;
  treemap.classList.toggle('dense', tiles.length > 8);
  const kinds = new Set(tiles.map(t => t.kind));
  const category = kinds.size === 1 ? groups[tiles[0].kind] : 'sources';
  $('legend').textContent = tiles.length + ' ' + (tiles.length === 1 ? category.slice(0, -1) : category);
  drawTiles();
}

// Selection is scoped to the displayed tool. Never change the report or the measured bars.
function toggle(paths) {
  const clear = paths.every(path => trimmed.has(path));
  for (const path of paths) clear ? trimmed.delete(path) : trimmed.add(path);
  updatePreview();
}

function updatePreview() {
  tooltip.hidden = true;
  const active = trimmed.size > 0;
  $('trim').hidden = $('delta').hidden = !active;
  $('findingTypes').hidden = active;
  $('fallback').textContent = '';
  if (active) {
    const { before, after, restored } = previewTrim(chart, trimmed, report.context);
    const reduced = after !== null && after < before;
    $('saving').classList.toggle('reduced', reduced);
    $('delta').classList.toggle('reduced', reduced);
    if (after === null) {
      $('saving').textContent = 'Simulation unavailable';
      $('delta').textContent = '~' + fmt(before) + ' tok → unknown';
      $('fallback').textContent = 'The active sources after exclusion are unknown.';
    } else {
      const change = Math.abs(after - before);
      const sign = reduced ? '−' : '+';
      $('saving').textContent = change ? (reduced ? 'Simulated trim: ' : 'Simulated change: ') + sign + fmt(change) + ' tok' : 'No net change';
      $('delta').textContent = '~' + fmt(before) + ' tok → ~' + fmt(after) + ' tok' + (change ? ' (' + sign + percent(change) + ')' : '');
      if (restored) $('fallback').textContent = 'Includes ~' + fmt(restored) + ' tok from project Skills that would become active.';
    }
  }
  for (const button of document.querySelectorAll('.tile, .simulate')) {
    const paths = selectionPaths.get(button);
    const count = paths.filter(path => trimmed.has(path)).length;
    button.setAttribute('aria-pressed', count === paths.length ? 'true' : count ? 'mixed' : 'false');
  }
}
$('reset').onclick = () => { trimmed.clear(); updatePreview(); };

const selectionPaths = new WeakMap();
function drawTiles() {
  if (!chart?.total) return;
  const boxes = layout(chart.tiles, treemap.clientWidth, treemap.clientHeight);
  const quartile = chart.tiles[Math.ceil(chart.tiles.length / 4) - 1].tokens;
  treemap.replaceChildren(...boxes.map(box => {
    const { name, kind, tokens, path, count, x, y, w, h } = box;
    const heavy = !count && (tokens >= 220 || tokens >= quartile);
    const tier = heavy ? 'heavy' : tokens < 100 ? 'light' : 'medium';
    const tile = el('button', '', 'tile ' + tier);
    Object.assign(tile.style, { left: x * 100 + '%', top: y * 100 + '%', width: w * 100 + '%', height: h * 100 + '%' });
    const label = count ? count + ' more ' + groups[kind] : kind.endsWith('-rule') ? shortPath(path) : name;
    const value = el('span', '', 'tile-value');
    value.append(el('b', fmt(tokens) + ' tok'), el('span', percent(tokens)));
    const info = el('span', '', 'tile-info');
    info.append(el('strong', label), value);
    tile.append(info);
    const paths = box.members ? box.members.map(t => t.path) : [path];
    selectionPaths.set(tile, paths);
    tile.onclick = () => toggle(paths);
    const detail = label + ' · ~' + fmt(tokens) + ' tok · ' + percent(tokens) + '\n' + paths.join('\n');
    tip(tile, detail);
    tile.setAttribute('aria-label', 'Simulate exclude · ' + detail);
    return tile;
  }));
  updatePreview();
}
new ResizeObserver(drawTiles).observe(treemap);

function breakdown({ tool, ruleTokens, skillTokens, mcpTokens }) {
  const row = el('tr');
  const total = ruleTokens + skillTokens;
  const graph = el('td');
  row.append(el('th', tools[tool]), graph);
  if (total) {
    const bar = el('div', '', 'bar');
    for (const [name, amount] of [['rules', ruleTokens], ['skills', skillTokens]]) {
      const segment = el('span', '', name);
      segment.style.width = (100 * amount / chart.total) + '%';
      bar.append(segment);
    }
    graph.append(bar);
    row.append(el('td', '~' + fmt(total) + ' tok', 'total'), el('td', fmt(ruleTokens)), el('td', fmt(skillTokens)));
  } else {
    graph.colSpan = 4;
    graph.className = 'no-estimate';
    graph.textContent = 'No rule or Skill estimate available.';
  }
  row.append(el('td', mcpTokens ? '~' + fmt(mcpTokens) + ' tok' : '—', 'baseline'));
  return row;
}

const search = /** @type {HTMLInputElement} */ ($('search'));
const types = { all: 'All', rule: 'Rules', skill: 'Metadata / Skills', mcp: 'MCP', config: 'Configuration' };
const skillStatus = {
  disabled: 'Disabled', 'disabled-by-settings': 'Disabled in settings', 'user-invocable-only': 'Manual only',
  'shadowed-by-personal': 'Shadowed', 'shadowed-by-disabled-personal': 'Shadowed',
  'invalid-frontmatter': 'Incomplete', 'missing-name-or-description': 'Incomplete',
};
let type = 'all';
for (const [key, label] of Object.entries(types)) {
  const button = el('button', label);
  button.value = key;
  button.onclick = () => { type = key; renderSources(); };
  $('types').append(button);
}
search.oninput = renderSources;

function sourceRow(item, kind, name, meta, enabled = true) {
  const scope = item.scope === 'global' ? 'Personal' : 'Workspace';
  const row = el('tr', '', 'entry');
  const origin = el('td');
  origin.append(el('span', tools[item.tool], 'badge'), ' ' + scope);
  const title = el('td', name);
  const path = el('td');
  const display = shortPath(item.path);
  const parts = display.split(/[\\/]/);
  const end = parts.slice(kind === 'skill' ? -2 : -1).join('/');
  const split = Math.max(0, display.length - end.length - 1);
  const location = el('code', '', 'path');
  const suffix = el('span');
  const tail = el('bdi', display.slice(split));
  tail.dir = 'ltr';
  suffix.append(tail);
  location.append(el('span', display.slice(0, split)), suffix);
  tip(location, item.path);
  location.setAttribute('aria-label', item.path);
  path.append(location);
  const category = el('td', { rule: 'Rules', skill: 'Skill metadata', mcp: 'MCP baseline', config: 'Configuration' }[kind]);
  row.append(origin, title, path, category, el('td', meta));
  if (item.turn0Tokens || item.residentTokens) {
    const button = el('button', name, 'simulate');
    selectionPaths.set(button, [item.path]);
    button.setAttribute('aria-label', 'Simulate exclude · ' + tools[item.tool] + ' · ' + name);
    title.replaceChildren(button);
    row.classList.add('selectable');
    row.onclick = () => {
      const selection = getSelection();
      if (selection?.containsNode(row, true) && !selection.isCollapsed) return;
      if (item.tool !== chart.tool) {
        selected = item.tool;
        render();
      }
      toggle([item.path]);
    };
  }
  const control = !report.readOnly && report.toggles.find(c => c.kind === kind && c.path === item.path && c.enabled === enabled &&
    (kind === 'skill' || c.name === item.name && (!enabled || item.rootEntry)));
  if (control) {
    const action = enabled ? 'Mute' : 'Enable';
    const button = el('button', action);
    const change = kind === 'skill' ? 'This renames the Skill file.' : 'This moves the MCP entry within the JSON file.';
    button.onclick = event => {
      event.stopPropagation();
      confirmAction(action + ' ' + name + '?', scope + ' configuration. ' + change + ' A local backup is saved first.',
        [item.path], action, 'mute', { kind, name: item.name, path: item.path, enabled: !enabled });
    };
    category.append(' ', button);
  }
  return row;
}

function renderSources() {
  if (!report) return;
  const { files, skills, mcpServers, mutedEntries } = report.context;
  const query = search.value.trim().toLowerCase();
  const rows = [];
  for (const button of document.querySelectorAll('#types button')) {
    button.setAttribute('aria-pressed', String(button.getAttribute('value') === type));
  }
  function add(item, kind, name, meta, enabled = true) {
    if (!matches(item) || (type !== 'all' && type !== kind)) return;
    if (query && !(name + ' ' + item.path + ' ' + tools[item.tool]).toLowerCase().includes(query)) return;
    rows.push(sourceRow(item, kind, name, meta, enabled));
  }
  const serverPaths = new Set([...mcpServers, ...mutedEntries].filter(s => s.kind !== 'skill').map(s => s.path));
  for (const file of files) {
    if (/SKILL\.md(\.disabled)?$/.test(file.path)) continue;
    if (type === 'all' && serverPaths.has(file.path) && !file.parseError) continue;
    const name = file.path.split(/[\\/]/).at(-1);
    const rule = file.turn0Tokens || name.endsWith('.mdc') || name === '.cursorrules' || name.endsWith('.md');
    add(file, rule ? 'rule' : 'config', name, file.parseError ? 'Incomplete' : file.turn0Tokens ? '~' + fmt(file.turn0Tokens) : '—');
  }
  for (const skill of skills) {
    const estimate = '~' + fmt(skill.residentTokens) + (skill.visibility === 'name-only' ? ' (name only)' : '');
    add(skill, 'skill', skill.name ?? 'SKILL.md', skillStatus[skill.reason] ?? estimate);
  }
  for (const server of mcpServers) add(server, 'mcp', server.name, '~' + fmt(server.baselineTokens));
  for (const item of mutedEntries) add(item, item.kind, item.name ?? 'Skill', 'Muted', false);
  if (!rows.length) {
    const row = el('tr');
    const cell = el('td', 'No sources for this selection.', 'note');
    cell.colSpan = 5;
    row.append(cell);
    rows.push(row);
  }
  $('entries').replaceChildren(...rows);
  updatePreview();
}

function processRow(p, rss) {
  const row = el('div', '', 'process');
  const label = el('div', '', 'heading');
  label.append(el('strong', p.marker), el('b', p.rssMiB.toFixed(1) + ' MiB'));
  const bar = el('div', '', 'micro');
  bar.style.width = (rss ? 100 * p.rssMiB / rss : 0) + '%';
  row.append(label, bar, el('code', 'PID ' + p.pid + ' · PPID ' + p.ppid + ' · ' + p.etime));
  return row;
}

function directoryRow({ path, modifiedAt, bytes }) {
  const row = el('div', '', 'directory');
  const name = path.split(/[\\/]/).at(-1);
  // Claude encodes parent directories into the entry name. Copy always uses the original path.
  const slug = name.startsWith('-') ? name.split(/-(?:github|projects?|repos|documents|desktop)-/i).at(-1) : name;
  const button = el('button', '', 'directory-name');
  const label = el('bdi', slug.replace(/^-+|-+$/g, '').replace(/-{2,}/g, ' · ') || name);
  label.dir = 'ltr';
  button.append(label);
  button.setAttribute('aria-label', 'Copy full path · ' + path);
  tip(button, path + '\nClick to copy full path');
  button.onclick = () => copy(path, 'Full path copied.');
  row.append(button, el('time', modifiedAt.slice(0, 10)), el('b', mib(bytes)));
  return row;
}

function updateOverflow(list) {
  const { clientHeight, scrollHeight, scrollTop, parentElement: rail } = list;
  const cue = rail.nextElementSibling;
  const overflow = clientHeight > 0 && scrollHeight > clientHeight;
  cue.hidden = !overflow;
  // Overlay scrollbars disappear at rest, so keep a position indicator behind them.
  const overlay = overflow && list.offsetWidth === list.clientWidth;
  rail.classList.toggle('overlay', overlay);
  if (!overflow) return;
  if (overlay) {
    const height = Math.max(16, clientHeight * clientHeight / scrollHeight);
    rail.style.setProperty('--thumb', height + 'px');
    rail.style.setProperty('--offset', (clientHeight - height) * scrollTop / (scrollHeight - clientHeight) + 'px');
  }
  const bottom = list.getBoundingClientRect().bottom;
  const rows = [...list.querySelectorAll('.process, .directory')];
  const next = rows.findIndex(row => row.getBoundingClientRect().bottom > bottom + 1);
  cue.textContent = scrollHeight - clientHeight - scrollTop <= 1 ? ''
    : next < 0 ? '↓ Scroll for more' : '↓ ' + (rows.length - next) + ' more';
}

const lists = [$('processes'), $('disk')];
for (const list of lists) {
  list.onscroll = () => updateOverflow(list);
  new ResizeObserver(() => updateOverflow(list)).observe(list);
}

function renderEnvironment({ processes, disk, context, backup }) {
  const items = [...processes.parentIsInit, ...processes.otherMatches].sort((a, b) => b.rssMiB - a.rssMiB);
  const rss = items.reduce((sum, p) => sum + p.rssMiB, 0);
  const memory = rss.toFixed(1) + ' MiB RSS';
  const storage = mib(disk.totalBytes);
  const dirs = disk.count + (disk.count === 1 ? ' dir' : ' dirs');
  const partial = disk.partial ? ' · Partial scan' : '';
  $('memory').replaceChildren(...(processes.notice ? [el('span', processes.notice, 'unavailable')]
    : [el('strong', rss.toFixed(1)), ' MiB RSS · ' + items.length + (items.length === 1 ? ' match' : ' matches')]));
  $('storage').textContent = storage + ' · ' + dirs + partial;
  $('ram').toggleAttribute('open', items.length > 0 || Boolean(processes.notice));
  $('processCount').textContent = processes.notice ? '—' : fmt(items.length);
  $('rss').textContent = processes.notice ? 'Unavailable' : memory;
  $('rss').className = rss >= 200 ? 'badge attention' : 'badge';
  $('processes').replaceChildren(...(processes.notice ? [el('p', processes.notice, 'notice')] : items.map(p => processRow(p, rss))));
  $('directories').toggleAttribute('open', disk.count > 0 || disk.partial);
  $('diskCount').textContent = dirs + ' · ' + storage + partial;
  const directories = [...disk.staleDirectories].sort((a, b) => b.bytes - a.bytes || a.modifiedAt.localeCompare(b.modifiedAt));
  $('disk').replaceChildren(...directories.map(directoryRow),
    ...disk.warnings.map(w => el('p', 'Could not check · ' + w.path + ' · ' + w.code, 'notice')));
  for (const list of lists) {
    list.scrollTop = 0;
    updateOverflow(list);
  }

  const candidates = context.mcpServers.filter(s => s.probeCommand);
  $('advanced').hidden = !candidates.length;
  const label = s => s.name + ' · ' + s.scope + ' · ' + s.probeCommand;
  $('commands').replaceChildren(...candidates.map(s => {
    const target = el('div', '', 'command');
    const status = s.probe?.status === 'ok'
      ? s.probe.toolCount + ' tools · ' + fmt(s.probe.schemaBytes) + ' bytes · ~' + fmt(s.probe.schemaTokens) + ' catalog tokens'
      : s.probe?.status ?? 'Not probed';
    target.append(el('strong', label(s)), el('code', s.path), el('span', status));
    return target;
  }));
  $('probe').hidden = report.readOnly;
  $('probeHint').hidden = !report.readOnly;
  $('probe').onclick = () => confirmAction('Run local MCP programs?',
    'These programs run with your permissions in the selected workspace and may access the network. Only continue if you trust each configuration.',
    candidates.map(s => `${label(s)}\n${s.path}`), 'Run probe', 'probe-mcp',
    { ids: candidates.map(s => s.probeId) });

  const last = backup.latest;
  $('backup').hidden = !last;
  if (last) {
    $('last').textContent = `Last change · ${last.operation} · ${last.originalPath}`;
    $('restore').toggleAttribute('disabled', report.readOnly);
    $('restore').onclick = () => confirmAction('Restore backup?', 'Undo the last change to this file.',
      [last.operation, last.originalPath], 'Restore', 'restore', { id: last.id });
  }
}

function render() {
  trimmed.clear();
  const { context } = report;
  const { findings, state, files } = review(report, selected);
  chart = spectrum(context, selected);
  const skills = context.skills.filter(matches);
  const servers = context.mcpServers.filter(matches).length;
  const personal = files.filter(f => f.scope === 'global').length;
  $('workspace').textContent = report.workspace;
  $('workspace').title = report.workspace;
  $('estimateLabel').textContent = selected === 'all' ? 'Largest estimate (Turn-0)' : 'Estimate (Turn-0)';
  const [top] = chart.estimates;
  const parts = [top?.ruleTokens && 'Rules', top?.skillTokens && 'Skill metadata'].filter(Boolean);
  $('source').textContent = chart.total ? tools[top.tool] + ' · ' + parts.join(' + ') : 'No estimate available';
  $('tokens').textContent = chart.total ? '~' + fmt(chart.total) : '—';
  $('fileCount').textContent = fmt(files.length);
  $('files').textContent = fmt(files.length) + (files.length === 1 ? ' file' : ' files');
  $('scopes').textContent = `(${fmt(personal)} personal · ${fmt(files.length - personal)} workspace)`;
  $('skills').textContent = fmt(skills.length);
  $('skillLabel').textContent = skills.length === 1 ? 'Skill' : 'Skills';
  const eligible = skills.filter(s => !s.ineligible).length;
  $('eligible').textContent = eligible < skills.length ? fmt(eligible) + ' eligible' : '';
  $('servers').textContent = fmt(servers);
  for (const button of $('filters').children) {
    button.setAttribute('aria-pressed', String(button.getAttribute('value') === selected));
  }
  // Filtering the previous report cannot clear a failed scan.
  if ($('message').hidden) {
    $('summary').className = state;
    $('status').textContent = { incomplete: 'Scan incomplete', empty: 'No configuration', clear: 'Scan complete', review: 'Review findings' }[state];
  }
  $('count').textContent = fmt(findings.length);
  const warnings = findings.filter(f => f.kind === 'warning').length;
  const rules = findings.filter(f => f.kind === 'rule').length;
  const pairs = findings.length - warnings - rules;
  $('findingTypes').textContent = [
    warnings && `${fmt(warnings)} incomplete ${warnings === 1 ? 'check' : 'checks'}`, rules && `${fmt(rules)} rule ${rules === 1 ? 'file' : 'files'}`,
    pairs && `${fmt(pairs)} Skill ${pairs === 1 ? 'pair' : 'pairs'}`,
  ].filter(Boolean).join(' · ');
  renderSpectrum();
  $('findings').replaceChildren(...findings.map(renderFinding));
  $('issues').hidden = !findings.length;
  $('breakdown').hidden = !chart.estimates.length;
  $('empty').hidden = findings.length > 0 || chart.estimates.length > 0;
  $('estimates').replaceChildren(...chart.estimates.map(breakdown));
  renderSources();
}

for (const [id, label] of Object.entries(tools)) {
  const button = el('button', label);
  button.value = id;
  button.onclick = () => { if (report && selected !== id) { selected = id; render(); } };
  $('filters').append(button);
}
$('rescan').onclick = () => update();
await update();
