const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { homedir } = require('node:os');
const { randomUUID } = require('node:crypto');
const { within } = require('./archive-source');

const rollout = /^rollout-(\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2}-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const claudeFile = /^([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const projectBucket = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,254}$/;
const portable = s => (s.provider === 'codex' || s.provider === 'claude-code') && s.resumeHandle;
const nativeKey = s => s.provider + ':' + s.resumeHandle;

function profile(server, provider) {
  return provider === 'codex'
    ? path.resolve(server.providerOptions?.codex?.codexHome || process.env.CODEX_HOME || path.join(homedir(), '.codex'))
    : path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'));
}

// Use native filenames for identity. Saved absolute paths may belong to another machine.
function nativeFile(name) {
  const [kind, ...parts] = name.split('/');
  if (kind === 'codex' && parts.length === 1) {
    const m = rollout.exec(parts[0]);
    if (m) return { provider: 'codex', resumeHandle: m[4], parts: ['sessions', ...m.slice(1, 4), m[0]] };
  }
  if (kind === 'claude' && parts.length === 2 && projectBucket.test(parts[0])) {
    const m = claudeFile.exec(parts[1]);
    if (m) return { provider: 'claude-code', resumeHandle: m[1], parts: ['projects', ...parts] };
  }
  return null;
}

async function listDirectory(dir) {
  try {
    if ((await fsp.lstat(dir)).isDirectory()) return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return [];
}

async function findNativeFiles(server, sessions) {
  const wanted = new Set(sessions.filter(portable).map(nativeKey));
  const found = new Map();
  function consider(filename, name) {
    const record = nativeFile(name);
    if (!record) return;
    const key = nativeKey(record);
    if (wanted.delete(key)) found.set(key, { ...record, filename, name });
  }
  async function walkRollouts(dir, depth) {
    if (!wanted.size) return;
    for (const item of await listDirectory(dir)) {
      const filename = path.join(dir, item.name);
      if (item.isDirectory() && depth < 3 && /^\d{2,4}$/.test(item.name)) await walkRollouts(filename, depth + 1);
      else if (item.isFile()) consider(filename, 'codex/' + item.name);
    }
  }
  if (sessions.some(s => s.provider === 'codex' && s.resumeHandle)) {
    const root = profile(server, 'codex');
    await walkRollouts(path.join(root, 'sessions'), 0);
    await walkRollouts(path.join(root, 'archived_sessions'), 0);
  }
  if (sessions.some(s => s.provider === 'claude-code' && s.resumeHandle)) {
    const projects = path.join(profile(server, 'claude-code'), 'projects');
    for (const bucket of await listDirectory(projects)) {
      if (!wanted.size) break;
      if (!bucket.isDirectory() || !projectBucket.test(bucket.name)) continue;
      const dir = path.join(projects, bucket.name);
      for (const item of await listDirectory(dir)) {
        if (item.isFile()) consider(path.join(dir, item.name), 'claude/' + bucket.name + '/' + item.name);
      }
    }
  }
  return found;
}

function recoveryBucket(session) {
  const saved = path.basename(path.dirname(session.transcriptPath || ''));
  if (projectBucket.test(saved) && saved !== '.') return saved;
  return path.resolve(session.cwd).replace(/[^A-Za-z0-9]/g, '-').slice(0, 200) || 'clideck';
}

function retainedDirectory(server, id) {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw Error('Invalid session ID.');
  return path.join(server.persistence.dataDir, 'native-history', id);
}

function fromFilename(session, filename, bucket) {
  const base = path.basename(filename);
  const name = session.provider === 'codex' ? 'codex/' + base : 'claude/' + bucket + '/' + base;
  const record = nativeFile(name);
  return record && nativeKey(record) === nativeKey(session) ? { ...record, name, filename } : null;
}

async function retainedFile(server, session) {
  const dir = retainedDirectory(server, session.id);
  for (const item of await listDirectory(dir)) {
    if (!item.isFile()) continue;
    const record = fromFilename(session, path.join(dir, item.name), recoveryBucket(session));
    if (record) return record;
  }
}

// Keep the provider's original inode across cleanup. Separate volumes use an
// atomic copy refreshed at subsequent hooks. Both paths follow provider rewrites.
class NativeHistory {
  constructor(server) {
    this.server = server;
    this.pending = new Map();
  }

  capture(session, filename = session?.transcriptPath, root) {
    if (!session || !portable(session) || !filename || !path.isAbsolute(filename)) return;
    const record = fromFilename(session, filename, path.basename(path.dirname(filename)));
    if (!record) return;
    const job = { session, filename, root: root || profile(this.server, session.provider) };
    const running = this.pending.get(session.id);
    if (running) { running.next = job; return running.done; }
    const state = { next: job };
    this.pending.set(session.id, state);
    state.done = (async () => {
      try {
        while (state.next) {
          const current = state.next;
          state.next = null;
          try { await this.keep(current); }
          catch (error) {
            if (error.code !== 'ENOENT') console.warn('Could not retain session history for %s: %s', session.id, error.message);
          }
        }
      } finally { this.pending.delete(session.id); }
    })();
    return state.done;
  }

  async keep({ session, filename, root }) {
    const [actual, profileRoot] = await Promise.all([fsp.realpath(filename), fsp.realpath(root)]);
    if (!within(profileRoot, actual) || path.basename(actual) !== path.basename(filename)) return;
    const src = await fsp.stat(actual);
    if (!src.isFile() || !src.size) return;
    const current = () => nativeKey(this.server.persistence.get(session.id) || {}) === nativeKey(session);
    if (!current()) return;
    const dir = retainedDirectory(this.server, session.id);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const dest = path.join(dir, path.basename(actual));
    const old = await fsp.lstat(dest).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (old && old.dev === src.dev && old.ino === src.ino) return;
    const temp = dest + '.' + randomUUID() + '.tmp';
    try {
      try { await fsp.link(actual, temp); }
      catch (error) {
        if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTSUP', 'EMLINK'].includes(error.code)) throw error;
        if (old && old.size === src.size && old.mtimeMs === Math.trunc(src.mtimeMs)) return;
        await fsp.copyFile(actual, temp, fs.constants.COPYFILE_FICLONE);
        await fsp.utimes(temp, src.atime, new Date(Math.trunc(src.mtimeMs)));
      }
      if (current()) fs.renameSync(temp, dest);
    } finally { await fsp.rm(temp, { force: true }); }
  }

  async seed() {
    const sessions = this.server.persistence.list().filter(portable);
    const found = await findNativeFiles(this.server, sessions);
    for (const session of sessions) {
      await this.capture(session, found.get(nativeKey(session))?.filename || session.transcriptPath);
    }
  }

  remove(id) { fs.rmSync(retainedDirectory(this.server, id), { recursive: true, force: true }); }
}

module.exports = { NativeHistory, nativeFile, nativeKey, portable, findNativeFiles, profile, retainedFile, recoveryBucket };
