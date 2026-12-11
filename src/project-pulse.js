const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { isAllowedWebSocketOrigin, isLoopbackAddress } = require('./security');
const { resolveLiveCaller } = require('./session-agents');

const PAGE_SIZE = 50;
const KEEP_ENTRIES = 500;
const TAGS = ['DECISION', 'BLOCKED', 'DONE', 'ALERT'];

function singleLine(value) {
  if (typeof value !== 'string') return '';
  return stripVTControlCharacters(value).replace(/[\s\x00-\x1f\x7f-\x9f]+/gu, ' ').trim();
}

function cursor(value) {
  if (value == null) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Invalid Pulse entry ID.');
  return Number(value);
}

class ProjectPulse {
  constructor(dataDir) {
    this.dir = join(dataDir, 'pulse');
  }

  file(projectId) {
    return join(this.dir, Buffer.from(projectId).toString('hex') + '.json');
  }

  entries(projectId) {
    try {
      return JSON.parse(readFileSync(this.file(projectId), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  page(projectId, since, before) {
    const rows = this.entries(projectId).filter(row =>
      (since === undefined || row.id > since) && (before === undefined || row.id < before));
    return { entries: rows.slice(0, PAGE_SIZE), hasMore: rows.length > PAGE_SIZE };
  }

  post(projectId, name, tag, text) {
    const message = singleLine(text);
    if (!TAGS.includes(tag)) throw Error('Use DECISION, BLOCKED, DONE or ALERT.');
    if (!message || [...message].length > 100) throw Error('Use a Pulse message of 1–100 characters.');
    const agent = [...singleLine(name).replace(/\|/g, '/')].slice(0, 32).join('');
    // One engine owns its data directory. Read and replace without yielding between concurrent posts.
    const rows = this.entries(projectId);
    const entry = { id: (rows[0]?.id || 0) + 1, at: Date.now(), agent, tag, message };
    const path = this.file(projectId);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = path + '.tmp';
    writeFileSync(temp, JSON.stringify([entry, ...rows.slice(0, KEEP_ENTRIES - 1)]), { mode: 0o600 });
    renameSync(temp, path);
    return entry.id;
  }

  remove(projectId) {
    rmSync(this.file(projectId), { force: true });
  }
}

async function handlePulseHttp(server, req, res, readJson, sendJson) {
  res.setHeader('Cache-Control', 'no-store');
  if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, server.host)
    || req.headers['sec-fetch-site'] === 'cross-site') return sendJson(res, 403, { error: 'Origin forbidden.' });
  const query = new URL(req.url, 'http://localhost').searchParams;
  const post = req.method === 'POST';
  if (!post && req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
  if (post && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
    return sendJson(res, 415, { error: 'Expected JSON.' });
  }
  try {
    const body = post ? await readJson(req, 4096) : null;
    let projectId = query.get('projectId');
    let caller;
    if (post || query.has('callerSessionId')) {
      if (!isLoopbackAddress(req.socket?.remoteAddress)) return sendJson(res, 403, { error: 'local_only' });
      caller = resolveLiveCaller(server.persistence.list(), server.sessions, post ? body?.callerSessionId : query.get('callerSessionId'));
      if (!caller) return sendJson(res, 404, { error: 'unknown_caller' });
      projectId = caller.entry.projectId;
    }
    if (!server.getProject(projectId)) return sendJson(res, 404, { error: 'Pulse requires a CliDeck project.' });
    if (!post) return sendJson(res, 200, server.pulse.page(projectId, cursor(query.get('since')), cursor(query.get('before'))));
    const id = server.pulse.post(projectId, caller.entry.name || caller.entry.id, body.tag, body.message);
    server.broadcast({ type: 'pulse.updated', projectId });
    return sendJson(res, 200, { id });
  } catch (error) {
    sendJson(res, 400, { error: error.message });
  }
}

module.exports = { ProjectPulse, handlePulseHttp };
