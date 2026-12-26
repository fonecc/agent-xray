import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rename, unlink, link } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const conflict = message => Object.assign(new Error(message), { status: 409 });

export async function safePath(path) {
  const parent = dirname(path);
  if (await realpath(parent) !== parent) throw conflict('Cannot edit configuration through a symlink');
}

export async function snapshot(path) {
  await safePath(path);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 8 * 1024 * 1024) throw conflict('Expected a regular configuration file up to 8 MiB');
    return { bytes: await file.readFile(), mode: info.mode & 0o777 };
  } finally { await file.close(); }
}

async function absent(path) {
  await safePath(path);
  try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw conflict('Destination already exists');
}

async function exclusiveWrite(path, bytes, mode = 0o600) {
  const file = await open(path, 'wx', mode);
  try { await file.writeFile(bytes); await file.chmod(mode); await file.sync(); }
  finally { await file.close(); }
}

async function replace(path, bytes, mode, expected) {
  const temp = join(dirname(path), `.agent-xray-${randomUUID()}.tmp`);
  try {
    await exclusiveWrite(temp, bytes, mode);
    if (digest((await snapshot(path)).bytes) !== expected) throw conflict('Configuration changed. Refusing to overwrite it.');
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => {}); }
}

async function move(source, target, expected) {
  await absent(target);
  if (digest((await snapshot(source)).bytes) !== expected) throw conflict('Configuration changed. Refusing to rename it.');
  await link(source, target); // Atomic no-clobber destination creation.
  try { await unlink(source); }
  catch (error) { await unlink(target); throw error; }
}

export function createBackupStore({ home = homedir(), allowed }) {
  const root = join(resolve(home), '.agent-xray', 'backups');
  let queue = Promise.resolve();
  const serial = task => {
    const next = queue.then(task);
    queue = next.catch(() => {});
    return next;
  };
  async function privateDir(path, create) {
    if (create) await mkdir(path, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await lstat(path);
    if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid()))) {
      throw conflict('Backup directories must be private and owned by the current user');
    }
    await safePath(join(path, 'placeholder'));
  }
  async function locked(task) {
    await privateDir(dirname(root), true);
    await privateDir(root, true);
    const path = join(root, '.lock');
    const lock = await open(path, 'wx', 0o600);
    try { return await task(); }
    finally { await lock.close(); await unlink(path); }
  }
  async function list() {
    try { await privateDir(dirname(root), false); await privateDir(root, false); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
    const records = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^\d{4}-[\dTZ.-]+-[a-f0-9-]{36}$/.test(entry.name)) continue;
      const dir = join(root, entry.name);
      let manifest;
      try { manifest = JSON.parse((await snapshot(join(dir, 'manifest.json'))).bytes.toString()); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (manifest.id !== entry.name) throw conflict('Invalid backup manifest');
      const marker = async name => Boolean(await lstat(join(dir, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      }));
      records.push({ ...manifest, applied: await marker('applied'), restored: await marker('restored') });
    }
    return records.sort((a, b) => b.id.localeCompare(a.id));
  }
  async function latestBackup() {
    return (await list()).find(item => item.applied && !item.restored && allowed(item.originalPath, item.target, true)) ?? null;
  }
  return {
    listBackups: () => serial(list),
    latestBackup: () => serial(latestBackup),
    change: ({ path, target, operation, transform }) => serial(() => locked(async () => {
      if (!allowed(path, target)) throw Object.assign(new Error('Unsupported configuration path'), { status: 400 });
      const { bytes, mode } = await snapshot(path);
      const after = transform ? transform(bytes) : bytes;
      if (target) await absent(target);
      const latest = (await list())[0];
      const timestamp = new Date(Math.max(Date.now(), latest ? Date.parse(latest.timestamp) + 1 : 0)).toISOString();
      const id = `${timestamp.replaceAll(':', '-')}-${randomUUID()}`;
      const dir = join(root, id);
      await privateDir(dir, true);
      const backupPath = join(dir, 'original');
      const manifest = { id, timestamp, originalPath: path, backupPath, target: target ?? null, operation,
        mode, sha256: digest(bytes), afterSha256: digest(after) };
      await exclusiveWrite(backupPath, bytes);
      await exclusiveWrite(join(dir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2)));
      if (target) await move(path, target, manifest.sha256);
      else await replace(path, after, mode, manifest.sha256);
      await exclusiveWrite(join(dir, 'applied'), Buffer.alloc(0));
      return manifest;
    })),
    restoreLastBackup: expectedId => serial(() => locked(async () => {
      const record = await latestBackup();
      if (!record) return null;
      const { id, originalPath, target, mode, sha256, afterSha256 } = record;
      if (expectedId !== undefined && expectedId !== id) throw conflict('The latest backup changed. Rescan before restoring.');
      const dir = join(root, id);
      const { bytes } = await snapshot(join(dir, 'original'));
      if (digest(bytes) !== sha256) throw conflict('Backup checksum mismatch');
      if (target) await move(target, originalPath, afterSha256);
      else await replace(originalPath, bytes, mode, afterSha256);
      await exclusiveWrite(join(dir, 'restored'), Buffer.alloc(0));
      return record;
    })),
  };
}
