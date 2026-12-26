import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createActions } from './actions/mute.mjs';
import { previewDiskClean, reapOrphans } from './actions/reap.mjs';
import { scan } from './cli.mjs';

const host = '127.0.0.1';
const routes = new Set(['/api/mute', '/api/reap', '/api/restore', '/api/probe-mcp']);
const bodyLimit = 16 * 1024;
const badRequest = (message, status = 400) => Object.assign(new Error(message), { status });

async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) throw badRequest('需要 application/json', 415);
  if (Number(req.headers['content-length']) > bodyLimit) throw badRequest('请求体过大', 413);
  const chunks = [];
  let size = 0;
  // On overflow, let the HTTP handler send a response and close the connection.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > bodyLimit) throw badRequest('请求体过大', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw badRequest('请求体不是有效 JSON'); }
}

export async function startServer({ workspace = process.cwd(), home = homedir(), port = 4747, initialProbe = false,
  scanWorkspace = scan, reap = reapOrphans } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('无效端口');
  workspace = await realpath(workspace);
  if (!(await stat(workspace)).isDirectory()) throw new Error('workspace 必须为目录');
  home = await realpath(home);
  const assets = new Map(await Promise.all([
    ['/', 'index.html', 'text/html'], ['/dashboard.css', 'dashboard.css', 'text/css'],
    ['/dashboard.mjs', 'dashboard.mjs', 'text/javascript'],
  ].map(async ([route, file, type]) => [route, { type, bytes: await readFile(new URL(`./ui/${file}`, import.meta.url)) }])));
  const actions = createActions({ home, workspace });
  const sessionToken = randomBytes(24).toString('hex');
  let origin;
  let initial = null;
  async function report(probe = false) {
    const startup = initial;
    const pending = startup ? startup.then(({ value, error }) => { if (error) throw error; return value; }) : null;
    const [latest, backups] = await Promise.all([pending ? pending : scanWorkspace(workspace, { home, probe }), actions.listBackups()]);
    if (initial === startup) initial = null;
    const last = backups.find(backup => backup.applied && !backup.restored);
    const affected = new Set([
      ...(latest.collisions?.duplicates ?? []).flatMap(pair => pair.paths),
      ...(latest.collisions?.overlaps ?? []).flatMap(pair => pair.paths),
    ]);
    const toggles = [];
    for (const [kind, items] of [
      ['mcp', (latest.context?.mcpServers ?? []).filter(entry => entry.rootEntry)],
      ['skill', (latest.context?.skills ?? []).filter(entry => affected.has(entry.path) || entry.reason === 'duplicate-name')],
    ]) for (const { path, name, tool } of items) {
      if (await actions.canToggle(kind, path)) toggles.push({ kind, path, name, tool, enabled: true });
    }
    for (const entry of latest.context?.mutedEntries ?? []) {
      if (await actions.canToggle(entry.kind, entry.path)) toggles.push({ ...entry, enabled: false });
    }
    return { ...latest, toggles, backup: { available: Boolean(last), latest: last ? { id: last.id, timestamp: last.timestamp, operation: last.operation } : null } };
  }
  let queue = Promise.resolve();
  function mutate(task) {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  }
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    const send = (status, value) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
        ...(status >= 400 ? { Connection: 'close' } : {}) });
      res.end(JSON.stringify(value));
    };
    // Exact Host blocks DNS rebinding; no CORS headers are emitted.
    if (req.headers.host !== new URL(origin).host || req.headers.origin !== undefined && req.headers.origin !== origin ||
        req.method === 'POST' && req.headers['x-agent-xray-token'] !== sessionToken) {
      send(403, { error: 'Forbidden' });
      return;
    }
    try {
      if (req.method === 'GET' && assets.has(req.url)) {
        const { type, bytes } = assets.get(req.url);
        res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'" });
        res.end(bytes);
        return;
      }
      if (req.method === 'GET' && req.url === '/api/scan') { send(200, await report()); return; }
      if (req.method === 'GET' && req.url === '/api/disk-preview') { send(200, await previewDiskClean({ home, workspace })); return; }
      if (req.method !== 'POST' || !routes.has(req.url)) { send(404, { error: 'Not Found' }); return; }
      const input = ['/api/restore', '/api/probe-mcp'].includes(req.url) ? null : await body(req);
      const result = await mutate(async () => {
        if (req.url === '/api/probe-mcp') return report(true);
        if (req.url === '/api/reap') return reap(input?.pids);
        if (req.url === '/api/mute') await actions.mute(input);
        else if (!await actions.restoreLastBackup()) throw badRequest('没有可还原的备份', 409);
        return report();
      });
      send(200, result);
    } catch (error) {
      const status = error.status ?? ({ ENOENT: 404, EEXIST: 409, ELOOP: 409, EACCES: 403, EPERM: 403 }[error.code]) ?? 500;
      send(status, { error: error.status ? error.message : status === 500 ? '本地操作失败' : '无法访问目标文件' });
    }
  });
  for (let candidate = port; candidate <= Math.min(port + 99, 65535); candidate++) {
    try {
      await new Promise((done, reject) => {
        const onError = error => { server.off('listening', onListen); reject(error); };
        const onListen = () => { server.off('error', onError); origin = `http://${host}:${server.address().port}`; done(); };
        server.once('error', onError);
        server.once('listening', onListen);
        server.listen(candidate, host);
      });
      if (initialProbe) initial = scanWorkspace(workspace, { home, probe: true }).then(value => ({ value }), error => ({ error }));
      return { server, origin, sessionToken };
    } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
  }
  throw new Error('未找到可用的本地端口');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { origin, sessionToken } = await startServer({ workspace: resolve(process.argv[2] ?? '.') });
    console.log(`agent-xray: ${origin}\nX-Agent-Xray-Token: ${sessionToken}`);
  } catch (error) { console.error(`agent-xray: ${error.message}`); process.exitCode = 1; }
}
