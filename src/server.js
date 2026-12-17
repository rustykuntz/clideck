const http = require('http');
const { serverUrl } = require('./hook-url');
const { existsSync } = require('fs');
const { WebSocketServer, WebSocket } = require('ws');
const { randomUUID } = require('crypto');
const { AgentSession } = require('./session');
const {
  AskCoordinator,
  availableAskSession,
  availableSteerSession,
  listAskTargets,
  parseAskRequest,
  resolveAskTarget,
} = require('./ask');
const {
  MAX_CONTROL_BYTES,
  MAX_CONTROL_TEXT,
  hasValidControlFields,
  isKnownControlType,
} = require('./control');
const { ConfigStore } = require('./config-store');
const {
  ContentError,
  ContentStore,
  MAX_CONTENT_BYTES,
  MAX_RESOLVE_PATHS,
  serveContent,
} = require('./content-store');
const { listDirectories, makeDirectory } = require('./directories');
const { DEFAULT_DATA_DIR, SessionPersistence } = require('./persistence');
const { openProjectPath } = require('./project-open');
const { ProjectPulse, handlePulseHttp } = require('./project-pulse');
const { hasProjectId, sameSessionScope, sessionAddress } = require('./project-scope');
const {
  PromptCoordinator,
  parseAnnotateRequest,
} = require('./prompt-coordinator');
const { getProvider, listProviders } = require('./providers');
const { isAllowedWebSocketOrigin, isLoopbackAddress, isLoopbackHost } = require('./security');
const { listSessionAgents, resolveLiveCaller } = require('./session-agents');
const { servePluginStatic, serveStatic } = require('./static');
const { ServerLock } = require('./server-lock');
const { alreadyRunningLine, startupBanner, notifyUpdate } = require('./startup');
const { TranscriptStore } = require('./transcript-store');
const { TaskManager } = require('./task-manager');
const { Monitors } = require('./monitors');
const { createMonitorDelivery } = require('./monitor-delivery');
const { wakeSettings } = require('./session-wake');
const { hasNonemptyFile } = require('./transcript-file');
const { withModel, providerModels } = require('./session-model');
const { createSessionDelivery } = require('./session-delivery');
const { AgentErrors } = require('./agent-errors');
const { handleAgentErrorHttp } = require('./agent-error-http');
const { handleMonitorHttp } = require('./monitor-http');
const { PluginRequests } = require('./plugin-requests');
const { UserNotifications, handleNotificationHttp } = require('./user-notifications');
const { SessionArchive } = require('./session-archive');
const { MAX_UPLOAD_BYTES, UploadError, saveUpload } = require('./upload');
const { checkCommandAvailability } = require('./availability');
const { ENGINE_BUILD_VERSION } = require('./build-version');
const { createUiVersion } = require('./ui-version');
const { createCustomCommandProvider, parseCommand, augmentedPath } = require('./custom-command');
const { PluginManager } = require('./plugin-manager');
const { createAgentSessionGuide } = require('./agent-session-guide');
const { PluginHttp } = require('./plugin-http');
const { NativeHistory } = require('./native-history');
const { exportWorkspace, readWorkspace } = require('./portable-backup');
const { MAX_BACKUP_BYTES, createBackup, previewBackup, restoreBackup } = require('./backup');

const HOOK_ROUTE_RE = /^\/hooks\/([^/]+)\/(start|stop|idle|session-start|session-end|menu|context|user)$/;
const MAX_SHOW_REQUEST_BYTES = MAX_CONTENT_BYTES * 6 + 16 * 1024;

function readJson(req, limit = 100 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bytes += Buffer.byteLength(chunk);
      if (bytes > limit) {
        tooLarge = true;
        body = '';
        reject(new Error('Request too large.'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendPromptResult(res, result) {
  if (result.ok) {
    sendJson(res, 200, result);
    return;
  }
  const timeout = result.error === 'timeout';
  sendJson(res, timeout ? 504 : 409, {
    ...result,
    message: timeout
      ? 'Prompt timed out.'
      : result.error === 'cancelled'
        ? 'User dismissed the question without answering. No option was selected.'
        : 'Session closed before the prompt was answered.',
  });
}

class HeadlessServer {
  constructor(options = {}) {
    this.host = options.host || '127.0.0.1';
    this.port = Number(options.port ?? 4000);
    this.cwd = options.cwd || process.cwd();
    this.commands = {
      'claude-code': options.command || 'claude',
      ...(options.commands || {}),
    };
    this.providerOptions = options.providerOptions || {};
    this.availabilityService = options.availabilityService || checkCommandAvailability;
    this.providerInstalls = new Map();
    this.directoryService = options.directoryService || { listDirectories, makeDirectory };
    this.openProjectPath = options.openProjectPath || openProjectPath;
    this.autoSaveMs = Math.max(0, Number(options.autoSaveMs ?? 30_000));
    this.now = options.now || (() => new Date().toISOString());
    this.autoSaveTimer = null;
    this.serverLock = options.serverLock || null;
    this.sessions = new Map();
    // Persistence and the CLI lock create the directory; capture first use before either does.
    const dataDir = options.dataDir || options.persistence?.dataDir || DEFAULT_DATA_DIR;
    const freshInstall = options.freshInstall ?? !existsSync(dataDir);
    this.persistence = options.persistence || new SessionPersistence({
      dataDir: options.dataDir,
      debounceMs: options.persistenceDebounceMs,
    });
    this.configStore = options.configStore || new ConfigStore({
      dataDir: options.dataDir || this.persistence.dataDir,
      freshInstall,
    });
    this.nativeHistory = new NativeHistory(this);
    this.transcriptStore = options.transcriptStore || new TranscriptStore({
      dataDir: options.dataDir || this.persistence.dataDir,
      validIds: this.persistence.list().map((entry) => entry.id),
      onLatestEntry: (id, message) => {
        // Older registries can recover the sidebar time from the transcript tail already loaded.
        const field = message.role === 'user' ? 'lastUserAt' : 'lastAgentAt';
        if (message.ts > 0 && !this.persistence.get(id)?.[field]) {
          this.persistence.update(id, { [field]: message.ts });
        }
      },
    });
    this.contentStore = options.contentStore || new ContentStore({
      dataDir: this.persistence.dataDir,
    });
    if (typeof this.contentStore.restoreSessions === 'function') {
      const repaired = this.contentStore.restoreSessions(this.persistence.list());
      for (const [sessionId, assets] of repaired) {
        this.persistence.setAssets(sessionId, assets);
      }
    }
    this.pulse = new ProjectPulse(this.persistence.dataDir);
    this.clients = new Set();
    this.taskManager = options.taskManager || new TaskManager({ sessions: () => {
      const projects = this.configStore.get().projects || [];
      return this.persistence.list().map(entry => ({ id: entry.id, name: entry.name,
        project: projects.find(p => p.id === entry.projectId)?.name
          || String(entry.cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'No project',
        pid: this.sessions.get(entry.id)?.closed ? null : this.sessions.get(entry.id)?.terminal?.pid }));
    } });
    this.transcriptSearches = new WeakMap();
    this.archive = new SessionArchive({ dataDir: this.persistence.dataDir,
      now: this.now, onStatus: event => this.broadcast(event) });
    this.archive.configure(this.configStore.get().archive);
    this.updates = options.updates || null;
    this.uiVersion = options.uiVersion || createUiVersion();
    this.pluginManager = options.pluginManager || new PluginManager({
      dataDir: this.persistence.dataDir,
      configStore: this.configStore,
      engineVersion: ENGINE_BUILD_VERSION,
      bundledDir: options.bundledPluginsDir,
      catalogDir: options.pluginCatalogDir,
      capabilities: { sessionSteer: true, boundedTurns: true },
      onUnavailable: id => this.pluginRequests?.stopPlugin(id),
      onChange: (plugins) => this.broadcast({ type: 'plugins', plugins }),
      onClientEvent: (event) => this.broadcast(event),
      onCoreCall: (pluginId, method, args) => this.pluginCoreCall(pluginId, method, args),
    });
    this.pluginHttp = new PluginHttp({
      host: this.host,
      manager: this.pluginManager,
      persistence: this.persistence,
      sessions: this.sessions,
    });
    this.askCoordinator = options.askCoordinator
      || new AskCoordinator((event) => this.broadcast(event), reply => this.reportLateReply(reply));
    this.agentErrors = new AgentErrors({ dataDir: this.persistence.dataDir,
      deliver: createSessionDelivery(this), onChange: event => this.broadcast(event),
      isRelevant: row => Boolean(this.persistence.get(row.sessionId)) && (row.key.startsWith('monitor:')
        ? this.monitors.rows.some(m => row.key.startsWith(`monitor:${m.id}:`))
        : row.key.startsWith('content:') ? Boolean(this.contentStore.get(row.key.slice(8))) : true),
      ...options.agentErrorOptions });
    this.monitors = options.monitors || new Monitors({
      dataDir: this.persistence.dataDir,
      deliver: createMonitorDelivery(this),
      targetExists: id => Boolean(this.persistence.get(id)),
      describe: id => {
        const entry = this.persistence.get(id);
        if (!entry) return { sessionName: '', projectName: 'Missing session' };
        const projects = this.configStore.get().projects || [];
        return { sessionName: entry.name || entry.id, projectName: projects.find(p => p.id === entry.projectId)?.name
          || String(entry.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'No project' };
      },
      environment: m => ({ ...process.env, PATH: augmentedPath(),
        CLIDECK_SESSION_ID: m.creatorSessionId || m.sessionId, CLIDECK_MONITOR_ID: m.id, CLIDECK_URL: this.address().httpUrl,
        CLIDECK_PORT: String(this.port) }),
      onChange: event => this.broadcast(event),
      reportError: value => this.agentErrors.report(value),
      clearError: key => this.agentErrors.clear(key),
      ...options.monitorOptions,
    });
    this.pluginRequests = new PluginRequests(this);
    this.notifications = new UserNotifications({ dataDir: this.persistence.dataDir, onChange: event => this.broadcast(event) });
    this.promptCoordinator = options.promptCoordinator
      || new PromptCoordinator((event) => this.broadcast(event));
    this.closing = false;
    this.closePromise = null;
    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res).catch(error => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'operation_failed', message: error.message });
      else res.destroy();
    }));
    this.webSocketServer = new WebSocketServer({
      server: this.httpServer,
      maxPayload: MAX_CONTROL_BYTES,
      verifyClient: ({ origin, req }) => (
        isAllowedWebSocketOrigin(origin, req.headers.host, this.host)
      ),
    });
    this.webSocketServer.on('connection', (socket) => this.handleConnection(socket));
  }

  async listen() {
    await this.pluginManager.start();
    this.nativeSeed = this.nativeHistory.seed().catch(error => console.warn('Could not retain existing conversations:', error.message));
    return new Promise((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.off('error', reject);
        this.port = this.httpServer.address().port;
        this.startAutoSave();
        this.monitors.start?.();
        this.agentErrors.start();
        resolve(this.address());
      });
    });
  }

  address() {
    return {
      host: this.host,
      port: this.port,
      url: serverUrl(this.host, this.port).replace(/^http:/, 'ws:'),
      httpUrl: serverUrl(this.host, this.port),
    };
  }

  broadcast(event) {
    this.pluginManager?.emitCoreEvent?.(event);
    const message = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
  }

  startAutoSave() {
    if (this.autoSaveTimer || !this.autoSaveMs) return;
    this.autoSaveTimer = setInterval(() => this.saveState('auto'), this.autoSaveMs);
    this.autoSaveTimer.unref?.();
  }

  saveState(reason) {
    const count = this.persistence.list().length;
    if (!count) return null;
    let event;
    try {
      this.persistence.flush();
      event = {
        type: 'sessions.saved',
        success: true,
        reason,
        savedAt: this.now(),
        count,
      };
    } catch (error) {
      event = {
        type: 'sessions.saved',
        success: false,
        reason,
        savedAt: this.now(),
        count,
        error: error.message,
      };
    }
    this.broadcast(event);
    return event;
  }

  persistAssets(sessionId) {
    if (this.persistence.has(sessionId)) {
      this.persistence.setAssets(sessionId, this.contentStore.metadata(sessionId));
    }
  }

  publishContent(sessionId, content, agentInitiated = false) {
    try {
      const asset = this.contentStore.get(content.contentId);
      if (asset && agentInitiated) asset.agentInitiated = true;
      if (asset?.agentInitiated) content.reportErrors = true;
      this.persistAssets(sessionId);
      this.broadcast({ type: 'content.show', ...content });
      if (asset) this.archive.asset(this.sessions.get(sessionId), { ...asset, origin: 'content.show' });
      if (content.replaces) this.agentErrors.clear(`content:${content.replaces}`);
      return content;
    } catch (error) {
      this.contentStore.remove(sessionId, content.contentId);
      this.persistAssets(sessionId);
      throw error;
    }
  }

  async openContent(message) {
    const entry = this.persistence.get(message.sessionId);
    if (!entry) return false;
    try {
      const content = message.path
        ? await this.contentStore.addOpenFile(entry.id, message.path)
        : this.contentStore.addOpenPayload(
          entry.id,
          message.data,
          message.kind,
          message.name,
        );
      this.publishContent(entry.id, content);
      return true;
    } catch (error) {
      const known = error instanceof ContentError;
      this.broadcastSessionError(entry.id, {
        code: known ? error.code : 'content_failed',
        operation: 'content.open',
        ...(message.path ? { path: message.path } : { name: message.name }),
        message: known ? error.message : 'Could not open this content.',
      });
      return false;
    }
  }

  async resolveContent(message, socket) {
    const entry = this.persistence.get(message.sessionId);
    const candidates = message.paths.slice(0, MAX_RESOLVE_PATHS);
    const resolved = entry
      ? await this.contentStore.resolvePaths(entry.cwd, candidates)
      : Object.fromEntries(candidates.map((candidate) => [candidate, null]));
    this.sendControlResult(socket, {
      type: 'content.resolve.result',
      sessionId: message.sessionId,
      resolved,
    });
  }

  removeSessionState(sessionId) {
    this.pluginRequests?.removeSession(sessionId);
    this.agentErrors.clearSession(sessionId);
    this.contentStore.removeSession(sessionId);
    const removed = this.persistence.remove(sessionId);
    if (removed) this.nativeHistory.remove(sessionId);
    return removed;
  }

  createSession(message = {}) {
    const customCommand = message.commandId
      ? this.getCustomCommand(message.commandId)
      : null;
    const provider = customCommand
      ? createCustomCommandProvider(customCommand)
      : getProvider(message.provider || 'claude-code');
    if (message.commandId && !customCommand) return null;
    if (!provider) return null;
    const cwd = message.cwd || this.cwd;
    const projectSpecified = Object.prototype.hasOwnProperty.call(message, 'projectId');
    if (projectSpecified && message.projectId && !this.getProject(message.projectId)) return null;
    const scope = {
      cwd,
      ...(projectSpecified && { projectId: message.projectId || null }),
    };
    const conflict = this.findNameConflict(message.name, scope);
    if (conflict) {
      this.broadcastSessionError(conflict.id, this.nameConflictError(
        'session.create',
        message.name,
        scope,
        conflict.id,
      ));
      return false;
    }
    return this.startSession({
      provider,
      name: message.name,
      ...wakeSettings(message),
      providerOptions: this.providerLaunchOptions(provider.id),
      command: customCommand?.command || this.commands[provider.id],
      commandId: customCommand?.id,
      commandLabel: customCommand?.label,
      cwd,
      cols: message.cols,
      rows: message.rows,
      port: this.port,
      theme: message.theme,
      ...(projectSpecified && { projectId: message.projectId || null }),
    }, true);
  }

  resumeSession(sessionId, theme) {
    const id = String(sessionId || '');
    if (this.sessions.has(id)) return null;
    const entry = this.persistence.get(id);
    if (!entry) return null;
    const customCommand = entry.commandId ? this.getCustomCommand(entry.commandId) : null;
    const provider = customCommand
      ? createCustomCommandProvider(customCommand)
      : getProvider(entry.provider);
    if (entry.commandId && !customCommand) {
      this.broadcastSessionError(id, { code: 'command_unavailable', operation: 'session.resume',
        message: 'This session’s CLI agent command is missing or disabled. Restore its CLI Agents settings or enable the command in Settings.' });
      return null;
    }
    if (!provider) return null;
    const { providerOptions } = this.resumeLaunch(provider, entry);
    return this.startSession({
      id: entry.id,
      provider,
      name: entry.name,
      providerOptions,
      command: customCommand?.command || this.commands[provider.id],
      commandId: entry.commandId,
      commandLabel: entry.commandLabel || customCommand?.label,
      cwd: entry.cwd,
      cols: entry.cols,
      rows: entry.rows,
      port: this.port,
      theme,
      muted: entry.muted,
      readAloud: entry.readAloud,
      lastAgentAt: entry.lastAgentAt,
      lastUserAt: entry.lastUserAt,
      contextTranscriptPath: entry.transcriptPath,
      ...(hasProjectId(entry) && { projectId: entry.projectId }),
    }, false);
  }

  resumeLaunch(provider, entry) {
    const providerOptions = withModel(this.providerLaunchOptions(provider.id), provider.id, entry.modelOverride);
    delete providerOptions.resumeHandle;
    // Native CLIs resolve their own conversation IDs. A missing cached transcript
    // path (notably after a v1 import) must never silently turn Resume into New.
    // These CLIs write the transcript on the first message. Resuming an unused
    // conversation makes the CLI exit with an error, so start a new one.
    const unused = provider.requiresResumeTranscript && entry.wakeState?.freshConversation
      && !hasNonemptyFile(entry.transcriptPath);
    const resumed = Boolean(entry.resumeHandle && !unused
      && (provider.id !== 'custom-command' || provider.canResume));
    if (resumed) providerOptions.resumeHandle = entry.resumeHandle;
    return { providerOptions, resumed };
  }

  providerLaunchOptions(providerId) {
    const config = this.configStore.get();
    const configured = config.providerArgs;
    const providerArgs = configured && typeof configured === 'object'
      ? parseCommand(configured[providerId] || '')
      : [];
    const defaults = this.providerOptions[providerId] || {};
    const extraArgs = [
      ...(Array.isArray(defaults.extraArgs) ? defaults.extraArgs : []),
      ...providerArgs,
    ];
    return {
      ...defaults,
      dataDir: this.persistence.dataDir,
      ...(extraArgs.length && { extraArgs }),
      agentGuide: createAgentSessionGuide(this.pluginManager.publicCommands(), config.about),
    };
  }

  pluginCoreCall(pluginId, method, args) {
    if (method === 'submitRequest') return this.pluginRequests.submit(pluginId, ...args);
    if (method === 'getRequests') return this.pluginRequests.list(pluginId);
    if (method === 'releaseRequest') return this.pluginRequests.release(pluginId, args[0]);
    if (method === 'acknowledgeRequest') return this.pluginRequests.release(pluginId, args[0], true);
    if (method === 'cancelRequest') return this.pluginRequests.cancel(pluginId, args[0]);
    if (method === 'getNotifications') return this.notifications.snapshot().notices;
    if (method === 'readNotification') { this.notifications.read(args[0]); return true; }
    if (method === 'notifyUser') {
      if (!this.persistence.get(args[0])) throw Error('Session no longer exists.');
      return this.notifications.add(args[0], args[1], `plugin:${pluginId}`);
    }
    if (method === 'reportError' || method === 'clearError') {
      const key = method === 'reportError' ? args[1] : args[0];
      if (typeof key !== 'string' || !/^[a-zA-Z0-9:-]{1,150}$/.test(key)) throw Error('Invalid error key.');
      if (method === 'clearError') { this.agentErrors.clear(`plugin:${pluginId}:${key}`); return true; }
      if (!this.persistence.get(args[0]) || typeof args[2] !== 'string' || args[2].length > 16000) throw Error('Invalid plugin failure report.');
      return this.agentErrors.report({ key: `plugin:${pluginId}:${key}`, sessionId: args[0], operation: `plugin ${pluginId}`, text: args[2] });
    }
    if (method === 'getSession') return this.sessionSnapshot(String(args[0] || ''));
    if (method === 'getSessions') {
      return this.persistence.list().map((entry) => this.sessionSnapshot(entry.id)).filter(Boolean);
    }
    if (method === 'getProjects') return this.configStore.get().projects;
    if (method === 'getTurns') {
      const count = Math.min(100, Math.max(1, Number(args[1] || 20)));
      return this.transcriptStore.getTurns(String(args[0] || ''), count, args[2]);
    }
    if (method === 'sendPrompt') {
      const id = String(args[0] || '');
      const text = String(args[1] || '');
      if (!text.trim() || text.length > MAX_CONTROL_TEXT) throw new Error('Prompt is invalid.');
      const entry = this.persistence.get(id);
      const available = entry
        ? availableAskSession(entry, this.sessions, this.askCoordinator)
        : { error: 'unknown_session' };
      if (available.error) throw new Error(`Session is unavailable (${available.error}).`);
      if (!available.session.sendPrompt(text)) throw new Error('Prompt was not accepted; nothing was submitted.');
      const receipt = available.session.pendingSubmission?.completion;
      if (!receipt) throw new Error('Prompt submission could not be confirmed. Check the session before retrying.');
      return receipt.then(result => {
        if (!result.ok) throw new Error(result.message || `Prompt submission failed (${result.error || 'unknown'}). Check the session before retrying.`);
        return true;
      });
    }
    if (method === 'writeInput') {
      const session = this.targetSession({ sessionId: String(args[0] || '') });
      const data = String(args[1] || '');
      if (!session || !session.terminal || session.closed || data.length > MAX_CONTROL_TEXT) throw new Error('Session input is unavailable or invalid.');
      session.writeInput(data);
      return true;
    }
    if (method === 'createSession') {
      const message = { type: 'session.create', ...(args[0] || {}) };
      if (!hasValidControlFields(message)) throw new Error('Session options are invalid.');
      const session = this.createSession(message);
      if (!session || session === false) throw new Error('Could not create the session.');
      return session.snapshot();
    }
    if (method === 'closeSession') {
      const id = String(args[0] || '');
      const session = this.targetSession({ sessionId: id });
      if (session) {
        session.deleteTranscriptOnClose = true;
        session.removePersistenceOnClose = true;
        session.close();
        return true;
      }
      if (!this.removeSessionState(id)) return false;
      this.transcriptStore.delete(id);
      this.broadcast({ type: 'session.closed', sessionId: id, exitCode: null, signal: null });
      return true;
    }
    if (method === 'showContent') {
      const sessionId = String(args[0] || '');
      const request = args[1];
      const entry = this.persistence.get(sessionId);
      if (!entry || !request || typeof request !== 'object') {
        throw new Error('Plugin content session is unavailable.');
      }
      const viewer = this.pluginManager.viewerType(pluginId, request.kind, request.mime);
      if (!viewer) throw new Error('Plugin content viewer is not declared.');
      const content = this.contentStore.addPluginPayload(
        sessionId,
        request.data,
        viewer.kind,
        request.name,
        viewer.mime,
      );
      return this.publishContent(sessionId, content, true);
    }
    throw new Error(`Unknown core plugin operation: ${method}`);
  }

  async updateSession(message) {
    const id = message.sessionId;
    let entry = this.persistence.get(id);
    if (!entry) return;
    const provider = message.provider ?? entry.provider;
    const switching = provider !== entry.provider;
    const modelOverride = message.modelOverride?.trim() ?? (switching ? '' : entry.modelOverride || '');
    const relaunch = switching || modelOverride !== (entry.modelOverride || '');
    if (relaunch) {
      const target = getProvider(provider);
      if (!target || entry.commandId || entry.provider === 'shell' || provider === 'shell') {
        throw new Error('Choose a built-in AI agent.');
      }
      if (switching) {
        const installed = await this.availabilityService(this.commands[provider] || target.command);
        if (!installed.available) throw new Error(`Install ${target.command} before switching providers.`);
        entry = this.persistence.get(id);
        if (!entry) return;
      }
    }
    const settings = wakeSettings({ ...entry, ...message });
    if (relaunch) settings.modelOverride = modelOverride;
    // Native identifiers and context usage belong to just one provider.
    if (switching) Object.assign(settings, { provider, resumeHandle: '', transcriptPath: '', wakeState: undefined });
    const live = this.sessions.get(id);
    if (live && relaunch) return this.restartSession(message, settings);
    this.persistence.update(id, settings, true);
    if (live) {
      Object.assign(live, settings);
      live.scheduleAutoClear();
    }
    this.broadcast(this.sessionSnapshot(id));
  }

  async clearSession(id, socket) {
    const result = await this.sessions.get(id)?.clearConversation();
    this.sendControlResult(socket, {
      type: 'session.clear.result',
      sessionId: id,
      success: result?.ok === true,
      ...(!result?.ok && { error: result?.error || 'session_not_live' }),
    });
  }

  async restartSession(message, settings = {}) {
    const id = String(message.sessionId || '');
    const session = this.sessions.get(id);
    if (!session || session.closed) {
      if (this.persistence.has(id)) {
        this.broadcastSessionError(id, {
          code: 'session_not_live',
          operation: 'session.restart',
          message: 'Only a live session can be restarted.',
        });
      }
      return null;
    }
    if (session.restarting) {
      this.broadcastSessionError(id, {
        code: 'restart_in_progress',
        operation: 'session.restart',
        message: 'This session is already restarting.',
      });
      return null;
    }

    const entry = { ...this.persistence.get(id), ...settings };
    const provider = settings.provider ? getProvider(settings.provider) : session.provider;
    const { providerOptions, resumed } = this.resumeLaunch(provider, entry);
    const options = {
      id,
      provider,
      name: session.name,
      providerOptions,
      command: settings.provider ? this.commands[provider.id] : session.command,
      commandId: session.commandId,
      commandLabel: session.commandLabel,
      cwd: session.cwd,
      cols: message.cols || session.cols,
      rows: message.rows || session.rows,
      port: this.port,
      theme: message.theme,
      muted: session.muted,
      readAloud: session.readAloud,
      contextTranscriptPath: entry?.transcriptPath,
      ...(hasProjectId(session) && { projectId: session.projectId }),
    };

    this.persistence.flushHistory(id);
    this.promptCoordinator.cancelSession(id);
    await session.stopForRestart();
    const previous = this.persistence.get(id);
    try {
      this.persistence.update(id, settings);
      const restarted = this.startSession(
        { ...options, lastUserAt: session.lastUserAt, lastAgentAt: session.lastAgentAt },
        false,
        { restarted: true, resumed },
        true,
      );
      this.persistence.update(id, { cols: restarted.cols, rows: restarted.rows }, true);
      return restarted;
    } catch (error) {
      if (previous) this.persistence.update(id, Object.fromEntries(Object.keys(settings).map(key => [key, previous[key]])), true);
      this.broadcastSessionError(id, {
        code: 'restart_failed',
        operation: 'session.restart',
        message: error.message,
      });
      return null;
    }
  }

  startSession(options, register, createdFields = {}, throwOnError = false) {
    const entry = !register && this.persistence.get(options.id);
    const session = new AgentSession({
      ...(entry && { ...wakeSettings(entry), wakeState: entry.wakeState, modelOverride: entry.modelOverride }), ...options,
      wakeConfig: () => this.configStore.get(), serverUrl: this.address().httpUrl,
    });
    session.on('wake-state', state => this.persistence.update(session.id, { wakeState: state }));
    session.on('conversation-cleared', () => this.persistence.update(session.id, { resumeHandle: '', transcriptPath: '' }, true));
    this.sessions.set(session.id, session);
    if (register) this.persistence.register(session);
    const onEvent = (event) => {
      if (event.type === 'session.created' || (event.type === 'status' && event.state === 'idle')) {
        this.monitors.sessionReady?.(session.id);
        this.agentErrors.sessionReady(session.id);
      }
      if (event.type === 'session.created') this.archive.start(session, this.archiveInfo(session));
      this.archive.event(session, event);
      if (event.type === 'session.closed' && event.restarting) return;
      let outbound = event;
      if (event.type === 'output') this.persistence.appendHistory(session.id, event.data);
      else if (event.type === 'turn.user') {
        this.persistence.update(session.id, { lastUserAt: event.at });
        this.storeTranscriptEntry(session.id, 'user', event.text, event.at);
      } else if (event.type === 'agent.final') {
        this.persistence.recordFinal(session.id, event.text, event.at);
        this.storeTranscriptEntry(session.id, 'agent', event.text, event.at);
      } else if (event.type === 'session.closed') {
        this.promptCoordinator.cancelSession(session.id);
        if (session.removePersistenceOnClose) this.removeSessionState(session.id);
        else this.persistence.markClosed(session);
        if (session.deleteTranscriptOnClose) this.transcriptStore.delete(session.id);
        if (this.sessions.get(event.sessionId) === session) this.sessions.delete(event.sessionId);
        const entry = this.persistence.get(session.id);
        if (entry) outbound = this.dormantSnapshot(entry);
      } else if (event.type !== 'session.created') {
        this.persistence.touch(session.id);
      }
      this.broadcast(outbound);
    };
    session.on('event', onEvent);
    session.on('reply', event => {
      try {
        this.pluginRequests.reply(event);
        this.pluginManager.emitCoreEvent({ ...event, type: 'session.reply', phase: event.type });
      } catch (error) { this.broadcastSessionError(session.id, { operation: 'plugin.reply', message: error.message }); }
    });
    session.on('resume-metadata', (metadata) => {
      this.persistence.recordResumeMetadata(session.id, metadata);
      this.nativeHistory.capture(this.persistence.get(session.id), metadata.transcriptPath, session.archiveProfileRoot);
      this.archive.hook(session, 'resume-metadata', {}, metadata);
    });
    try {
      session.start(createdFields);
    } catch (error) {
      this.sessions.delete(session.id);
      if (register) this.removeSessionState(session.id);
      if (!register && !throwOnError) return null;
      throw error;
    }
    return session;
  }

  archiveInfo(session) {
    const entry = this.persistence.get(session.id);
    const project = this.configStore.get().projects?.find(item => item.id === session.projectId);
    return { sessionId: session.id, name: session.name, provider: session.provider.id,
      projectId: session.projectId || null, projectName: project?.name || '',
      cwd: session.cwd, pid: session.terminal?.pid || null, model: session.model || null,
      commandId: session.commandId || null, profileRoot: session.archiveProfileRoot || '',
      nativeId: entry?.resumeHandle || session.resumeHandle || '',
      transcriptPath: entry?.transcriptPath || session.resumeTranscriptPath || '',
      suppliedCliDeckGuide: session.launchOptions?.agentGuide || null };
  }

  storeTranscriptEntry(sessionId, role, text, timestamp) {
    const entry = this.transcriptStore.append(sessionId, role, text, timestamp);
    if (!entry) return null;
    this.broadcast({ type: 'transcript.append', id: sessionId, role, text: entry.text });
    return entry;
  }

  findNameConflict(name, scope, exceptId = '') {
    const wanted = String(name || '').trim().toLowerCase();
    if (!wanted) return null;
    return this.persistence.list().find((entry) => entry.id !== exceptId
      && sameSessionScope(entry, scope)
      && entry.name.trim().toLowerCase() === wanted) || null;
  }

  nameConflictError(operation, name, scope, conflictSessionId) {
    const value = String(name || '').trim();
    return {
      code: 'name_conflict',
      operation,
      field: 'name',
      value,
      cwd: scope.cwd,
      ...(hasProjectId(scope) && { projectId: scope.projectId }),
      conflictSessionId,
      message: `Session name "${value}" is already taken in this project.`,
    };
  }

  sessionSnapshot(id) {
    const session = this.sessions.get(String(id));
    if (session && !session.closed) return session.snapshot();
    const entry = this.persistence.get(id);
    return entry ? this.dormantSnapshot(entry) : null;
  }

  broadcastSessionError(id, error) {
    const snapshot = this.sessionSnapshot(id);
    if (snapshot) this.broadcast({ ...snapshot, error });
  }

  targetSession(message) {
    const session = this.sessions.get(String(message.sessionId || ''));
    if (session && !session.closed) return session;
    return null;
  }

  dormantSnapshot(entry) {
    return {
      type: 'session.created',
      sessionId: entry.id,
      protocol: 1,
      provider: entry.provider,
      modelOverride: entry.modelOverride || '',
      name: entry.name,
      ...wakeSettings(entry),
      pid: null,
      cwd: entry.cwd,
      cols: entry.cols,
      rows: entry.rows,
      muted: entry.muted === true,
      readAloud: entry.readAloud === true,
      live: false,
      lastActive: entry.lastActive,
      bracketedPaste: false,
      projectId: entry.projectId ?? null,
      awaitingFirstReply: entry.wakeState?.awaitingFirstReply === true,
      ...(entry.lastAgentAt && { lastAgentAt: entry.lastAgentAt }),
      ...(entry.lastUserAt && { lastUserAt: entry.lastUserAt }),
      ...(entry.commandId && {
        commandId: entry.commandId,
        label: entry.commandLabel || '',
      }),
    };
  }

  getCustomCommand(id) {
    return this.configStore.get().commands.find((command) => (
      command.id === id && command.enabled
    )) || null;
  }

  getProject(id) {
    return this.configStore.get().projects.find((project) => project.id === id) || null;
  }

  setSessionProject(sessionId, projectId) {
    const id = String(sessionId || '');
    const entry = this.persistence.get(id);
    if (!entry) return false;
    const nextProjectId = projectId || null;
    if (nextProjectId && !this.getProject(nextProjectId)) {
      this.broadcastSessionError(id, {
        code: 'unknown_project',
        operation: 'session.setProject',
        projectId: nextProjectId,
        message: 'The selected project does not exist.',
      });
      return false;
    }
    const scope = { cwd: entry.cwd, projectId: nextProjectId };
    const conflict = this.findNameConflict(entry.name, scope, id);
    if (conflict) {
      this.broadcastSessionError(id, this.nameConflictError(
        'session.setProject',
        entry.name,
        scope,
        conflict.id,
      ));
      return false;
    }
    const session = this.sessions.get(id);
    if (session && !session.closed) session.projectId = nextProjectId;
    this.persistence.update(id, { projectId: nextProjectId }, true);
    this.broadcast(session && !session.closed
      ? session.snapshot()
      : this.dormantSnapshot({ ...entry, projectId: nextProjectId }));
    return true;
  }

  async deleteProject(id) {
    const project = this.getProject(id);
    if (!project) return false;
    const entries = this.persistence.list().filter((entry) => entry.projectId === id);
    const live = [];
    for (const entry of entries) {
      const session = this.sessions.get(entry.id);
      if (!session || session.closed) {
        if (session?.closed) this.sessions.delete(entry.id);
        if (this.removeSessionState(entry.id)) {
          this.transcriptStore.delete(entry.id);
          this.broadcast({
            type: 'session.closed', sessionId: entry.id, exitCode: null, signal: null,
          });
        }
        continue;
      }
      session.removePersistenceOnClose = true;
      session.deleteTranscriptOnClose = true;
      live.push({ entry, session, closed: session.waitForClose?.() || Promise.resolve() });
      session.close();
    }
    await Promise.all(live.map(({ closed }) => closed));
    for (const { entry, session } of live) {
      if (this.removeSessionState(entry.id)) {
        this.transcriptStore.delete(entry.id);
        this.broadcast({
          type: 'session.closed', sessionId: entry.id, exitCode: null, signal: null,
        });
      }
      if (session.closed) this.sessions.delete(entry.id);
    }
    const projects = this.configStore.get().projects.filter((value) => value.id !== id);
    this.pulse.remove(id);
    this.broadcastConfig(this.configStore.update({ projects }));
    return true;
  }

  async installProvider(id, socket) {
    const provider = getProvider(id);
    try {
      if (!provider?.install) throw new Error('This provider has no built-in installer.');
      if (!this.providerInstalls.has(id)) {
        const install = provider.install().finally(() => this.providerInstalls.delete(id));
        this.providerInstalls.set(id, install);
      }
      await this.providerInstalls.get(id);
      const installed = await this.availabilityService(this.commands[id] || provider.command);
      if (!installed.available) throw new Error('Installer finished but the CLI could not be found.');
      this.sendControlResult(socket, { type: 'provider.install.result', provider: id, success: true });
      await this.checkAvailability(socket);
    } catch (error) {
      this.sendControlResult(socket, { type: 'provider.install.result', provider: id, success: false, error: error.message });
    }
  }

  async checkAvailability(socket) {
    const providers = await Promise.all(listProviders().map(async (provider) => ({
      id: provider.id,
      ...(provider.installCmd && { installCmd: provider.installCmd, canInstall: !!provider.install,
        installShell: process.platform === 'win32' ? 'PowerShell' : 'your terminal' }),
      ...await this.availabilityService(this.commands[provider.id] || provider.command),
    })));
    const commands = await Promise.all(this.configStore.get().commands.map(async (command) => ({
      id: command.id,
      label: command.label,
      enabled: command.enabled,
      ...await this.availabilityService(command.command, { env: command.env }),
    })));
    this.sendControlResult(socket, {
      type: 'availability.result', success: true, providers, commands,
    });
  }

  setSessionMute(sessionId, muted) {
    const id = String(sessionId || '');
    const entry = this.persistence.get(id);
    if (!entry) return false;
    const value = muted === true;
    const session = this.sessions.get(id);
    if (session && !session.closed) session.muted = value;
    this.persistence.update(id, { muted: value }, true);
    this.broadcast(session && !session.closed
      ? session.snapshot()
      : this.dormantSnapshot({ ...entry, muted: value }));
    return true;
  }

  setSessionReadAloud(sessionId, enabled) {
    const id = String(sessionId || '');
    const entry = this.persistence.get(id);
    if (!entry) return false;
    const readAloud = enabled === true;
    const session = this.sessions.get(id);
    if (session && !session.closed) session.readAloud = readAloud;
    this.persistence.update(id, { readAloud }, true);
    this.broadcast(session && !session.closed
      ? session.snapshot()
      : this.dormantSnapshot({ ...entry, readAloud }));
    return true;
  }

  sendControlResult(socket, event) {
    if (socket.readyState !== undefined && socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(event));
    } catch {}
  }

  async openProject(cwd, socket) {
    const known = this.persistence.list().some((entry) => entry.cwd === cwd);
    if (!known) {
      this.sendControlResult(socket, {
        type: 'project.open.result',
        cwd,
        success: false,
        code: 'unknown_cwd',
        error: 'This project folder is not known to CliDeck.',
        fallback: 'copy',
      });
      return;
    }
    const result = await this.openProjectPath(cwd);
    this.sendControlResult(socket, {
      type: 'project.open.result',
      cwd,
      ...result,
      ...(!result.success && { fallback: 'copy' }),
    });
  }

  async listDirectory(message, socket) {
    try {
      const result = await this.directoryService.listDirectories(
        message.path,
        message.showHidden,
      );
      this.sendControlResult(socket, {
        type: 'dirs.list.result',
        path: message.path,
        success: true,
        ...result,
      });
    } catch (error) {
      this.sendControlResult(socket, {
        type: 'dirs.list.result',
        path: message.path,
        success: false,
        entries: [],
        code: error.code || 'list_failed',
        error: error.message,
      });
    }
  }

  async createDirectory(message, socket) {
    try {
      const result = await this.directoryService.makeDirectory(message.parent, message.name);
      this.sendControlResult(socket, {
        type: 'dirs.mkdir.result',
        parent: message.parent,
        name: message.name,
        success: true,
        ...result,
      });
    } catch (error) {
      this.sendControlResult(socket, {
        type: 'dirs.mkdir.result',
        parent: message.parent,
        name: message.name,
        success: false,
        code: error.code || 'mkdir_failed',
        error: error.message,
      });
    }
  }

  sendConfig(socket, requestId = '') {
    this.sendControlResult(socket, {
      type: 'config', config: this.configForClient(this.configStore.get()),
      ...(typeof requestId === 'string' && requestId && { requestId }),
    });
  }

  configForClient(config) {
    const client = { ...config, version: ENGINE_BUILD_VERSION };
    delete client.plugins;
    return client;
  }

  broadcastConfig(config) {
    this.archive.configure(config.archive, [...this.sessions.values()]
      .filter(session => !session.closed).map(session => ({ session, info: this.archiveInfo(session) })));
    this.broadcast({ type: 'config', config: this.configForClient(config) });
  }

  updateConfig(config, socket) {
    try {
      const patch = { ...config };
      delete patch.version;
      if (Object.prototype.hasOwnProperty.call(patch, 'plugins')) {
        const error = new Error('Plugin settings must use plugin.settings.update.');
        error.code = 'reserved_config_key';
        throw error;
      }
      this.broadcastConfig(this.configStore.update(patch));
    } catch (error) {
      this.sendControlResult(socket, {
        type: 'config.update.result',
        success: false,
        code: error.code || 'config_write_failed',
        error: error.message,
      });
    }
  }

  pluginResult(socket, operation, success, fields = {}, requestId = '') {
    this.sendControlResult(socket, {
      type: 'plugin.result', operation, success, ...fields,
      ...(requestId && { requestId }),
    });
  }

  async managePlugin(message, socket) {
    try {
      if (message.type === 'plugins.refresh') {
        await this.pluginManager.refresh();
        this.pluginResult(socket, 'refresh', true, {}, message.requestId);
        return;
      }
      if (message.type === 'plugin.install') {
        const record = await this.pluginManager.install(message.path);
        this.pluginResult(socket, 'install', true, {
          pluginId: record.manifest.id,
        }, message.requestId);
        return;
      }
      if (message.type === 'plugin.remove') {
        const removed = await this.pluginManager.remove(message.pluginId);
        this.pluginResult(socket, 'remove', removed, {
          pluginId: message.pluginId,
          ...(!removed && { code: 'plugin_not_found', error: 'Plugin is not removable.' }),
        }, message.requestId);
        return;
      }
      if (message.type === 'plugin.setEnabled') {
        const changed = await this.pluginManager.setEnabled(message.pluginId, message.enabled);
        this.pluginResult(socket, 'setEnabled', changed, {
          pluginId: message.pluginId,
          ...(!changed && { code: 'plugin_not_found', error: 'Plugin is not installed.' }),
        }, message.requestId);
        return;
      }
      if (message.type === 'plugin.settings.update') {
        const changed = await this.pluginManager.updateSettings(message.pluginId, message.settings);
        this.pluginResult(socket, 'settings', changed, {
          pluginId: message.pluginId,
          ...(!changed && { code: 'invalid_plugin_settings', error: 'Plugin settings are invalid.' }),
        }, message.requestId);
      }
    } catch (error) {
      this.pluginResult(socket, message.type.split('.').pop(), false, {
        pluginId: message.pluginId,
        code: error.code || 'plugin_failed',
        error: error.message,
      }, message.requestId);
    }
  }

  async openPluginFolder(socket, requestId = '') {
    const result = await this.openProjectPath(this.pluginManager.pluginsDir);
    this.pluginResult(socket, 'openFolder', result.success, {
      path: this.pluginManager.pluginsDir,
      ...(!result.success && { code: result.code || 'open_failed', error: result.error }),
    }, requestId);
  }

  renameSession(sessionId, name) {
    const id = String(sessionId);
    const value = name.trim();
    const session = this.sessions.get(id);
    const entry = this.persistence.get(id);
    const scope = session || entry;
    if (!scope?.cwd) return false;
    const conflict = this.findNameConflict(value, scope, id);
    if (conflict) {
      this.broadcastSessionError(id, this.nameConflictError(
        'session.rename',
        value,
        scope,
        conflict.id,
      ));
      return false;
    }
    if (session && !session.closed) {
      session.name = value;
      this.persistence.update(id, { name: value }, true);
      this.broadcast(session.snapshot());
      return true;
    }
    if (!entry) return false;
    entry.name = value;
    this.persistence.update(id, { name: value }, true);
    this.broadcast(this.dormantSnapshot(entry));
    return true;
  }

  handleConnection(socket) {
    if (this.closing) {
      socket.close();
      return;
    }
    this.clients.add(socket);
    for (const entry of this.persistence.list()) {
      const session = this.sessions.get(entry.id);
      if (session && !session.closed) this.replayLiveSession(socket, session, entry);
      else this.replayDormantSession(socket, entry);
    }
    socket.send(JSON.stringify({ type: 'plugins', plugins: this.pluginManager.snapshot() }));
    socket.send(JSON.stringify(this.archive.snapshot()));
    socket.send(JSON.stringify({ type: 'monitors.updated', ...this.monitors.snapshot() }));
    socket.send(JSON.stringify({ type: 'user.notices', ...this.notifications.snapshot() }));
    socket.send(JSON.stringify({ type: 'transcript.cache', cache: this.transcriptStore.getCache() }));
    if (this.updates) socket.send(JSON.stringify(this.updates.snapshot()));

    socket.on('message', (raw) => {
      if (this.closing) return;
      try {
        this.handleControl(socket, raw);
      } catch {
        socket.close(1011, 'control failed');
      }
    });
    socket.on('close', () => {
      this.transcriptSearches.get(socket)?.abort();
      this.transcriptSearches.delete(socket);
      this.clients.delete(socket);
    });
    socket.on('error', () => this.clients.delete(socket));
  }

  handleControl(socket, raw) {
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      socket.close(1003, 'invalid JSON');
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)
      || typeof message.type !== 'string') {
      socket.close(1003, 'invalid control fields');
      return;
    }
    if (!isKnownControlType(message.type)) {
      socket.close(1003, 'unknown control message');
      return;
    }
    if (!hasValidControlFields(message)) {
      if (message.type === 'config.update') {
        this.sendControlResult(socket, {
          type: 'config.update.result',
          success: false,
          code: 'invalid_config',
          error: 'Invalid config update.',
        });
        return;
      }
      socket.close(1003, 'invalid control fields');
      return;
    }
    if (message.type === 'engine.update.check' || message.type === 'engine.update.install') {
      const action = message.type === 'engine.update.check' ? 'check' : 'install';
      this.updates?.[action]().then(result => this.sendControlResult(socket, result)).catch(() => {});
      return;
    }
    if (message.type === 'session.create') {
      const cwd = message.cwd || this.cwd;
      if (!existsSync(cwd)) {
        this.sendControlResult(socket, {
          type: 'session.create.result', success: false, code: 'folder_not_found',
          cwd: message.cwd || '',
          error: `${message.projectId ? 'Project' : 'Working'} folder not found: ${cwd}. It may have been moved or deleted. Restore it or choose an existing folder.`,
        });
        return;
      }
      if (this.createSession(message) === null) socket.close(1003, 'unknown provider');
      return;
    }
    if (message.type === 'session.update') {
      this.updateSession(message).catch(error => this.broadcastSessionError(message.sessionId, {
        code: 'update_failed', operation: 'session.update', message: error.message,
      }));
      return;
    }
    if (message.type === 'session.resume') {
      this.resumeSession(message.sessionId, message.theme);
      return;
    }
    if (message.type === 'session.rename') {
      this.renameSession(message.sessionId, message.name);
      return;
    }
    if (message.type === 'session.restart') {
      this.restartSession(message).catch((error) => {
        this.broadcastSessionError(message.sessionId, {
          code: 'restart_failed',
          operation: 'session.restart',
          message: error.message,
        });
      });
      return;
    }
    if (message.type === 'session.clear') {
      this.clearSession(message.sessionId, socket);
      return;
    }
    if (message.type === 'session.mute') {
      this.setSessionMute(message.sessionId, message.muted);
      return;
    }
    if (message.type === 'session.readAloud') {
      this.setSessionReadAloud(message.sessionId, message.enabled);
      return;
    }
    if (message.type === 'session.setProject') {
      this.setSessionProject(message.sessionId, message.projectId);
      return;
    }
    if (message.type === 'project.delete') {
      this.deleteProject(message.id).catch(() => {});
      return;
    }
    if (message.type === 'project.open') {
      this.openProject(message.cwd, socket).catch((error) => {
        this.sendControlResult(socket, {
          type: 'project.open.result',
          cwd: message.cwd,
          success: false,
          code: 'open_failed',
          error: error.message,
          fallback: 'copy',
        });
      });
      return;
    }
    if (message.type === 'dirs.list') {
      this.listDirectory(message, socket);
      return;
    }
    if (message.type === 'dirs.mkdir') {
      this.createDirectory(message, socket);
      return;
    }
    if (message.type === 'config.get') {
      this.sendConfig(socket, message.requestId);
      return;
    }
    if (message.type === 'config.update') {
      this.updateConfig(message.config, socket);
      return;
    }
    if (message.type === 'provider.install') {
      this.installProvider(message.provider, socket);
      return;
    }
    if (message.type === 'checkAvailability') {
      this.checkAvailability(socket).catch((error) => {
        this.sendControlResult(socket, {
          type: 'availability.result',
          success: false,
          error: error.message,
          providers: [],
          commands: [],
        });
      });
      return;
    }
    if (message.type === 'plugins.refresh' || message.type === 'plugin.install'
      || message.type === 'plugin.remove' || message.type === 'plugin.setEnabled'
      || message.type === 'plugin.settings.update') {
      this.managePlugin(message, socket);
      return;
    }
    if (message.type === 'plugin.openFolder') {
      this.openPluginFolder(socket, message.requestId).catch((error) => this.pluginResult(socket, 'openFolder', false, {
        code: 'open_failed', error: error.message,
      }, message.requestId));
      return;
    }
    if (message.type === 'plugin.message') {
      const accepted = this.pluginManager.clientMessage(
        message.pluginId,
        message.event,
        message.data,
        {
          requestId: message.requestId,
          reply: (event) => this.sendControlResult(socket, event),
        },
      );
      if (!accepted) {
        this.pluginResult(socket, 'message', false, {
          pluginId: message.pluginId,
          code: 'plugin_unavailable',
          error: 'Plugin is unavailable.',
        }, message.requestId);
      } else {
        this.pluginResult(socket, 'message', true, {
          pluginId: message.pluginId,
        }, message.requestId);
      }
      return;
    }
    if (message.type === 'prompt.cancel') {
      this.promptCoordinator.cancel(message.promptId);
      return;
    }
    if (message.type === 'prompt.answer') {
      this.promptCoordinator.answer(message.promptId, message.value);
      return;
    }
    if (message.type === 'transcript.page') {
      this.transcriptSearches.get(socket)?.abort();
      this.transcriptSearches.delete(socket);
      const response = {
        type: 'transcript.page.result', sessionId: message.sessionId, before: message.before ?? null,
        ...(message.query !== undefined && { query: message.query }),
        ...(message.requestId !== undefined && { requestId: message.requestId }),
      };
      if (!this.persistence.has(message.sessionId)) {
        this.sendControlResult(socket, {
          ...response,
          success: false,
          error: 'Unknown session.',
        });
        return;
      }
      if (message.query?.trim()) {
        const controller = new AbortController();
        this.transcriptSearches.set(socket, controller);
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
        this.transcriptStore.searchPage(message.sessionId, message.query, message.before, message.limit, signal)
          .then(page => {
            if (!controller.signal.aborted) this.sendControlResult(socket, this.persistence.has(message.sessionId)
              ? { ...response, success: true, ...page } : { ...response, success: false, error: 'Unknown session.' });
          }).catch(error => {
            if (!controller.signal.aborted) this.sendControlResult(socket, { ...response, success: false,
              error: error.name === 'TimeoutError' ? 'Searching this conversation took too long. Please try again.' : error.message });
          }).finally(() => {
            if (this.transcriptSearches.get(socket) === controller) this.transcriptSearches.delete(socket);
          });
      } else {
        try {
          this.sendControlResult(socket, { ...response, success: true,
            ...this.transcriptStore.getPage(message.sessionId, message.before, message.limit) });
        } catch {
          this.sendControlResult(socket, { ...response, success: false, error: 'Could not read saved conversation. Try again.' });
        }
      }
      return;
    }
    if (message.type === 'content.open') {
      this.openContent(message).catch(() => {});
      return;
    }
    if (message.type === 'content.renderFailed') {
      const content = this.contentStore.get(message.contentId);
      if (content?.agentInitiated && content.sessionId === message.sessionId) {
        try {
          this.agentErrors.report({ key: `content:${message.contentId}`, sessionId: content.sessionId,
            operation: 'show preview', text: `Preview: ${JSON.stringify(content.name)}\nKind: ${content.kind}\n`
              + `Content ID: ${message.contentId}\nError: ${message.message}\nFix the source, then use clideck show again.` });
        } catch (error) { this.sendControlResult(socket, { type: 'error', message: error.message }); }
      }
      return;
    }
    if (message.type === 'content.resolve') {
      this.resolveContent(message, socket).catch(() => {
        this.sendControlResult(socket, {
          type: 'content.resolve.result',
          sessionId: message.sessionId,
          resolved: {},
        });
      });
      return;
    }
    if (message.type === 'content.close') {
      const removed = this.contentStore.remove(message.sessionId, message.contentId);
      if (removed) {
        this.persistAssets(message.sessionId);
        this.agentErrors.clear(`content:${message.contentId}`);
      }
      this.broadcast({
        type: 'content.closed',
        sessionId: message.sessionId,
        contentId: message.contentId,
      });
      return;
    }

    const session = this.targetSession(message);
    if (!session) {
      if (message.type === 'prompt' && message.requestId) this.sendControlResult(socket, {
        type: 'prompt.result', sessionId: message.sessionId, requestId: message.requestId, success: false, error: 'The session has stopped.',
      });
      if (message.type === 'session.close' && this.removeSessionState(message.sessionId)) {
        this.transcriptStore.delete(message.sessionId);
        this.broadcast({
          type: 'session.closed',
          sessionId: message.sessionId,
          exitCode: null,
          signal: null,
        });
      }
      return;
    }
    if (message.type === 'prompt') {
      const accepted = session.sendPrompt(message.text, { fromUser: true, requireIdle: Boolean(message.requestId),
        requestId: message.requestId });
      if (message.requestId) {
        const receipt = accepted && session.pendingSubmission?.completion;
        Promise.resolve(receipt).then(result => this.sendControlResult(socket, {
          type: 'prompt.result', requestId: message.requestId, sessionId: session.id, success: result?.ok === true,
          ...(!result?.ok && { error: result?.message || 'The session could not accept this message.' }),
        }));
      }
    }
    else if (message.type === 'input') {
      if (message.userActivity === true) session.markUserActivity();
      if (message.data) session.writeInput(message.data, { fromUser: true })?.then(result => {
        if (!result.ok) this.sendControlResult(socket, { type: 'input.failed', sessionId: session.id,
          message: result.message || 'The session closed before the input could be delivered.' });
      });
    }
    else if (message.type === 'resize') {
      session.resize(message.cols, message.rows);
      this.persistence.touch(session.id, { cols: session.cols, rows: session.rows });
    } else if (message.type === 'session.close') {
      session.deleteTranscriptOnClose = true;
      session.removePersistenceOnClose = true;
      session.close();
    }
    if (message.type === 'prompt' || (message.type === 'input' && message.data)) this.persistence.touch(session.id);
  }

  replayLiveSession(socket, session, entry) {
    socket.send(JSON.stringify({ ...session.snapshot(), lastActive: entry.lastActive }));
    const history = this.persistence.historyTail(session.id);
    if (history) socket.send(JSON.stringify({ type: 'output', sessionId: session.id, data: history, replay: true }));
    this.replayContent(socket, session.id).catch(() => {});
    if (session.status) {
      socket.send(JSON.stringify({
        type: 'status',
        sessionId: session.id,
        state: session.status,
        ...(session.contextUsage !== undefined && { contextUsage: session.contextUsage }),
      }));
    }
    if (session.latestUpdate) {
      socket.send(JSON.stringify({
        type: 'agent.update',
        sessionId: session.id,
        text: session.latestUpdate,
      }));
    }
    if (session.menu.length) {
      socket.send(JSON.stringify({
        type: 'menu',
        sessionId: session.id,
        choices: session.menu,
        context: session.menuContext,
      }));
    }
  }

  replayDormantSession(socket, entry) {
    socket.send(JSON.stringify(this.dormantSnapshot(entry)));
    if (entry.lastFinal) {
      socket.send(JSON.stringify({ type: 'agent.update', sessionId: entry.id, text: entry.lastFinal }));
    }
    const history = this.persistence.historyTail(entry.id);
    if (history) socket.send(JSON.stringify({ type: 'output', sessionId: entry.id, data: history, replay: true }));
    this.replayContent(socket, entry.id).catch(() => {});
  }

  async replayContent(socket, sessionId) {
    const { events, changed } = await this.contentStore.replay(sessionId);
    if (changed) this.persistAssets(sessionId);
    if (socket.readyState !== WebSocket.OPEN) return;
    for (const event of events) {
      const content = this.contentStore.get(event.contentId);
      if (!content || content.sessionId !== String(sessionId)) continue;
      socket.send(JSON.stringify({ type: 'content.show', ...event, replay: true }));
    }
  }

  async handleHttp(req, res) {
    const pathname = String(req.url || '').split('?')[0];
    if (pathname === '/api/pulse') return handlePulseHttp(this, req, res, readJson, sendJson);
    if (await handleMonitorHttp(this, req, res, readJson, sendJson)) return;
    if (await handleAgentErrorHttp(this, req, res, readJson, sendJson)) return;
    if (await handleNotificationHttp(this, req, res, readJson, sendJson)) return;
    if (req.method === 'GET' && pathname === '/api/ui-version') {
      res.setHeader('Cache-Control', 'no-store');
      try { sendJson(res, 200, await this.uiVersion()); }
      catch { sendJson(res, 503, { error: 'ui_version_unavailable' }); }
      return;
    }
    if (pathname === '/api/tasks' || pathname === '/api/tasks/stop' || pathname === '/api/provider/models') {
      res.setHeader('Cache-Control', 'no-store');
      if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)
        || req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { error: 'origin_forbidden' }); return;
      }
      if (pathname === '/api/provider/models' && req.method === 'GET') {
        const id = new URL(req.url, 'http://localhost').searchParams.get('provider');
        const provider = getProvider(id);
        if (!provider || id === 'shell') return sendJson(res, 400, { error: 'unknown_provider' });
        try {
          const models = await providerModels(id, this.commands[id] || provider.command, this.providerOptions[id]);
          sendJson(res, 200, { models });
        } catch {
          sendJson(res, 503, { error: 'models_unavailable' });
        }
      } else if (pathname === '/api/tasks' && req.method === 'GET') {
        const result = await this.taskManager.snapshot();
        if (!res.destroyed) sendJson(res, result.error ? 503 : 200, result);
      } else if (pathname === '/api/tasks/stop' && req.method === 'POST') {
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
          sendJson(res, 415, { error: 'Expected JSON.' }); return;
        }
        try {
          const body = await readJson(req, 1024);
          if (typeof body.token !== 'string' || body.token.length > 100 || typeof body.force !== 'boolean'
            || Object.keys(body).some(k => !['token', 'force'].includes(k))) throw new Error('Invalid stop request.');
          sendJson(res, 200, await this.taskManager.stop(body.token, body.force));
        } catch (error) { sendJson(res, 409, { error: error.message }); }
      } else sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }
    if (req.method === 'POST' && ['/api/session/backup', '/api/session/restore/preview', '/api/session/restore'].includes(pathname)) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (!isLoopbackAddress(req.socket?.remoteAddress)
        || !isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)
        || req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { error: 'local_only' });
        return;
      }
      const exporting = pathname === '/api/session/backup';
      const preview = pathname.endsWith('/preview');
      const zip = !exporting && /^multipart\/form-data;/i.test(req.headers['content-type'] || '');
      if (!zip && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        sendJson(res, 415, { error: 'Send a CliDeck backup.' });
        return;
      }
      const applying = !exporting && !preview;
      if (applying && this.restoringBackup) { sendJson(res, 409, { error: 'A restore is already in progress.' }); return; }
      if (applying) this.restoringBackup = true;
      try {
        const body = zip ? null : await readJson(req, MAX_BACKUP_BYTES + 64 * 1024);
        if (exporting) {
          const backup = createBackup(this, body.browser);
          if (req.headers.accept === 'application/zip') await exportWorkspace(this, backup, res);
          else {
            res.setHeader('Content-Disposition', `attachment; filename="clideck-backup-${backup.createdAt.replace(/[:.]/g, '-')}.json"`);
            sendJson(res, 200, backup);
          }
        } else {
          const result = zip ? await readWorkspace(this, req, preview)
            : preview ? previewBackup(this, body.backup) : restoreBackup(this, body.backup, body.selection);
          if (applying && (zip ? result.applyPlugins : body.selection.settings.includes('plugins'))) {
            try { await this.pluginManager.applySavedSettings(); }
            catch { result.warnings.push('Plugin settings were saved. Restart CliDeck to apply them.'); }
          }
          delete result.applyPlugins;
          sendJson(res, 200, result);
        }
      } catch (error) {
        if (res.headersSent) res.destroy();
        else sendJson(res, 400, { error: error instanceof SyntaxError ? 'This file is not valid backup JSON.' : error.message });
      } finally { if (applying) this.restoringBackup = false; }
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/backup') {
      if (!isLoopbackAddress(req.socket?.remoteAddress)
        || !isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)
        || req.headers['sec-fetch-site'] === 'cross-site') {
        sendJson(res, 403, { error: 'local_only' });
        return;
      }
      const createdAt = new Date().toISOString();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="clideck-sessions-${createdAt.replace(/[:.]/g, '-')}.json"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify({
        format: 'clideck-session-backup', version: 1, createdAt,
        sessions: this.persistence.list(),
        projects: this.configStore.get().projects || [],
      }, null, 2));
      return;
    }
    if (await this.pluginHttp.handle(req, res, pathname)) return;
    if (req.method === 'POST' && (pathname === '/ask' || pathname === '/api/session/ask')) {
      await this.handleAsk(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/annotate') {
      await this.handleAnnotate(req, res);
      return;
    }
    if (req.method === 'POST' && pathname === '/show') {
      await this.handleShow(req, res);
      return;
    }
    if (req.method === 'PUT' && pathname === '/upload') {
      await this.handleUpload(req, res);
      return;
    }
    const contentMatch = req.method === 'GET'
      ? pathname.match(/^\/content\/([A-Za-z0-9_-]+)$/)
      : null;
    if (contentMatch) {
      await this.handleContent(req, res, contentMatch[1]);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/session/agents') {
      this.handleAgents(req, res);
      return;
    }
    if (req.method === 'GET') {
      if (await servePluginStatic(req, res, this.pluginManager)) return;
      await serveStatic(req, res, { uiVersion: this.uiVersion });
      return;
    }

    const match = req.method === 'POST' ? req.url.match(HOOK_ROUTE_RE) : null;
    const session = match ? this.sessions.get(match[1]) : null;
    if (!match || !session) {
      res.writeHead(404).end();
      return;
    }

    // A restarted terminal reuses its CliDeck ID; hooks from the old process do not.
    if (['codex', 'antigravity'].includes(session.provider.id) && req.headers['x-clideck-launch'] !== session.hookToken) {
      res.writeHead(204).end();
      return;
    }

    try {
      const payload = await readJson(req, match[2] === 'user' ? MAX_CONTROL_TEXT * 6 + 4096 : undefined);
      // The process can be replaced while the request body is arriving.
      if (session.restarting || this.sessions.get(session.id) !== session) {
        res.writeHead(204).end();
        return;
      }
      if (session.provider.acceptsHook && !session.provider.acceptsHook(session, match[2], payload)) {
        res.writeHead(204).end();
        return;
      }
      this.archive.hook(session, match[2], payload, session.provider.resumeMetadata?.(payload));
      // Clear the previous conversation before attaching this hook's new
      // transcript, or the clear handler would stop the new context monitor.
      session.handleHook(match[2], payload);
      session.pendingSubmission?.observeHook?.(match[2], payload);
      const resumeMetadata = session.provider.resumeMetadata?.(payload);
      if (resumeMetadata) {
        session.recordResumeMetadata(resumeMetadata);
        this.persistence.recordResumeMetadata(session.id, resumeMetadata);
        this.nativeHistory.capture(this.persistence.get(session.id), resumeMetadata.transcriptPath, session.archiveProfileRoot);
      }
      res.writeHead(204).end();
    } catch {
      res.writeHead(400).end();
    }
  }

  async handleAsk(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      return;
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)) {
      sendJson(res, 403, { ok: false, error: 'origin_forbidden' });
      return;
    }
    let request;
    try {
      request = parseAskRequest(await readJson(req, MAX_CONTROL_TEXT + 1024));
    } catch {
      request = null;
    }
    if (!request) {
      sendJson(res, 400, { ok: false, error: 'invalid_request' });
      return;
    }

    const entries = this.persistence.list();
    const caller = request.callerSessionId
      ? resolveLiveCaller(entries, this.sessions, request.callerSessionId) : null;
    if (request.callerSessionId && !caller) {
      sendJson(res, 404, {
        ok: false,
        error: 'unknown_caller',
        message: 'Caller session is not active.',
      });
      return;
    }
    const candidates = caller
      ? entries.filter((entry) => entry.id !== caller.entry.id)
      : entries;
    const projects = this.configStore.get().projects;
    const resolved = resolveAskTarget(candidates, request.target, {
      caller: caller?.entry,
      projects,
    });
    const targets = listAskTargets(candidates, this.sessions, projects);
    if (resolved.error === 'unknown_target' || resolved.error === 'unknown_project') {
      sendJson(res, 404, {
        ok: false, error: resolved.error, message: resolved.message, targets,
      });
      return;
    }
    if (resolved.error) {
      sendJson(res, 409, {
        ok: false,
        error: resolved.error,
        candidateIds: resolved.candidateIds,
        candidateProjectIds: resolved.candidateProjectIds,
        message: resolved.message,
        targets,
      });
      return;
    }
    const available = request.steer
      ? availableSteerSession(resolved.entry, this.sessions, this.askCoordinator)
      : availableAskSession(resolved.entry, this.sessions, this.askCoordinator);
    if (available.error) {
      sendJson(res, 409, {
        ok: false,
        error: available.error,
        ...(available.message && { message: available.message }),
        ...(available.error === 'busy' && available.steerable && {
          message: 'Target session is working. Re-run with --steer to inject this message now.',
        }),
      });
      return;
    }

    const source = caller ? { fromId: caller.entry.id, fromName: caller.entry.name || '', question: request.text } : undefined;
    const text = caller
      ? `[CliDeck ${request.steer ? 'steer' : 'ask'} from ${sessionAddress(caller.entry, projects)}]\n\n${request.text}`
      : request.text;
    if (request.steer) {
      const result = await this.askCoordinator.steer(available.session, text, source);
      sendJson(res, result.ok ? 200 : 409, result);
      return;
    }
    const result = await this.askCoordinator.ask(
      available.session,
      text,
      request.timeoutMs,
      source,
    );
    const statusCode = result.ok ? 200
      : result.error === 'timeout' ? 504
        : ['busy', 'unavailable', 'target_closed', 'no_reply', 'user_typing', 'delivery_interrupted'].includes(result.error) ? 409 : 500;
    sendJson(res, statusCode, result);
  }

  // The ask already returned a timeout. Its reply waits for the caller to be idle and is sent once.
  reportLateReply({ fromId, toId, question, sentAt, answer }) {
    const entry = this.persistence.get(toId);
    if (!entry || !this.persistence.get(fromId)) return;
    const from = sessionAddress(entry, this.configStore.get().projects);
    const asked = question.replace(/\s+/g, ' ').trim();
    const time = new Date(sentAt).toTimeString().slice(0, 5);
    this.agentErrors.report({
      key: `ask:${randomUUID()}`, sessionId: fromId, operation: `late ask reply from ${from}`.slice(0, 100), text: 'Late ask reply.',
      message: `[CliDeck late reply from ${from}]\n`
        + `Your ask from ${time} timed out, but the agent has now finished it. Do not resend it.\n`
        + `You asked: ${JSON.stringify(asked.length > 200 ? `${asked.slice(0, 199)}…` : asked)}\n\n${answer}`,
    });
  }

  async handleAnnotate(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      return;
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)) {
      sendJson(res, 403, { ok: false, error: 'origin_forbidden' });
      return;
    }
    let request;
    try {
      request = parseAnnotateRequest(await readJson(req));
    } catch {
      request = null;
    }
    if (!request) {
      sendJson(res, 400, { ok: false, error: 'invalid_request' });
      return;
    }
    const caller = resolveLiveCaller(
      this.persistence.list(),
      this.sessions,
      request.sessionId,
    );
    if (!caller) {
      sendJson(res, 404, {
        ok: false,
        error: 'unknown_session',
        message: 'Caller session is not active.',
      });
      return;
    }
    let content;
    try {
      content = await this.contentStore.addImage(
        caller.entry.id,
        caller.entry.cwd,
        request.path,
      );
      sendPromptResult(res, await this.promptCoordinator.prompt(
        caller.entry.id,
        {
          annotate: {
            contentId: content.contentId,
            url: content.url,
            name: content.name,
          },
        },
        request.timeoutMs,
      ));
    } catch (error) {
      const known = error instanceof ContentError;
      sendJson(res, known ? error.status : 500, {
        ok: false,
        error: known ? error.code : 'annotate_failed',
        message: known ? error.message : 'Could not annotate this image.',
      });
    } finally {
      if (content) this.contentStore.remove(caller.entry.id, content.contentId);
    }
  }

  async handleUpload(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      return;
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)) {
      sendJson(res, 403, { ok: false, error: 'origin_forbidden' });
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      req.resume();
      sendJson(res, 400, { ok: false, error: 'invalid_request' });
      return;
    }
    const sessionId = String(url.searchParams.get('sessionId') || '').trim();
    const name = url.searchParams.get('name');
    const caller = resolveLiveCaller(this.persistence.list(), this.sessions, sessionId);
    if (!caller) {
      req.resume();
      sendJson(res, 404, {
        ok: false,
        error: 'unknown_session',
        message: 'Caller session is not active.',
      });
      return;
    }
    const declaredSize = Number(req.headers['content-length']);
    if (Number.isFinite(declaredSize) && declaredSize > MAX_UPLOAD_BYTES) {
      req.resume();
      sendJson(res, 413, {
        ok: false,
        error: 'too_large',
        message: 'Upload exceeds the 100MB limit.',
      });
      return;
    }
    try {
      const upload = await saveUpload(req, caller.entry.cwd, name);
      const event = { type: 'upload.done', sessionId: caller.entry.id, ...upload };
      this.archive.asset(this.sessions.get(caller.entry.id), { ...upload, origin: 'upload' });
      this.broadcast(event);
      sendJson(res, 200, { ok: true, path: upload.path, name: upload.name });
    } catch (error) {
      req.resume();
      const known = error instanceof UploadError;
      sendJson(res, known ? error.status : 500, {
        ok: false,
        error: known ? error.code : 'upload_failed',
        message: known ? error.message : 'Could not save this upload.',
      });
    }
  }

  async handleShow(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      return;
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)) {
      sendJson(res, 403, { ok: false, error: 'origin_forbidden' });
      return;
    }

    const upload = req.headers['content-type'] === 'application/octet-stream';
    let request;
    try {
      request = upload
        ? Object.fromEntries(new URL(req.url, 'http://localhost').searchParams)
        : await readJson(req, MAX_SHOW_REQUEST_BYTES);
    } catch (error) {
      if (error.message === 'request too large') {
        sendJson(res, 413, {
          ok: false,
          error: 'too_large',
          message: 'Content payload exceeds the 2MB limit.',
        });
        return;
      }
      request = null;
    }
    const validBase = request && typeof request === 'object' && !Array.isArray(request)
      && typeof request.sessionId === 'string' && request.sessionId.trim()
      && request.sessionId.length <= 200 && !request.sessionId.includes('\0');
    const hasPath = typeof request?.path === 'string';
    const hasPayload = typeof request?.payload === 'string';
    const validPath = hasPath && request.path.trim()
      && request.path.length <= 4096 && !request.path.includes('\0');
    const validKind = request?.kind === undefined
      || (typeof request.kind === 'string' && request.kind.trim()
        && request.kind.length <= 32 && !request.kind.includes('\0'));
    const validPayload = hasPayload
      && typeof request.kind === 'string' && request.kind.trim()
      && typeof request.name === 'string' && request.name.trim()
      && request.name.length <= 255 && !request.name.includes('\0');
    if (!validBase || (upload && !hasPath) || hasPath === hasPayload || !validKind
      || (hasPath ? !validPath : !validPayload)) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: 'Provide one content path, or a named and typed payload.',
      });
      return;
    }

    const caller = resolveLiveCaller(
      this.persistence.list(),
      this.sessions,
      request.sessionId,
    );
    if (!caller) {
      sendJson(res, 404, {
        ok: false,
        error: 'unknown_session',
        message: 'Caller session is not active.',
      });
      return;
    }

    let content;
    try {
      if (upload) {
        content = await this.contentStore.addStream(caller.entry.id, request.path, request.kind, req);
        if (this.sessions.get(caller.entry.id) !== caller.session || caller.session.closed) {
          this.contentStore.remove(caller.entry.id, content.contentId);
          throw new ContentError('unknown_session', 'Caller session is not active.', 404);
        }
      } else if (hasPayload) {
        content = this.contentStore.addPayload(caller.entry.id, request.payload, request.kind, request.name);
      } else {
        content = await this.contentStore.addFile(caller.entry.id, caller.entry.cwd, request.path, request.kind);
      }
      this.publishContent(caller.entry.id, content, true);
      sendJson(res, 200, { ok: true, ...content });
    } catch (error) {
      if (!content && !upload && hasPath && request.canUpload === true
        && ['outside_scope', 'invalid_cwd', 'not_found', 'EACCES', 'EPERM'].includes(error.code)) {
        sendJson(res, 200, { ok: true, upload: true });
        return;
      }
      const known = error instanceof ContentError;
      sendJson(res, known ? error.status : 500, {
        ok: false,
        error: known ? error.code : 'content_failed',
        message: known ? error.message : 'Could not show this content.',
      });
    }
  }

  async handleContent(req, res, contentId) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      res.writeHead(403).end();
      return;
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin, req.headers.host, this.host)) {
      res.writeHead(403).end();
      return;
    }
    const content = this.contentStore.get(contentId);
    if (!content) {
      res.writeHead(404).end();
      return;
    }
    const served = await serveContent(req, res, content);
    if (!served && content.persistent) {
      this.contentStore.remove(content.sessionId, contentId);
      this.persistAssets(content.sessionId);
    }
  }

  handleAgents(req, res) {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      sendJson(res, 403, { ok: false, error: 'local_only' });
      return;
    }
    const url = new URL(req.url, 'http://localhost');
    const callerSessionId = String(url.searchParams.get('callerSessionId') || '').trim();
    if (!callerSessionId) {
      sendJson(res, 400, {
        ok: false,
        error: 'missing_caller',
        message: 'CLIDECK_SESSION_ID is required.',
      });
      return;
    }
    const entries = this.persistence.list();
    const caller = resolveLiveCaller(entries, this.sessions, callerSessionId);
    if (!caller) {
      sendJson(res, 404, {
        ok: false,
        error: 'unknown_caller',
        message: 'Caller session is not active.',
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      agents: listSessionAgents(
        entries,
        this.sessions,
        this.askCoordinator,
        caller,
        this.configStore.get().projects,
        { all: url.searchParams.get('all') === 'true' },
      ),
    });
  }

  close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    clearInterval(this.autoSaveTimer);
    this.autoSaveTimer = null;
    this.closePromise = (async () => {
      try {
        const monitorsClosed = this.monitors.close?.();
        const errorsClosed = this.agentErrors.close();
        const requestsClosed = this.pluginRequests.close();
        await this.updates?.close();
        if (monitorsClosed) await monitorsClosed;
        if (errorsClosed) await errorsClosed;
        const sessions = [...this.sessions.values()];
        const closed = sessions.map((session) => session.waitForClose?.() || Promise.resolve());
        for (const session of sessions) session.close();
        await Promise.all([...closed, requestsClosed]);
        await this.nativeSeed;
        await Promise.all([...this.nativeHistory.pending.values()].map(state => state.done));
        await this.archive.close();
        await this.pluginManager.close();
        this.saveState('shutdown');
        for (const client of this.clients) client.close();
        await new Promise((resolve) => {
          this.webSocketServer.close(() => this.httpServer.close(resolve));
        });
      } finally {
        try {
          this.persistence.close();
        } finally {
          this.serverLock?.release();
        }
      }
    })();
    return this.closePromise;
  }
}

function parseArgs(argv, env = process.env) {
  const options = {};
  const flags = { '--port': 'port', '--host': 'host', '--cwd': 'cwd', '--command': 'command', '--data-dir': 'dataDir' };
  for (let index = 0; index < argv.length; index += 1) {
    const [flag, ...inline] = argv[index].split('=');
    if (!flags[flag]) throw new Error(`Unknown option: ${flag}`);
    const value = inline.length ? inline.join('=') : argv[++index];
    if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
    options[flags[flag]] = value;
  }
  const port = options.port ?? (env.CLIDECK_PORT || env.PORT);
  if (port !== undefined) {
    if (!/^\d+$/.test(port) || Number(port) > 65535) {
      throw new Error('Port must be an integer from 0 to 65535.');
    }
    options.port = Number(port);
  }
  return options;
}

function createShutdown(server, exit = (code) => process.exit(code)) {
  let shutdownPromise = null;
  return () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = server.close().then(
      () => exit(0),
      () => exit(1),
    );
    return shutdownPromise;
  };
}

function installShutdownHandlers(server, runtime = process) {
  const shutdown = createShutdown(server, (code) => runtime.exit(code));
  runtime.once('SIGINT', shutdown);
  runtime.once('SIGTERM', shutdown);
  return shutdown;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv, env);
  const host = options.host || '127.0.0.1';
  const port = Number(options.port ?? 4000);
  if (!isLoopbackHost(host)) {
    throw new Error(`CliDeck v2 is localhost-only; refusing non-loopback host "${host}".`);
  }
  const freshInstall = !existsSync(options.dataDir || DEFAULT_DATA_DIR);
  const lock = new ServerLock({ dataDir: options.dataDir || DEFAULT_DATA_DIR });
  const acquired = lock.acquire({ host, port, url: serverUrl(host, port) });
  if (!acquired.ok) {
    const url = acquired.lock?.url || serverUrl(host, acquired.lock?.port || port);
    console.log(alreadyRunningLine(url, process.stdout.isTTY));
    return { alreadyRunning: true, lock: acquired.lock };
  }

  let server;
  let address;
  try {
    if (!options.dataDir || require('path').resolve(options.dataDir) === DEFAULT_DATA_DIR) {
      const migrated = require('./legacy-migration').migrateLegacy({ dataDir: options.dataDir || DEFAULT_DATA_DIR });
      if (migrated) console.log(`Imported ${migrated.sessions} legacy CliDeck sessions. Resume them from the sidebar.`);
    }
    server = new HeadlessServer({ ...options, serverLock: lock, freshInstall });
    address = await server.listen();
  } catch (error) {
    server?.persistence.close();
    lock.release();
    throw error;
  }
  lock.update({ host: address.host, port: address.port, url: address.httpUrl });
  console.log(startupBanner({
    version: ENGINE_BUILD_VERSION, url: address.httpUrl, isTTY: process.stdout.isTTY,
  }));
  installShutdownHandlers(server);
  const { Updates } = require('./updates');
  let notifiedVersion = '';
  server.updates = new Updates({ onChange: event => {
    server.broadcast(event);
    if (event.state === 'available' && event.latestVersion !== notifiedVersion) {
      notifiedVersion = event.latestVersion;
      void notifyUpdate({ currentVersion: event.currentVersion,
        sourceCheckout: existsSync(require('path').join(__dirname, '../.git')),
        check: async () => event.latestVersion });
    }
  } });
  void server.updates.check();
  return { server, address, lock };
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  HeadlessServer,
  createShutdown,
  installShutdownHandlers,
  main,
  parseArgs,
};
