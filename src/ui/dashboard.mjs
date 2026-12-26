const $ = id => document.getElementById(id);
const token = new URLSearchParams(location.hash.slice(1)).get('token');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const tools = [['all','All'], ['claude','Claude Code'], ['cursor','Cursor'], ['codex','Codex'], ['agents','Antigravity']];
const categories = {
  mcp: ['MCP Schemas · baseline', 'mcp-heavy', '#FF5533'],
  skill: ['Always-On SKILL.md', 'skills-block', '#00E5FF'],
  rule: ['CLAUDE.md & Rules', 'rules-block', '#FFB020'],
  collision: ['Duplicates & Collisions', 'dup-block', '#A78BFA'],
};
let report, selected = 'all', busy = false, toastTimer;
const fmt = n => n.toLocaleString('en-US');
const mib = n => `${n.toFixed(1)} MiB`;
const sum = rows => rows.reduce((n, row) => n + row.cost, 0);
const matches = row => selected === 'all' || row.tool === selected;
const basename = path => path.split(/[\\/]/).at(-1);
const key = row => JSON.stringify([row.kind, row.path, row.kind === 'mcp' ? row.name : null]);
function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}
function button(text, className, action) {
  const node = el('button', text, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}
async function api(path, method = 'GET', data) {
  const headers = {};
  if (token) headers['X-Agent-Xray-Token'] = token;
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/${path}`, { method, headers, body: JSON.stringify(data), cache: 'no-store' });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? `HTTP ${response.status}`);
  return result;
}
function notify(text) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 6500);
}
async function operate(task) {
  if (busy) return;
  busy = true;
  render();
  try { await task(); } catch (error) { notify(error.message); }
  finally { busy = false; render(); }
}
const mute = (row, enabled) => api('mute', 'POST', { kind: row.kind, name: row.name, path: row.path, enabled });
function entries() {
  const { context, diet } = report;
  const collisionPaths = new Set(diet.skillPaths);
  return [
    ...context.mcpServers.map(row => ({ ...row, kind: 'mcp', category: 'mcp', cost: row.baselineTokens, finding: row.probe?.status === 'ok' ? `${row.probe.toolCount} tools · exact catalog` : row.probe ? `Probe: ${row.probe.status} · static baseline` : 'Static baseline' })),
    ...context.skills.map(row => ({ ...row, kind: 'skill', category: collisionPaths.has(row.path) ? 'collision' : 'skill',
      cost: row.residentTokens, finding: row.reason ?? (collisionPaths.has(row.path) ? 'Duplicate or overlapping Skill' : 'Routing metadata') })),
    ...context.files.filter(row => row.turn0Tokens > 0).map(row => ({ ...row, kind: 'rule', category: 'rule',
      name: basename(row.path), cost: row.turn0Tokens, finding: 'Always-on rule' })),
  ];
}
// Alternating binary splits preserve area without forcing every category into a narrow column.
function layout(items, x, y, w, h, depth = 0) {
  if (items.length <= 1) return items.map(item => ({ ...item, x, y, w, h }));
  const total = sum(items);
  let count = 1, left = items[0].cost;
  while (count < items.length - 1 && left + items[count].cost / 2 < total / 2) left += items[count++].cost;
  const a = items.slice(0, count), b = items.slice(count), share = left / total;
  return depth % 2 === 0
    ? [...layout(a, x, y, w * share, h, depth + 1), ...layout(b, x + w * share, y, w * (1 - share), h, depth + 1)]
    : [...layout(a, x, y, w, h * share, depth + 1), ...layout(b, x, y + h * share, w, h * (1 - share), depth + 1)];
}
function spectrum(rows, total) {
  const legend = $('legend'), chart = $('spectrum');
  legend.replaceChildren();
  $('detail').textContent = 'Focus or hover a block to inspect its largest item.';
  const groups = Object.entries(categories).map(([id, [label, style, color]]) => {
    const members = rows.filter(row => row.category === id && row.cost > 0).sort((a,b) => b.cost - a.cost);
    const cost = sum(members);
    const item = el('span', '', 'legend-item');
    const swatch = el('span', '', 'swatch'); swatch.style.background = color;
    item.append(swatch, `${label} ${total ? (100 * cost / total).toFixed(1) : '0'}%`); legend.append(item);
    return { id, label, style, cost, members };
  }).filter(group => group.cost > 0).sort((a,b) => b.cost - a.cost);
  chart.querySelector('.health')?.remove();
  const blocks = new Map([...chart.querySelectorAll('.block')].map(node => [node.dataset.id, node]));
  for (const item of layout(groups, 0, 0, 100, 100)) {
    const { id, label, style, cost, members, x, y, w, h } = item;
    const node = blocks.get(id) ?? el('button', '', `block ${style}`);
    node.type = 'button'; node.dataset.id = id; blocks.delete(id);
    const largest = members[0];
    const detail = `${label} · ${fmt(cost)} tok est. · Largest: ${largest.name ?? basename(largest.path)} · ${largest.path} · ${fmt(largest.cost)} tok est.`;
    node.title = detail;
    node.onfocus = node.onmouseenter = node.onclick = () => { $('detail').textContent = detail; };
    node.replaceChildren(el('span', label, 'block-name'), el('span', `${fmt(cost)} tok est.`, 'block-tokens'));
    Object.assign(node.style, { left: `${x}%`, top: `${y}%`, width: `${w}%`, height: `${h}%` });
    if (!node.isConnected) chart.append(node);
  }
  for (const node of blocks.values()) node.remove();
  if (!groups.length) chart.append(el('p', '✓ No estimated Turn-0 overhead detected', 'health'));
}
function render() {
  if (!report) return;
  const rows = entries(), filtered = rows.filter(matches), total = sum(filtered);
  const controls = new Map((report.toggles ?? []).filter(matches).map(row => [key(row), row]));
  const recommended = new Set([
    ...report.diet.mcpCandidates.map(row => key({ ...row, kind: 'mcp' })),
    ...report.diet.skillPaths.map(path => key({ kind: 'skill', path })),
  ]);
  const plan = filtered.filter(row => recommended.has(key(row)) && controls.get(key(row))?.enabled);
  const saved = sum(plan), orphans = report.processes.orphans;
  $('filters').replaceChildren(...tools.map(([id,label]) => {
    const count = sum(rows.filter(row => id === 'all' || row.tool === id));
    const node = button(`${label} · ${fmt(count)} tok est.`, `harness-tag${id === selected ? ' active' : ''}`, () => { selected = id; render(); });
    node.setAttribute('aria-pressed', String(id === selected));
    return node;
  }));
  $('status').textContent = busy ? 'Updating local telemetry…' : `${report.workspace} · ${token ? 'Local scan ready' : 'Read-only: open the CLI session URL to enable actions'}`;
  const kpi = (id, value, unit) => $(id).replaceChildren(document.createTextNode(value), el('span', unit, 'unit'));
  kpi('tax', fmt(total), 'tok est.'); kpi('ram', mib(orphans.reduce((n,p) => n + p.rssMiB, 0)), 'RSS');
  kpi('disk', mib(report.disk.totalBytes / 1048576), 'disk'); kpi('diet', fmt(saved), 'tok est.');
  $('diet-pct').textContent = `${total ? (saved / total * 100).toFixed(1) : '0'}% EST.`;
  $('disk-sub').textContent = `${report.disk.count} directories >14 days${report.disk.partial ? ' · Partial scan' : ''}`;
  const health = report.processes.notice ? 'Process scan unavailable' : '✓ 0 Zombies · Clean';
  $('orphan-badge').textContent = orphans.length ? `${orphans.length} ORPHANS` : health;
  $('orphan-badge').className = orphans.length || report.processes.notice ? 'pill-warn' : 'pill-good';
  $('orphans').replaceChildren(...(orphans.length ? orphans.map(p => {
    const node = el('div', '', 'proc-row');
    const left = el('div'); left.append(el('div', p.marker, 'proc-title'), el('div', `PID ${p.pid} · PPID 1 · elapsed ${p.etime}`, 'proc-meta'));
    node.append(left, el('span', mib(p.rssMiB), 'proc-ram')); return node;
  }) : [el('p', report.processes.notice ?? health, report.processes.notice ? '' : 'health')]));
  $('probe').disabled = busy || !token;
  $('restore').hidden = !report.backup.available;
  $('restore').disabled = busy || !token;
  $('apply').disabled = busy || !token || !plan.length;
  $('apply').textContent = `⚡ Apply Recommended Diet${saved ? ` (−${fmt(saved)} tok est.)` : ''}`;
  $('apply').onclick = () => {
    if (!window.confirm(`Mute ${plan.length} recommended entries? Each change is backed up separately.`)) return;
    operate(async () => {
      let applied = 0;
      for (const row of plan) {
        if (!report.toggles.some(toggle => toggle.enabled && key(toggle) === key(row))) continue;
        report = await mute(row, false); applied++;
      }
      notify(`${applied} entries muted. Restore Backup undoes one change at a time.`);
    });
  };
  $('reap').disabled = busy || !token || !orphans.length;
  $('preview').disabled = busy;
  $('preview').textContent = `Stale Worktrees & Caches · ${report.disk.count} directories · Safe dry-run →`;
  spectrum(filtered, total);
  const display = [...filtered.filter(row => row.cost || controls.has(key(row))).sort((a,b) => b.cost - a.cost),
    ...[...controls.values()].filter(row => !row.enabled).map(row => ({ ...row, cost: 0, category: row.kind, finding: 'Muted' }))];
  const tbody = $('offenders'); tbody.replaceChildren();
  if (!display.length) {
    const tr = el('tr'), td = el('td', '✓ No context offenders detected for this selection', 'health'); td.colSpan = 5; tr.append(td); tbody.append(tr);
  }
  for (const row of display) {
    const tr = el('tr'), source = el('td');
    source.append(el('div', row.name ?? basename(row.path), 'item-path'), el('div', row.path, 'item-sub'));
    const type = el('td'); type.append(el('span', row.kind.toUpperCase(), `type-chip chip-${row.kind}`));
    const cost = el('td', `${fmt(row.cost)} est.`), bar = el('div', '', 'tok-bar'), fill = el('div', '', 'tok-bar-fill');
    fill.style.width = `${100 * row.cost / (display[0].cost || 1)}%`; fill.style.background = categories[row.category][2];
    bar.append(fill); cost.append(bar);
    const active = el('td');
    const control = controls.get(key(row));
    if (control) {
      const node = button('', `toggle${control.enabled ? '' : ' off'}`, () => operate(async () => { report = await mute(control, !control.enabled); }));
      node.setAttribute('role', 'switch'); node.setAttribute('aria-label', `${row.name ?? row.path} enabled`);
      node.setAttribute('aria-checked', String(control.enabled)); node.disabled = busy || !token; active.append(node);
    } else active.textContent = '—';
    tr.append(source, type, el('td', row.finding), cost, active); tbody.append(tr);
  }
}
$('offline').append(el('span', '', 'dot dot-green'), `${location.host} · 100% Offline`);
$('probe').onclick = () => {
  if (!window.confirm('Start configured local MCP commands from trusted configuration? These programs run with your permissions and may access the network. Token counts remain estimates.')) return;
  operate(async () => { report = await api('probe-mcp', 'POST');
    const count = report.context.mcpServers.filter(server => server.probe?.status === 'ok').length;
    notify(`${count} live tool catalogs read · token counts estimated`); });
};
$('restore').onclick = () => operate(async () => { report = await api('restore', 'POST'); notify('Latest backup restored.'); });
$('reap').onclick = () => {
  const pids = report.processes.orphans.slice(0, 32).map(p => p.pid);
  if (!window.confirm(`Send SIGTERM to up to ${pids.length} verified orphan processes?`)) return;
  operate(async () => {
    const result = await api('reap', 'POST', { pids });
    report = { ...report, processes: result.processes };
    const signaled = result.results.filter(p => p.signaled).length;
    notify(`${signaled} signaled · ${result.results.length - signaled} skipped · ${mib(result.estimatedSignaledRssMiB)} RSS targeted (actual memory freed unknown)`);
  });
};
$('preview').onclick = () => operate(async () => {
  const report = await api('disk-preview');
  const items = report.staleDirectories.map(item => el('li', `${item.path} · ${fmt(item.bytes)} bytes · ${item.modifiedAt}`));
  if (!items.length || report.partial) items.push(el('li', report.partial ? 'Partial scan: additional paths may exist.' : 'No stale directories detected.'));
  $('paths').replaceChildren(...items);
  $('commands').value = report.staleDirectories.map(item => item.command).filter(Boolean).join('\n');
  $('copy').disabled = !$('commands').value;
  $('dry-run').showModal();
});
$('copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('commands').value); $('copy').textContent = 'Copied'; }
  catch { $('commands').select(); $('copy').textContent = 'Selection ready to copy'; }
};
$('dry-run').addEventListener('close', () => { $('copy').textContent = 'Copy cleanup commands'; });
try { report = await api('scan'); render(); }
catch (error) { $('status').textContent = `Unable to read local telemetry: ${error.message}`; }
