const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { homedir, tmpdir } = require('node:os');
const { crc32 } = require('node:zlib');
const { randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { text } = require('node:stream/consumers');
const busboy = require('busboy');
const yazl = require('yazl');
const yauzl = require('yauzl');
const { MAX_BACKUP_BYTES, parseBackup, previewBackup, restoreBackup, validateSelection } = require('./backup');

const rollout = /^rollout-(\d{4})-(\d{2})-(\d{2})T\d{2}-\d{2}-\d{2}-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/i;
const nativeIds = sessions => new Set(sessions.filter(s => s.provider === 'codex' && s.resumeHandle).map(s => s.resumeHandle));
const profile = server => path.resolve(server.providerOptions?.codex?.codexHome || process.env.CODEX_HOME || path.join(homedir(), '.codex'));

// Bound discovery to the two Codex rollout stores. A restored absolute transcriptPath
// can belong to another machine, so identity comes from the rollout name and header.
async function findRollouts(root, ids) {
  const found = new Map();
  async function walk(dir, depth) {
    if (found.size === ids.size) return;
    let entries;
    try {
      if (!(await fsp.lstat(dir)).isDirectory()) return;
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const item of entries) {
      const filename = path.join(dir, item.name);
      if (item.isDirectory() && depth < 3 && /^\d{2,4}$/.test(item.name)) await walk(filename, depth + 1);
      if (!item.isFile()) continue;
      const match = rollout.exec(item.name);
      if (match && ids.has(match[4]) && !found.has(match[4])) found.set(match[4], { filename });
    }
  }
  await walk(path.join(root, 'sessions'), 0);
  await walk(path.join(root, 'archived_sessions'), 0);
  return found;
}

async function snapshot(filename, id) {
  const handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) throw Error('Empty or invalid Codex transcript: ' + id);
    let pos = 0;
    const parts = [];
    while (pos < stat.size) {
      if (pos >= 32 * 1024 * 1024) throw Error('Invalid Codex session header: ' + id);
      const buf = Buffer.alloc(Math.min(65536, stat.size - pos));
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      const end = buf.subarray(0, bytesRead).indexOf(10);
      parts.push(buf.subarray(0, end < 0 ? bytesRead : end));
      pos += bytesRead;
      if (end >= 0) break;
    }
    const first = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (first.type !== 'session_meta' || first.payload?.id !== id) throw Error('Codex transcript identity mismatch: ' + id);
    // Live agents may be appending. End the snapshot on a complete JSONL record.
    let size = stat.size;
    while (size > 0) {
      const start = Math.max(0, size - 65536);
      const buf = Buffer.alloc(size - start);
      const { bytesRead } = await handle.read(buf, 0, buf.length, start);
      const newline = buf.subarray(0, bytesRead).lastIndexOf(10);
      if (newline >= 0) return { handle, size: start + newline + 1 };
      size = start;
    }
    throw Error('No complete Codex record: ' + id);
  } catch (error) { await handle.close(); throw error; }
}

async function exportWorkspace(server, manifest, response) {
  const ids = nativeIds(manifest.sessions);
  const found = await findRollouts(profile(server), ids);
  const zip = new yazl.ZipFile();
  zip.on('error', error => zip.outputStream.destroy(error));
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'workspace.json');
  for (const [id, { filename }] of found) {
    zip.addReadStreamLazy('codex/' + path.basename(filename), cb => {
      snapshot(filename, id).then(({ handle, size }) => {
        const stream = handle.createReadStream({ end: size - 1 });
        stream.on('error', error => zip.outputStream.destroy(error));
        const abort = () => stream.destroy();
        zip.outputStream.once('close', abort);
        stream.once('close', () => zip.outputStream.off('close', abort));
        cb(null, stream);
      }, cb);
    });
  }
  response.setHeader('Content-Type', 'application/zip');
  response.setHeader('Content-Disposition', 'attachment; filename="clideck-backup-' + manifest.createdAt.replace(/[:.]/g, '-') + '.zip"');
  response.setHeader('X-CliDeck-Missing-Transcripts', String(ids.size - found.size));
  const sent = pipeline(zip.outputStream, response);
  zip.end();
  await sent;
}

async function receiveArchive(req, filename) {
  const parser = busboy({ headers: req.headers, limits: { files: 1, fields: 1, fieldSize: MAX_BACKUP_BYTES, parts: 3 } });
  let selection, write, failure;
  parser.on('file', (key, stream) => {
    if (key !== 'backup') { failure = Error('Expected a backup ZIP.'); stream.resume(); return; }
    write = pipeline(stream, fs.createWriteStream(filename, { flags: 'wx', mode: 0o600 })).catch(error => { failure = error; parser.destroy(error); });
  });
  parser.on('field', (key, value, info) => {
    try {
      if (key !== 'selection' || info.valueTruncated) throw Error('Invalid selection.');
      selection = JSON.parse(value);
    } catch (error) { failure = error; }
  });
  for (const event of ['partsLimit', 'filesLimit', 'fieldsLimit']) parser.on(event, () => { failure = Error('Unexpected upload field.'); });
  try { await pipeline(req, parser); } finally { await write; }
  if (failure) throw failure;
  if (!write) throw Error('Choose a backup ZIP.');
  return selection;
}

async function openArchive(filename) {
  const zip = await yauzl.openPromise(filename, { autoClose: false, strictFileNames: true });
  try {
    let manifest;
    const entries = new Map();
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName === 'workspace.json' && !manifest && entry.uncompressedSize <= MAX_BACKUP_BYTES) {
        manifest = JSON.parse(await text(await zip.openReadStreamPromise(entry)));
        continue;
      }
      const match = entry.fileName.startsWith('codex/') && rollout.exec(entry.fileName.slice(6));
      if (!match || entries.has(match[4]) || entries.size >= 10000) throw Error('Invalid entry in backup ZIP.');
      entries.set(match[4], { entry, match });
    }
    const parsed = parseBackup(manifest);
    const ids = nativeIds(parsed.sessions);
    for (const id of entries.keys()) if (!ids.has(id)) throw Error('Unreferenced conversation in backup ZIP.');
    return { manifest, parsed, entries, zip };
  } catch (error) { zip.close(); throw error; }
}

async function destination(root, match) {
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  let dir = root;
  for (const name of ['sessions', ...match.slice(1, 4)]) {
    dir = path.join(dir, name);
    try { await fsp.mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await fsp.lstat(dir)).isDirectory()) throw Error('Invalid Codex session directory.');
  }
  return path.join(dir, match[0]);
}

async function restoreConversations(server, archive, selection) {
  validateSelection(archive.parsed, selection);
  const selected = archive.manifest.sessions.filter(s => selection.sessions.includes(s.id) && s.provider === 'codex' && s.resumeHandle);
  const eligible = selected.filter(s => {
    const current = server.persistence.get(s.id);
    return !current || (current.provider === 'codex' && current.resumeHandle === s.resumeHandle);
  });
  const ids = nativeIds(eligible), root = profile(server);
  const existing = await findRollouts(root, ids);
  const staged = [], added = [], locations = new Map();
  let committed = false;
  try {
    for (const id of ids) {
      if (existing.has(id)) {
        locations.set(id, existing.get(id).filename);
        continue;
      }
      const record = archive.entries.get(id);
      if (!record) continue;
      const dest = await destination(root, record.match);
      const temp = dest + '.' + randomUUID() + '.tmp';
      staged.push({ temp, dest });
      let checksum = 0;
      const verifier = new Transform({ transform(chunk, _, cb) { checksum = crc32(chunk, checksum); cb(null, chunk); } });
      await pipeline(await archive.zip.openReadStreamPromise(record.entry), verifier, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      if (checksum !== record.entry.crc32) throw Error('Damaged Codex transcript: ' + id);
      const checked = await snapshot(temp, id);
      await checked.handle.close();
      if (checked.size !== record.entry.uncompressedSize) throw Error('Incomplete Codex transcript: ' + id);
      locations.set(id, dest);
    }
    for (const { temp, dest } of staged) {
      try { await fsp.link(temp, dest); added.push(dest); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    for (const session of eligible) if (locations.has(session.resumeHandle)) session.transcriptPath = locations.get(session.resumeHandle);
    const result = restoreBackup(server, archive.manifest, selection);
    committed = true;
    result.applyPlugins = selection.settings.includes('plugins');
    for (const session of eligible) {
      const local = locations.get(session.resumeHandle);
      if (!local) result.warnings.push('Missing Codex conversation for ' + (session.name || session.id) + '. Copy its rollout from the old computer to resume.');
      else if (!server.sessions.has(session.id) && server.persistence.get(session.id)?.transcriptPath !== local) {
        server.persistence.update(session.id, { transcriptPath: local }, true);
      }
    }
    return result;
  } finally {
    for (const file of staged) await fsp.rm(file.temp, { force: true });
    if (!committed) for (const filename of added) await fsp.rm(filename, { force: true });
  }
}

async function readWorkspace(server, req, preview) {
  const dir = await fsp.mkdtemp(path.join(tmpdir(), 'clideck-restore-'));
  let archive;
  try {
    const file = path.join(dir, 'backup.zip');
    const selection = await receiveArchive(req, file);
    archive = await openArchive(file);
    if (!preview) return await restoreConversations(server, archive, selection);
    const result = previewBackup(server, archive.manifest);
    const missing = archive.parsed.sessions.filter(s => s.provider === 'codex' && s.resumeHandle && !archive.entries.has(s.resumeHandle));
    if (missing.length) result.warnings.push('No Codex conversation in this backup for: ' + missing.map(s => s.name || s.id).join(', '));
    return result;
  } finally {
    archive?.zip.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { exportWorkspace, readWorkspace };
