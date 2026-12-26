import { spawn } from 'node:child_process';
import { estimateTokens } from './context.mjs';

const versions = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const limit = 1024 * 1024;

function probe(config, cwd) {
  return new Promise(resolve => {
    const { command, args = [], env = {} } = config;
    if (!command || !Array.isArray(args) || args.some(arg => typeof arg !== 'string') ||
        !env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(v => typeof v !== 'string')) {
      resolve({ status: 'invalid-config' }); return;
    }
    let child;
    try {
      child = spawn(command, args, { cwd, shell: false, detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...env } });
    } catch { resolve({ status: 'spawn-error' }); return; }
    let outcome, buffer = '', bytes = 0, stage = 0, id = 1;
    const tools = [], cursors = new Set();
    const timer = setTimeout(() => stop({ status: 'timeout' }), 1500);
    function stop(result) {
      if (outcome) return;
      outcome = result;
      clearTimeout(timer);
      // Kill the entire probe group before releasing the worker slot, including
      // ordinary descendants if the leader already exited.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); }
        catch (error) { if (error.code !== 'ESRCH') outcome = { status: 'cleanup-error' }; }
      }
      child.stdin.destroy(); child.stdout.destroy();
    }
    function send(message) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); }
    child.stdin.on('error', () => stop({ status: 'pipe-error' }));
    child.stdout.on('error', () => stop({ status: 'pipe-error' }));
    child.on('error', () => stop({ status: 'spawn-error' }));
    child.on('exit', () => stop({ status: 'early-exit' }));
    child.on('close', () => { stop({ status: 'early-exit' }); resolve(outcome); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (outcome) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > limit) { stop({ status: 'response-too-large' }); return; }
      buffer += chunk;
      let end;
      while (!outcome && (end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { stop({ status: 'invalid-jsonrpc' }); return; }
        if (message?.jsonrpc !== '2.0') { stop({ status: 'invalid-jsonrpc' }); return; }
        if (typeof message.method === 'string') {
          if (message.id !== undefined && message.id !== null) send({ id: message.id, error: { code: -32601, message: 'Method not supported' } });
          continue;
        }
        if (message.id !== id) continue;
        const result = message.result;
        if (message.error || !result) { stop({ status: 'rpc-error' }); return; }
        if (stage === 0) {
          if (!versions.has(result.protocolVersion) || !result.capabilities?.tools) { stop({ status: 'tools-unavailable' }); return; }
          stage = 1;
          send({ method: 'notifications/initialized' });
          send({ id: ++id, method: 'tools/list', params: {} });
        } else {
          if (!Array.isArray(result.tools) || result.tools.some(tool => typeof tool?.name !== 'string' ||
            !tool.inputSchema || typeof tool.inputSchema !== 'object' || Array.isArray(tool.inputSchema))) {
            stop({ status: 'invalid-tools' }); return;
          }
          for (const tool of result.tools) tools.push(tool);
          const cursor = result.nextCursor;
          if (cursor === undefined) {
            const json = JSON.stringify(tools);
            stop({ status: 'ok', toolCount: tools.length, schemaBytes: Buffer.byteLength(json),
              schemaTokens: estimateTokens(json), precision: 'estimated', schemaSource: 'live' });
          } else if (typeof cursor !== 'string' || cursors.has(cursor) || cursors.size >= 64) {
            stop({ status: 'invalid-pagination' });
          } else {
            cursors.add(cursor);
            send({ id: ++id, method: 'tools/list', params: { cursor } });
          }
        }
      }
    });
    send({ id, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'agent-xray', version: '0.1.0' } } });
  });
}

export async function probeMcp(entries, cwd) {
  if (!['darwin', 'linux'].includes(process.platform)) {
    for (const [server] of entries) server.probe = { status: 'unsupported-platform' };
    return;
  }
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
    while (next < entries.length) {
      const [server, config] = entries[next++];
      const result = await probe(config, cwd);
      server.probe = result;
      if (result.status === 'ok') server.baselineTokens = result.schemaTokens;
    }
  }));
}
