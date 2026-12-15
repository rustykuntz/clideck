const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { crc32 } = require('node:zlib');
const { randomUUID, createHash } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { text } = require('node:stream/consumers');
const busboy = require('busboy');
const yazl = require('yazl');
const yauzl = require('yauzl');
const { MAX_BACKUP_BYTES, parseBackup, previewBackup, restoreBackup, validateSelection } = require('./backup');

const { getProvider } = require('./providers');
const { nativeFile, nativeKey, portable, findNativeFiles, profile, retainedFile, recoveryBucket } = require('./native-history');
const { createInterface } = require('node:readline');

async function snapshot(filename, record) {
  const id = record.resumeHandle;
  const handle = await fsp.open(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || !stat.size) throw Error('Empty or invalid conversation transcript: ' + id);
    let pos = 0;
    const parts = [];
    while (pos < stat.size) {
      if (pos >= 32 * 1024 * 1024) throw Error('Invalid conversation header: ' + id);
      const buf = Buffer.alloc(Math.min(65536, stat.size - pos));
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      const end = buf.subarray(0, bytesRead).indexOf(10);
      parts.push(buf.subarray(0, end < 0 ? bytesRead : end));
      pos += bytesRead;
      if (end >= 0) break;
    }
    const first = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (record.provider === 'codex' && (first.type !== 'session_meta' || first.payload?.id !== id)) throw Error('Codex transcript identity mismatch: ' + id);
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
    throw Error('No complete conversation record: ' + id);
  } catch (error) { await handle.close(); throw error; }
}

async function exportWorkspace(server, manifest, response) {
  await server.nativeSeed;
  const found = await findNativeFiles(server, manifest.sessions);
  const histories = new Set();
  const providerCounts = new Map();
  for (const session of manifest.sessions) {
    const group = getProvider(session.provider) ? session.provider : 'other';
    providerCounts.set(group, (providerCounts.get(group) || 0) + 1);
    const filename = server.transcriptStore.path(session.id);
    const stat = filename && await fsp.lstat(filename).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat?.isFile() && stat.size) {
      histories.add(session.id);
      found.set('history:' + session.id, { name: 'history/' + session.id + '.jsonl', filename, resumeHandle: session.id });
    }
    if (!portable(session)) continue;
    const key = nativeKey(session);
    const native = found.get(key);
    if (native) await server.nativeHistory.capture(session, native.filename);
    else await server.nativeHistory.pending.get(session.id)?.done;
    const retained = await retainedFile(server, session);
    if (retained) found.set(key, { ...retained, name: native?.name || retained.name });
  }
  const missing = manifest.sessions.filter(s => (portable(s) || s.provider === 'claude-code' && histories.has(s.id)) && !found.has(nativeKey(s)));
  const recovered = missing.filter(s => histories.has(s.id) && recoveryHandle(s));
  const zip = new yazl.ZipFile();
  zip.on('error', error => zip.outputStream.destroy(error));
  zip.addBuffer(Buffer.from(JSON.stringify(manifest)), 'workspace.json');
  for (const record of found.values()) {
    zip.addReadStreamLazy(record.name, cb => {
      snapshot(record.filename, record).then(({ handle, size }) => {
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
  response.setHeader('X-CliDeck-Session-Counts', JSON.stringify(Object.fromEntries(providerCounts)));
  response.setHeader('X-CliDeck-Missing-Transcripts', String(missing.length - recovered.length));
  response.setHeader('X-CliDeck-Message-Recoveries', String(recovered.length));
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
      const history = /^history\/([A-Za-z0-9_-]{1,100})\.jsonl$/.exec(entry.fileName);
      const record = history ? { provider: 'history', resumeHandle: history[1] } : nativeFile(entry.fileName);
      if (!record || entries.has(nativeKey(record)) || entries.size >= 20000) throw Error('Invalid entry in backup ZIP.');
      entries.set(nativeKey(record), { entry, ...record });
    }
    const parsed = parseBackup(manifest);
    const ids = new Set(parsed.sessions.filter(portable).map(nativeKey));
    for (const session of parsed.sessions) ids.add('history:' + session.id);
    for (const id of entries.keys()) if (!ids.has(id)) throw Error('Unreferenced conversation in backup ZIP.');
    return { manifest, parsed, entries, zip };
  } catch (error) { zip.close(); throw error; }
}

async function destination(root, parts) {
  await fsp.mkdir(root, { recursive: true, mode: 0o700 });
  let dir = root;
  for (const name of parts.slice(0, -1)) {
    dir = path.join(dir, name);
    try { await fsp.mkdir(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!(await fsp.lstat(dir)).isDirectory()) throw Error('Invalid native session directory.');
  }
  return path.join(dir, parts.at(-1));
}

function recoveryHandle(session) {
  if (session.provider !== 'claude-code') return null;
  if (session.resumeHandle) return nativeFile('claude/clideck/' + session.resumeHandle + '.jsonl')?.resumeHandle;
  // Older CliDeck sessions can contain messages but no provider ID. A stable
  // UUID makes repeat imports and separately restored copies agree.
  if (nativeFile('claude/clideck/' + session.id + '.jsonl')) return session.id;
  const hash = createHash('sha256').update('clideck-claude-history/' + session.id).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

async function extract(archive, record, temp) {
  let checksum = 0;
  const verify = new Transform({ transform(chunk, _, cb) { checksum = crc32(chunk, checksum); cb(null, chunk); } });
  await pipeline(await archive.zip.openReadStreamPromise(record.entry), verify, fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
  if (checksum !== record.entry.crc32) throw Error('Damaged conversation transcript: ' + record.resumeHandle);
  const checked = await snapshot(temp, record);
  await checked.handle.close();
  if (checked.size !== record.entry.uncompressedSize) throw Error('Incomplete conversation transcript: ' + record.resumeHandle);
}

async function* savedMessages(filename) {
  const input = fs.createReadStream(filename);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const message = JSON.parse(line);
      if (!['agent', 'user'].includes(message?.role) || typeof message.text !== 'string' || !message.text.length) throw Error('Invalid saved CliDeck message.');
      yield message;
    }
  } finally { lines.close(); input.destroy(); }
}

// Only used when the provider file is gone. Keep the recorded speaker, text,
// timestamp and order. A provenance record travels with subsequent backups.
async function* claudeMessages(filename, session) {
  yield JSON.stringify({ type: 'clideck-recovery', source: 'saved-messages', sessionId: session.resumeHandle }) + '\n';
  let parentUuid = null;
  for await (const { role, text, ts } of savedMessages(filename)) {
    const uuid = randomUUID();
    const type = role === 'agent' ? 'assistant' : 'user';
    const message = type === 'assistant'
      ? { role: type, type: 'message', id: 'msg_' + uuid, content: [{ type: 'text', text }] }
      : { role: type, content: text };
    yield JSON.stringify({ parentUuid, uuid, type, sessionId: session.resumeHandle, cwd: session.cwd,
      ...(Number.isFinite(ts) && Number.isFinite(new Date(ts).getTime()) && { timestamp: new Date(ts).toISOString() }), isSidechain: false, userType: 'external', message }) + '\n';
    parentUuid = uuid;
  }
}

async function restoreConversations(server, archive, selection) {
  validateSelection(archive.parsed, selection);
  const selected = new Set(selection.sessions);
  const eligible = archive.manifest.sessions.filter(session => {
    if (!selected.has(session.id)) return false;
    const current = server.persistence.get(session.id);
    return !current || nativeKey(current) === nativeKey(session)
      || (!session.resumeHandle && current.provider === session.provider && current.resumeHandle === recoveryHandle(session));
  });
  const existing = await findNativeFiles(server, eligible.map(s => s.resumeHandle ? s : { ...s, resumeHandle: recoveryHandle(s) }));
  const staged = [], added = [], locations = new Map(), warnings = [];
  let committed = false;
  function stage(dest) {
    const temp = dest + '.' + randomUUID() + '.tmp';
    staged.push({ temp, dest });
    return temp;
  }
  try {
    for (const session of eligible) {
      const history = archive.entries.get('history:' + session.id);
      const destHistory = server.transcriptStore.path(session.id);
      let messages;
      if (destHistory && fs.existsSync(destHistory)) messages = destHistory;
      else if (history) {
        messages = stage(destHistory);
        await extract(archive, history, messages);
        for await (const message of savedMessages(messages)) { /* validate all records before commit */ }
      }
      if (!session.resumeHandle && messages && recoveryHandle(session)) session.resumeHandle = recoveryHandle(session);
      if (!portable(session)) continue;
      const id = nativeKey(session);
      if (existing.has(id)) { locations.set(id, existing.get(id).filename); continue; }
      if (!locations.has(id)) {
        const record = archive.entries.get(id);
        const retained = await retainedFile(server, session);
        if (record || retained) {
          const dest = await destination(profile(server, session.provider), (retained || record).parts);
          const temp = stage(dest);
          if (retained) {
            const { handle, size } = await snapshot(retained.filename, retained);
            await pipeline(handle.createReadStream({ end: size - 1 }), fs.createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
          } else await extract(archive, record, temp);
          locations.set(id, dest);
        } else if (messages && recoveryHandle(session)) {
          const dest = await destination(profile(server, session.provider), ['projects', recoveryBucket(session), session.resumeHandle + '.jsonl']);
          await pipeline(claudeMessages(messages, session), fs.createWriteStream(stage(dest), { flags: 'wx', mode: 0o600 }));
          locations.set(id, dest);
          warnings.push((session.name || session.id) + ' can continue from saved CliDeck messages. Original Claude tool records and attachments were unavailable.');
        } else warnings.push('Original conversation unavailable for ' + (session.name || session.id) + '.');
      }
    }
    for (const { temp, dest } of staged) {
      try { await fsp.link(temp, dest); added.push(dest); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    for (const session of eligible) if (locations.has(nativeKey(session))) session.transcriptPath = locations.get(nativeKey(session));
    const result = restoreBackup(server, archive.manifest, selection);
    committed = true;
    result.applyPlugins = selection.settings.includes('plugins');
    result.warnings.push(...warnings);
    for (const session of eligible) {
      if (added.includes(server.transcriptStore.path(session.id))) server.transcriptStore.refresh(session.id);
      const local = locations.get(nativeKey(session));
      if (local) {
        if (!server.sessions.has(session.id) && server.persistence.get(session.id)?.transcriptPath !== local) {
          server.persistence.update(session.id, { resumeHandle: session.resumeHandle, transcriptPath: local }, true);
        }
        await server.nativeHistory.capture(session, local);
      }
    }
    if (added.length) server.broadcast({ type: 'transcript.cache', cache: server.transcriptStore.getCache() });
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
    const missing = archive.parsed.sessions.filter(s => (portable(s) || s.provider === 'claude-code' && archive.entries.has('history:' + s.id)) && !archive.entries.has(nativeKey(s)));
    for (const session of missing) {
      const recoverable = recoveryHandle(session) && archive.entries.has('history:' + session.id);
      result.warnings.push((session.name || session.id) + (recoverable
        ? ' can continue from recorded messages. Original Claude tool records and attachments are unavailable.'
        : ' has no native conversation in this backup.'));
    }
    return result;
  } finally {
    archive?.zip.close();
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { exportWorkspace, readWorkspace };
