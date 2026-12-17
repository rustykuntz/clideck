const { EventEmitter } = require('events');
const { randomUUID } = require('crypto');
const { delimiter, join } = require('path');
const pty = require('./pty');
const { Screen } = require('./screen');
const { migrateLegacyHooks } = require('./legacy-hooks');
const { hasNonemptyFile, waitForNonemptyFile } = require('./transcript-file');
const { augmentedPath } = require('./custom-command');
const { nativeProfile } = require('./session-archive');
const { wakeSettings, betweenWakes, autoClearAt, firstMessage } = require('./session-wake');
const { resetBeforeWake } = require('./wake-reset');
const { taskPreview } = require('./task-preview');

const BRACKETED_PASTE_START = '\x1b[200~';
const BRACKETED_PASTE_END = '\x1b[201~';
const TRANSCRIPT_READY_TIMEOUT_MS = 5000;
const CLOSE_GRACE_MS = 1500;
const OUTPUT_BATCH_MS = 100;
const USER_ACTIVITY_GRACE_MS = 4000;
// xterm sends focus/device/cursor/colour reports through the same onData path as
// keystrokes. They still belong on the PTY, but cannot take ownership of a turn.
const TERMINAL_REPORT = /^(?:\x1b\[(?:[IO]|\??\d+;\d+R|[?>][\d;]*c|0n|\?[\d;]+u)|\x1b\](?:4;\d+|10|11|12);rgb:[\da-f/]+(?:\x07|\x1b\\))+$/i;
const COLORFGBG_BY_THEME = {
  light: '0;15',
  dark: '15;0',
};

function normalizePaste(text) {
  return text.replace(/\r\n?/g, '\n').replace(/\x1b/g, '\\x1b');
}

function sessionEnvironment(launchEnv, sessionId, port, colorfgbg, serverUrl = `http://127.0.0.1:${port}`) {
  return {
    ...process.env,
    ...launchEnv,
    PATH: [join(__dirname, 'bin'), augmentedPath(launchEnv?.PATH || process.env.PATH)].join(delimiter),
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    CLIDECK_NEXT_SESSION_ID: sessionId,
    CLIDECK_SESSION_ID: sessionId,
    CLIDECK_PORT: String(port),
    CLIDECK_URL: serverUrl,
    ...(colorfgbg && { COLORFGBG: colorfgbg }),
  };
}

class AgentSession extends EventEmitter {
  constructor(options) {
    super();
    this.provider = options.provider;
    if (!this.provider) throw new Error('provider is required');
    this.id = options.id || randomUUID();
    this.name = typeof options.name === 'string' ? options.name.trim() : '';
    this.command = options.command || this.provider.command;
    this.commandId = options.commandId || '';
    this.commandLabel = options.commandLabel || '';
    if (Object.prototype.hasOwnProperty.call(options, 'projectId')) {
      this.projectId = options.projectId || null;
    }
    this.cwd = options.cwd || process.cwd();
    this.cols = Number(options.cols || 120);
    this.rows = Number(options.rows || 40);
    this.port = options.port;
    this.serverUrl = options.serverUrl || `http://127.0.0.1:${this.port}`;
    this.muted = options.muted === true;
    this.readAloud = options.readAloud === true;
    this.lastAgentAt = Number(options.lastAgentAt) || null;
    this.lastUserAt = Number(options.lastUserAt) || null;
    Object.assign(this, wakeSettings(options));
    this.wakeConfig = options.wakeConfig || (() => ({}));
    const resumed = Boolean(options.providerOptions?.resumeHandle);
    const wake = resumed ? options.wakeState : null;
    // Fresh until a turn starts. Pasted prompts are lost if the CLI closes before they are sent.
    this.freshConversation = resumed ? wake?.freshConversation === true : true;
    this.promptsPasted = false;
    // lastAgentAt spans conversations for sidebar ordering. The header follows only the current one.
    this.awaitingFirstReply = !resumed || wake?.awaitingFirstReply === true;
    const lastCompletion = this.lastAgentAt >= this.lastUserAt ? this.lastAgentAt : 0;
    this.completedAt = resumed ? (wake?.completedAt ?? lastCompletion ?? 0) : 0;
    this.userActiveAt = wake?.userActiveAt || 0;
    this.interrupted = false;
    this.wakeTokens = wake?.usedTokens ?? null;
    this.awaitingNativeIdle = this.provider.id === 'antigravity';
    this.turnStarted = false;
    this.queuedPrompt = false;
    // Screen clear count when a /clear was typed, until the fresh screen confirms it.
    this.typedClear = null;
    // The conversation replaced by CliDeck's own clear.
    this.clearedHandle = '';
    this.now = options.now || Date.now;
    this.userActivityUntil = 0;
    this.autoClearTimer = null;
    this.pendingSubmission = null;
    this.colorfgbg = COLORFGBG_BY_THEME[options.theme];
    this.screen = new Screen(this.cols, this.rows);
    this.userPrompts = [];
    this.pendingPromptEchoes = [];
    this.replyOwner = null;
    this.rawInputOrigin = '';
    this.recordedPromptIds = new Set();
    this.status = null;
    this.stagedPrefix = '';
    this.nativeDraftStarted = false;
    this.menu = [];
    this.menuContext = '';
    this.menuKey = JSON.stringify({ choices: [], context: '' });
    this.turnOpen = false;
    this.pendingFinal = false;
    this.pendingFinalText = '';
    this.baselineCandidate = '';
    this.lastUpdate = '';
    this.latestUpdate = '';
    this.currentTask = '';
    this.closed = false;
    this.sessionStarted = !this.provider.requiresSessionStart;
    this.submitTimer = null;
    this.submitRetryTimer = null;
    this.promptSubmitDelay = options.promptSubmitDelay
      || ((length) => Math.min(1500, Math.max(250, 200 + Math.ceil(length / 100) * 75)));
    this.submitRetryMs = Number(options.submitRetryMs ?? 1500);
    this.activityTimer = null;
    this.outputBuffer = '';
    this.outputTimer = null;
    this.lastOutputFlushAt = 0;
    this.screenBuffer = '';
    this.terminalModeBuffer = '';
    this.terminalModeTail = '';
    this.bracketedPasteMode = false;
    this.outputBatchMs = Number(options.outputBatchMs ?? OUTPUT_BATCH_MS);
    this.closeKillTimer = null;
    this.launchOptions = options.providerOptions || {};
    this.launchCleanup = () => {};
    this.terminal = null;
    this.closeRequested = false;
    this.closeSubmitted = false;
    this.resumeTranscriptPath = '';
    this.contextUsage = undefined;
    this.model = null;
    this.modelOverride = options.modelOverride || '';
    this.hookToken = randomUUID();
    this.activeHookTurn = '';
    this.observedCodexTurn = '';
    this.completedHookTurns = new Set();
    this.contextTranscriptPath = String(options.contextTranscriptPath || '');
    this.stopContextMonitor = () => {};
    this.resumeHandle = String(this.launchOptions.resumeHandle || '');
    this.resumeOutput = '';
    this.transcriptWaitMs = Number(options.transcriptWaitMs ?? TRANSCRIPT_READY_TIMEOUT_MS);
    this.closeGraceMs = Number(options.closeGraceMs ?? CLOSE_GRACE_MS);
    this.closedPromise = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  start(createdFields = {}) {
    const launch = this.provider.createLaunch({
      ...this.launchOptions,
      command: this.command,
      cwd: this.cwd,
      port: this.port,
      serverUrl: this.serverUrl,
      sessionId: this.id,
      hookToken: this.hookToken,
    });
    const extraArgs = Array.isArray(this.launchOptions.extraArgs)
      ? this.launchOptions.extraArgs.filter((value) => typeof value === 'string')
      : [];
    this.launchCleanup = launch.cleanup || (() => {});
    const env = sessionEnvironment(launch.env, this.id, this.port, this.colorfgbg, this.serverUrl);
    // Keep only the transcript boundary, never the environment/credentials.
    const args = [...extraArgs, ...(launch.args || [])];
    this.archiveProfileRoot = nativeProfile(this.provider.id, env, this.cwd, args);
    migrateLegacyHooks(this.provider.id, env, this.cwd);
    try {
      this.terminal = pty.spawn(launch.command, args, {
        name: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
        cwd: this.cwd,
        env,
      });
    } catch (error) {
      this.launchCleanup();
      throw error;
    }

    this.terminal.onData((data) => this.handleOutput(data));
    this.terminal.onExit(({ exitCode, signal }) => this.handleExit(exitCode, signal));
    this.attachContextMonitor(this.contextTranscriptPath);
    this.emitProtocol('session.created', {
      protocol: 1,
      provider: this.provider.id,
      name: this.name,
      pid: this.terminal.pid,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      muted: this.muted,
      readAloud: this.readAloud,
      ...wakeSettings(this),
      modelOverride: this.modelOverride,
      live: true,
      bracketedPaste: this.bracketedPasteMode,
      projectId: this.projectId ?? null,
      awaitingFirstReply: this.awaitingFirstReply,
      ...(this.lastAgentAt && { lastAgentAt: this.lastAgentAt }),
      ...(this.lastUserAt && { lastUserAt: this.lastUserAt }),
      ...(this.contextUsage !== undefined && { contextUsage: this.contextUsage }),
      ...(this.commandId && { commandId: this.commandId, label: this.commandLabel }),
      ...createdFields,
    });
  }

  pasteStartupPrompts(confirmedReset = false) {
    if (!this.freshConversation || this.promptsPasted || !this.promptIds.length || !this.provider.resetCommand
      || !this.terminal || !this.sessionStarted || (!confirmedReset && !this.bracketedPasteMode) || !betweenWakes(this)) return;
    const prefix = firstMessage(this, '');
    if (!prefix) return;
    this.promptsPasted = true;
    this.stagedPrefix = prefix;
    this.saveWakeState();
    this.paste(prefix);
  }

  scheduleAutoClear() {
    clearTimeout(this.autoClearTimer);
    if (!this.terminal || !betweenWakes(this) || this.hasDraft()) return;
    const deadline = autoClearAt(this);
    if (!Number.isFinite(deadline)) return;
    this.autoClearTimer = setTimeout(() => {
      this.flushScreen();
      if (!betweenWakes(this) || this.hasDraft()) return;
      if (this.isUserTyping() || autoClearAt(this) > this.now()) this.scheduleAutoClear();
      else this.resetWithNativeInput([]);
    }, Math.max(0, Math.max(deadline, this.userActivityUntil) - this.now()));
    this.autoClearTimer.unref();
  }

  // Clear on request. The auto-clear opt-in, age and size rules do not apply.
  async clearConversation() {
    if (!this.terminal || this.closed || !this.provider.resetCommand) return { ok: false, error: 'unsupported' };
    this.flushScreen();
    if (this.freshConversation) return { ok: true };
    if (!betweenWakes(this) || this.awaitingNativeIdle || this.hasDraft() || this.isUserTyping()) {
      return { ok: false, error: 'busy' };
    }
    return this.resetWithNativeInput([]).completion;
  }

  confirmTypedClear() {
    if (this.typedClear === null
      || !this.provider.freshScreen(this.screen.lines().slice(-this.screen.rows), this.screen.clearCount > this.typedClear)) return;
    this.typedClear = null;
    this.resetConversation();
    this.pasteStartupPrompts(true);
  }

  resetWithNativeInput(keys) {
    return resetBeforeWake(this, () => {
      this.pasteStartupPrompts(true);
      for (const key of keys) this.writeInput(key, { fromUser: true });
    }, keys);
  }

  paste(text) {
    this.terminal.write(BRACKETED_PASTE_START + normalizePaste(text) + BRACKETED_PASTE_END);
  }

  saveWakeState() {
    this.emit('wake-state', {
      freshConversation: this.freshConversation,
      awaitingFirstReply: this.awaitingFirstReply,
      completedAt: this.completedAt,
      userActiveAt: this.userActiveAt,
      usedTokens: this.wakeTokens,
    });
  }

  resetConversation(confirmed = true) {
    this.stopContextMonitor();
    this.contextTranscriptPathActive = '';
    if (confirmed) {
      this.resumeTranscriptPath = '';
      this.resumeHandle = '';
      this.emit('conversation-cleared');
    }
    this.freshConversation = confirmed;
    this.promptsPasted = false;
    this.stagedPrefix = '';
    this.nativeDraftStarted = false;
    this.completedAt = 0;
    this.userActiveAt = 0;
    this.interrupted = false;
    this.wakeTokens = null;
    this.latestUpdate = '';
    this.awaitingFirstReply = true;
    this.contextUsage = null;
    this.saveWakeState();
    this.scheduleAutoClear();
    if (this.status) this.emitProtocol('status', { state: this.status, contextUsage: null, awaitingFirstReply: true });
  }

  emitProtocol(type, fields = {}) {
    if (type !== 'output') this.flushPending();
    if (this.replyOwner && ['agent.update', 'agent.final', 'menu'].includes(type)) {
      this.emit('reply', { type, sessionId: this.id, ...this.replyOwner, ...fields });
    }
    this.emit('event', { type, sessionId: this.id, ...fields });
  }

  endReply(reason) {
    const owner = this.replyOwner;
    this.replyOwner = null;
    if (owner) this.emit('reply', { type: 'turn.ended', sessionId: this.id, ...owner, reason });
  }

  queueOutput(data, includeScreen) {
    this.outputBuffer += data;
    this.terminalModeBuffer += data;
    if (includeScreen) this.screenBuffer += data;
    if (this.outputTimer) return;
    const delay = this.outputBatchMs - (Date.now() - this.lastOutputFlushAt);
    if (delay <= 0) {
      this.flushPending();
      return;
    }
    this.outputTimer = setTimeout(() => this.flushPending(), delay);
    this.outputTimer.unref?.();
  }

  flushPending() {
    const hadOutput = Boolean(this.outputBuffer);
    this.flushOutput();
    this.flushTerminalModes();
    this.flushScreen();
    if (hadOutput) this.lastOutputFlushAt = Date.now();
  }

  flushOutput() {
    clearTimeout(this.outputTimer);
    this.outputTimer = null;
    if (!this.outputBuffer) return;
    const data = this.outputBuffer;
    this.outputBuffer = '';
    this.emit('event', { type: 'output', sessionId: this.id, data });
  }

  flushScreen() {
    if (!this.screenBuffer) return;
    const data = this.screenBuffer;
    this.screenBuffer = '';
    if (this.restarting) return;
    this.screen.write(data);
    this.analyzeScreen();
    this.confirmTypedClear();
    this.settlePendingFinal();
    this.pasteStartupPrompts();
    this.submitCloseIfReady();
    this.pendingSubmission?.observeScreen?.(this.screen);
  }

  flushTerminalModes() {
    if (!this.terminalModeBuffer) return;
    const previous = this.bracketedPasteMode;
    const data = `${this.terminalModeTail}${this.terminalModeBuffer}`;
    this.terminalModeBuffer = '';
    for (const match of data.matchAll(/\x1b(?:\[\?([0-9;]*)([hl])|c)/g)) {
      if (match[0] === '\x1bc') this.bracketedPasteMode = false;
      else if (match[1].split(';').includes('2004')) this.bracketedPasteMode = match[2] === 'h';
    }
    this.terminalModeTail = data.slice(-64);
    if (this.bracketedPasteMode !== previous) this.emit('event', this.snapshot());
  }

  emitAgentUpdate(text) {
    this.latestUpdate = text;
    this.emitProtocol('agent.update', { text });
  }

  setStatus(state) {
    if (state !== 'working' && state !== 'idle') return;
    if (state === 'working') {
      clearTimeout(this.submitRetryTimer);
      this.submitRetryTimer = null;
      if (this.pendingSubmission?.submitted) this.pendingSubmission = null;
    }
    const changed = this.status !== state;
    if (changed && state === 'working') this.latestUpdate = '';
    this.status = state;
    if (state === 'idle') {
      this.pasteStartupPrompts();
      this.scheduleAutoClear();
    }
    if (!changed) return;
    this.emitProtocol('status', {
      state,
      model: this.model,
      ...(this.contextUsage !== undefined && { contextUsage: this.contextUsage }),
    });
  }

  setContextUsage(usage) {
    if (usage !== null && (!usage || typeof usage !== 'object')) return;
    const previous = this.contextUsage;
    const signature = (value) => value === null ? 'null' : value && [
      value.usedTokens, value.windowTokens, value.percent, value.estimated,
    ].join(':');
    if (signature(previous) === signature(usage)) return;
    this.contextUsage = usage;
    this.wakeTokens = usage?.usedTokens ?? null;
    this.saveWakeState();
    this.scheduleAutoClear();
    if (this.status) this.emitProtocol('status', { state: this.status, contextUsage: usage });
  }

  setModel(value) {
    if (typeof value !== 'string' || !value.trim()) return;
    const model = value.trim().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 160);
    if (model === this.model) return;
    this.model = model;
    if (this.status) this.emitProtocol('status', { state: this.status, model });
  }

  attachContextMonitor(path) {
    const value = String(path || '').trim();
    if (!value || !this.provider.watchContextUsage || value === this.contextTranscriptPathActive) return;
    this.stopContextMonitor();
    this.contextTranscriptPathActive = value;
    const stop = this.provider.watchContextUsage(
      value,
      (usage) => this.setContextUsage(usage),
      { onReset: () => { this.observedCodexTurn = ''; }, onTurn: (event) => {
        if (!this.closed && !this.closeRequested && this.contextTranscriptPathActive === value) {
          this.handleCodexTurn(event);
        }
      } },
    );
    this.stopContextMonitor = () => {
      this.observedCodexTurn = '';
      stop();
    };
  }

  handleCodexTurn(event) {
    if (this.provider.id !== 'codex' || !event?.turn_id) return;
    if (event.type === 'task_started') {
      if (this.completedHookTurns.has(event.turn_id)) return;
      this.observedCodexTurn = event.turn_id;
      this.handleHook('start', { turn_id: event.turn_id });
    } else if (event.turn_id === this.activeHookTurn) {
      if (event.type === 'item_completed' && event.item?.type === 'AgentMessage'
          && event.item.phase === 'commentary' && Array.isArray(event.item.content) && this.turnOpen) {
        this.updateTask(event.item.content.find(part => part?.type === 'text')?.text);
      } else if (event.type === 'task_complete') {
        this.handleHook('stop', {
          turn_id: event.turn_id,
          last_assistant_message: event.last_agent_message,
        });
      } else if (event.type === 'turn_aborted') {
        this.completeHookTurn(event.turn_id);
        this.cancelTurn(); // An interrupted turn must not announce a stale final.
      }
    }
  }

  currentCandidate() {
    if (!this.provider.screen) return '';
    const { latestAgentText, stripMenu } = this.provider.screen;
    const lines = this.menu.length ? stripMenu(this.screen.lines()) : this.screen.lines();
    return latestAgentText(lines, this.userPrompts);
  }

  analyzeScreen() {
    if (!this.provider.screen) return;
    const { detectMenuDetails, latestAgentText, stripMenu, hasInputPrompt } = this.provider.screen;
    const lines = this.screen.lines();
    // Codex starts its native hooks lazily on the first prompt. Its branded
    // startup banner can supply the initial model; subsequent hooks own updates.
    if (!this.model) this.setModel(this.provider.screen.startupModel?.(lines));
    const menu = detectMenuDetails(lines);
    const menuKey = JSON.stringify(menu);
    if (menuKey !== this.menuKey) {
      this.menu = menu.choices;
      this.menuContext = menu.context;
      this.menuKey = menuKey;
      this.emitProtocol('menu', {
        choices: menu.choices,
        ...(menu.choices.length && { context: menu.context }),
      });
      if (menu.choices.length) this.setStatus('idle');
    }

    // Antigravity draws its prompt while still signing in. Its native idle status marks it ready.
    if (this.sessionStarted && this.status === null && !this.awaitingNativeIdle && hasInputPrompt(lines)) {
      this.setStatus('idle');
    }

    if (!this.turnOpen) return;
    if (this.provider.streamsAgentTextFromScreen === false) return;
    const candidate = latestAgentText(menu.choices.length ? stripMenu(lines) : lines, this.userPrompts);
    if (!candidate || candidate === this.baselineCandidate || candidate === this.lastUpdate) return;
    this.lastUpdate = candidate;
    this.updateTask(candidate);
    this.emitAgentUpdate(candidate);
  }

  handleOutput(data) {
    this.queueOutput(data, Boolean(this.provider.screen));
    if (this.restarting) return;
    if (!this.resumeHandle && this.provider.captureResumeHandle) {
      this.resumeOutput = `${this.resumeOutput}${data}`.slice(-64 * 1024);
      const handle = this.provider.captureResumeHandle(this.resumeOutput);
      if (handle) {
        this.resumeHandle = handle;
        this.emit('resume-metadata', { handle });
      }
    }
    if (this.provider.statusFromActivity) {
      this.setStatus('working');
      clearTimeout(this.activityTimer);
      this.activityTimer = setTimeout(() => {
        this.flushPending();
        if (this.provider.finalizeOnActivityIdle && !this.menu.length) this.finalizeTurn();
        this.setStatus('idle');
      }, this.provider.activityIdleMs);
      return;
    }
    if (this.closeRequested) this.flushScreen();
  }

  submitCloseIfReady() {
    if (!this.closeRequested || this.closeSubmitted || !this.provider.closeSubmit) return;
    const input = this.provider.closeSubmit(this.screen.lines());
    if (!input) return;
    this.closeSubmitted = true;
    this.terminal?.write(input);
  }

  beginTurn() {
    if (!this.turnOpen) this.baselineCandidate = this.currentCandidate();
    this.pendingFinal = false;
    this.pendingFinalText = '';
    this.turnOpen = true;
    this.lastUpdate = '';
  }

  updateTask(text) {
    const preview = taskPreview(text);
    if (preview) this.currentTask = preview;
  }

  finalizeTurn() {
    if (!this.turnOpen) return;
    let replied = false;
    const hasCanonicalFinal = Boolean(this.pendingFinalText);
    const candidate = this.pendingFinalText
      || (this.provider.screenFinalFallback === false ? '' : this.currentCandidate());
    if (candidate && (hasCanonicalFinal || candidate !== this.baselineCandidate)) {
      if (candidate !== this.lastUpdate) {
        this.lastUpdate = candidate;
        this.emitAgentUpdate(candidate);
      }
      const at = this.now();
      this.lastAgentAt = at;
      if (this.awaitingFirstReply) {
        this.awaitingFirstReply = false;
        this.saveWakeState();
      }
      replied = true;
      this.emitProtocol('agent.final', { text: candidate, at });
    }
    this.endReply('The turn ended without a text reply.');
    this.turnOpen = false;
    this.currentTask = '';
    this.baselineCandidate = candidate;
    this.lastUpdate = '';
    this.pendingFinalText = '';
    return replied;
  }

  finishTurn(completed = false) {
    if (completed && this.turnOpen) {
      this.completedAt = this.now();
      this.interrupted = false;
      this.freshConversation = false;
      this.saveWakeState();
    }
    this.pendingPromptEchoes = [];
    this.pendingFinal = false;
    const started = this.turnStarted;
    this.turnStarted = false;
    if (!this.finalizeTurn() && started) this.emit('turn-without-reply');
    this.setStatus('idle');
  }

  cancelTurn() {
    this.interrupted = !this.freshConversation;
    this.completedAt = this.interrupted ? this.now() : 0;
    this.saveWakeState();
    this.endReply('The agent was interrupted.');
    this.pendingPromptEchoes = [];
    this.pendingFinal = false;
    this.pendingFinalText = '';
    this.turnOpen = false;
    if (this.turnStarted) this.emit('turn-without-reply');
    this.turnStarted = false;
    this.currentTask = '';
    this.lastUpdate = '';
    this.setStatus('idle');
  }

  settlePendingFinal() {
    if (!this.pendingFinal || !this.provider.screen.hasSettledPrompt(this.screen.lines())) return;
    this.finishTurn(true);
  }

  handleHook(route, payload = {}) {
    this.flushScreen();
    const turnId = this.provider.id === 'codex' && typeof payload.turn_id === 'string' ? payload.turn_id : '';
    // Once a native continuation identifies the current turn, an untagged late
    // hook cannot safely finish it. The matching rollout completion still can.
    if (this.provider.id === 'codex' && this.observedCodexTurn && !turnId
        && (route === 'stop' || route === 'idle')) return;
    if (turnId && this.completedHookTurns.has(turnId)) return;
    if (route === 'user') {
      this.recordNativePrompt(payload);
      return;
    }
    // Codex can submit several prompts (including steering) within one turn.
    // Record those before the duplicate-start lifecycle guard.
    if (route === 'start') {
      this.typedClear = null;
      this.stagedPrefix = '';
      this.nativeDraftStarted = false;
      this.abortWakeReset('A task started before the conversation was cleared.');
      this.freshConversation = false;
      this.completedAt = 0;
      this.saveWakeState();
      if (turnId && this.activeHookTurn && turnId !== this.activeHookTurn) this.currentTask = '';
      this.recordNativePrompt(payload);
      if (!this.provider.userText) this.updateTask(payload.prompt);
    }
    if (turnId && route === 'start' && turnId === this.activeHookTurn) return;
    if (turnId && (route === 'stop' || route === 'idle') && this.activeHookTurn && turnId !== this.activeHookTurn) return;
    this.setModel(this.provider.model?.(payload));
    if (route === 'context') {
      if (this.provider.id === 'antigravity') {
        // Antigravity has no clear hook. After /clear its status line switches to a
        // conversation without usage; /resume reports the resumed conversation's usage.
        const id = payload.conversation_id;
        if (id && this.resumeHandle && id !== this.resumeHandle && payload.context_window?.current_usage === null) {
          this.handleHook('session-start', { source: 'clear' });
        }
        this.awaitingNativeIdle = payload.agent_state !== 'idle' || this.turnOpen;
        if (payload.agent_state === 'reviewing' || !this.awaitingNativeIdle) this.setStatus('idle');
        if (this.turnOpen && ['working', 'tool_use'].includes(payload.agent_state)) this.setStatus('working');
      }
      const usage = this.provider.contextUsage?.(payload);
      if (usage !== undefined) this.setContextUsage(usage);
      return;
    }
    if (route === 'start') {
      // turnOpen is already set for a message CliDeck sent. Only a second start is queued input.
      this.queuedPrompt = this.turnStarted;
      this.turnStarted = true;
      if (this.replyOwner?.nativeTurnId && turnId && this.replyOwner.nativeTurnId !== turnId) this.endReply('A different native turn started.');
      if (turnId) this.activeHookTurn = turnId;
      this.beginTurn();
      this.setStatus('working');
      return;
    }
    if (route === 'stop') {
      // Antigravity, and Claude after input queued during the turn, send Stop
      // before running that input as a new turn without a start hook. Only a
      // later native idle or Stop makes it safe to clear.
      this.awaitingNativeIdle = this.provider.id === 'antigravity'
        || (this.provider.id === 'claude-code' && this.queuedPrompt);
      this.queuedPrompt = false;
      if (this.provider.id === 'gemini') this.wakeTokens = payload.wakeTokens ?? null;
      this.completeHookTurn(turnId);
      this.pendingFinalText = this.provider.finalText?.(payload) || '';
      this.analyzeScreen();
      if (this.provider.finalizeOnStop) {
        this.finishTurn(true);
        return;
      }
      this.pendingFinal = true;
      this.settlePendingFinal();
      return;
    }
    if (route === 'idle' || route === 'session-end') {
      if (route === 'session-end') this.observedCodexTurn = '';
      this.awaitingNativeIdle = false;
      this.completeHookTurn(turnId);
      this.analyzeScreen();
      this.finishTurn();
      return;
    }
    if (route === 'session-start') {
      const source = String(payload.source || '').toLowerCase();
      if (source === 'clear' && this.provider.id === 'codex' && this.awaitingClearHook) {
        this.awaitingClearHook = false;
      } else if (source === 'clear' && !this.pendingSubmission?.reset) {
        this.resetConversation();
        this.observedCodexTurn = '';
        this.cancelTurn();
      }
      if (source !== 'compact') {
        this.sessionStarted = true;
        // The native ID is saved from here on. Save with it that the conversation is still empty.
        if (this.freshConversation) this.saveWakeState();
        this.analyzeScreen();
        if (this.provider.id === 'codex' && !this.turnOpen) this.setStatus('idle');
        this.pasteStartupPrompts();
      }
      return;
    }
    if (route === 'menu') {
      this.analyzeScreen();
      if (this.turnOpen) this.updateTask(this.provider.toolTask?.(payload));
    }
  }

  completeHookTurn(turnId) {
    if (!turnId) return;
    this.completedHookTurns.add(turnId);
    if (this.completedHookTurns.size > 32) this.completedHookTurns.delete(this.completedHookTurns.values().next().value);
    if (this.activeHookTurn === turnId) this.activeHookTurn = '';
    if (this.observedCodexTurn === turnId) this.observedCodexTurn = '';
  }

  recordNativePrompt(payload) {
    const text = this.provider.userText?.(payload);
    if (!text) return;
    const id = this.provider.id === 'claude-code' && typeof payload.prompt_id === 'string'
      ? payload.prompt_id : '';
    if (id && this.recordedPromptIds.has(id)) return;
    if (id) {
      this.recordedPromptIds.add(id);
      if (this.recordedPromptIds.size > 64) this.recordedPromptIds.delete(this.recordedPromptIds.values().next().value);
    }
    // Consume each expected echo once. Never deduplicate user text
    // against conversation history: repeated identical messages are valid.
    const match = this.pendingPromptEchoes.findIndex(expected => expected.text === text
      || this.provider.promptEchoMatches?.(expected.text, text));
    this.updateTask(match === -1 ? text : this.pendingPromptEchoes[match].text);
    if (match !== -1) {
      const [expected] = this.pendingPromptEchoes.splice(match, 1);
      // A native prompt echo after Enter, not a paste or the next completion,
      // identifies the request whose answer may leave this machine.
      this.endReply('Another request took over this turn.');
      if (expected.submitted && this.now() - expected.at < 90_000 && expected.origin !== 'agent') {
        this.replyOwner = { requestId: expected.requestId, origin: expected.origin,
          nativeTurnId: typeof payload.turn_id === 'string' ? payload.turn_id : '' };
        this.emit('reply', { type: 'turn.started', sessionId: this.id, ...this.replyOwner });
      }
      return;
    }
    this.endReply('Another request took over this turn.');
    if (this.rawInputOrigin === 'desktop') {
      this.replyOwner = { requestId: randomUUID(), origin: 'desktop',
        nativeTurnId: typeof payload.turn_id === 'string' ? payload.turn_id : '' };
      this.emit('reply', { type: 'turn.started', sessionId: this.id, ...this.replyOwner });
    }
    this.rawInputOrigin = '';
    this.emitUserTurn(text);
  }

  emitUserTurn(text, at = this.now()) {
    this.lastUserAt = at;
    this.emitProtocol('turn.user', { text, at });
  }

  isUserTyping() {
    return this.now() < this.userActivityUntil;
  }

  hasDraft() {
    return this.nativeDraftStarted || (this.interrupted && this.provider.restoresInterruptedPrompt === true
      && /[^│┃❯›>\s]/u.test(this.screen.cursorLine()));
  }

  isSubmitting() {
    return Boolean(this.pendingSubmission && !this.pendingSubmission.submitted);
  }

  markUserActivity() {
    if (this.closed || !this.terminal) return;
    this.userActivityUntil = this.now() + USER_ACTIVITY_GRACE_MS;
    if (this.pendingSubmission?.nativeInput) return;
    // Human edits also win after an automatic paste but before its delayed CR.
    // Never clear/reconstruct the native draft; tell the sender text was inserted.
    clearTimeout(this.submitTimer);
    clearTimeout(this.submitRetryTimer);
    this.submitTimer = this.submitRetryTimer = null;
    const pending = this.pendingSubmission;
    this.pendingSubmission = null;
    if (pending?.reset) {
      pending.resolve({ ok: false, error: 'delivery_interrupted', message: 'Input changed during the clear command. The wake message was held.' });
      return;
    }
    if (pending && !pending.submitted) {
      // This paste may now be edited or discarded, so it is no longer an
      // expected native submission. Do not let it block later echo matching.
      if (this.pendingPromptEchoes.at(-1) === pending.echo) this.pendingPromptEchoes.pop();
      if (pending.newTurn && this.status === 'idle') this.turnOpen = false;
      pending.resolve({ ok: false, error: 'delivery_interrupted', message:
        'The user started typing during delivery. Text was already inserted, but automatic submission was cancelled. Check the terminal before retrying.' });
    }
  }

  abortWakeReset(message) {
    if (!this.pendingSubmission?.reset) return;
    this.pendingSubmission.resolve({ ok: false, error: 'delivery_interrupted', message });
    this.pendingSubmission = null;
  }

  sendPrompt(text, { fromUser = false, requireIdle = false, origin = 'agent', requestId = randomUUID() } = {}) {
    const prompt = String(text || '').trim();
    if (!prompt || !this.terminal || this.closed) return false;
    this.flushScreen();
    const options = { origin: fromUser ? 'desktop' : origin, requestId };
    const deliver = () => {
      if (fromUser) this.userActiveAt = this.now();
      let message = prompt;
      if (this.freshConversation && !this.promptsPasted && this.provider.resetCommand && this.promptIds.length) {
        message = firstMessage(this, prompt);
        this.promptsPasted = true;
      }
      this.startPrompt(message, options);
      return this.pendingSubmission.completion;
    };
    const pending = this.pendingSubmission;
    if (pending?.reset) {
      // An idle clear can already be in flight when the next message arrives.
      if (pending.nativeInput?.length !== 0 || !betweenWakes(this, pending) || (!fromUser && this.isUserTyping())) return false;
      pending.nativeInput = null;
      pending.deliver = deliver;
      return true;
    }
    if (requireIdle && !betweenWakes(this)) return false;
    if (fromUser) this.markUserActivity();
    else if (this.isUserTyping() || this.isSubmitting()) return false;
    if (betweenWakes(this) && !this.hasDraft() && autoClearAt(this) <= this.now()) {
      resetBeforeWake(this, deliver);
    } else {
      deliver();
    }
    return true;
  }

  startPrompt(prompt, options) {
    this.endReply('Another request took over this turn.');
    this.baselineCandidate = this.currentCandidate();
    this.currentTask = '';
    this.pendingFinal = false;
    this.pendingFinalText = '';
    this.turnOpen = true;
    this.lastUpdate = '';
    this.submitPrompt(prompt, true, options);
  }

  steerPrompt(text) {
    const prompt = String(text || '').trim();
    if (!prompt || !this.terminal || this.closed || this.isUserTyping() || this.isSubmitting()) return false;
    this.flushScreen();
    if (this.menu.length) return false;
    this.endReply('Another request was steered into this turn. Check the conversation in CliDeck.');
    this.submitPrompt(prompt, false);
    return true;
  }

  submitPrompt(prompt, retryWhenIdle, { origin = 'agent', requestId = randomUUID() } = {}) {
    // Only the enclosing pair may terminate the paste. Clipboard and saved
    // prompt text can both contain literal terminal escape sequences.
    const textToPaste = prompt;
    prompt = normalizePaste(this.stagedPrefix + prompt);
    this.stagedPrefix = '';
    this.rawInputOrigin = '';
    let resolve;
    const completion = new Promise(done => { resolve = done; });
    const echo = { text: prompt, origin, requestId, at: this.now(), submitted: false };
    const pending = { completion, resolve, prompt, echo, submitted: false, newTurn: retryWhenIdle };
    this.pendingSubmission = pending;
    this.userPrompts.push(prompt);
    if (this.provider.userText) {
      this.pendingPromptEchoes.push(echo);
      if (this.pendingPromptEchoes.length > 32) this.pendingPromptEchoes.shift();
    }
    this.emitUserTurn(prompt, echo.at);
    this.paste(textToPaste);
    const delay = this.promptSubmitDelay(prompt.length);
    clearTimeout(this.submitTimer);
    clearTimeout(this.submitRetryTimer);
    this.submitTimer = this.submitRetryTimer = null;
    clearTimeout(this.activityTimer);
    this.submitTimer = setTimeout(() => {
      this.submitTimer = null;
      if (!this.closed && this.pendingSubmission === pending) {
        pending.submitted = true;
        echo.submitted = true;
        if (pending.newTurn) {
          this.freshConversation = false;
          this.completedAt = 0;
          this.saveWakeState();
        }
        if (this.turnOpen) this.updateTask(prompt);
        this.terminal.write('\r');
        pending.resolve({ ok: true });
        if (!this.submitRetryTimer) this.pendingSubmission = null;
      }
    }, delay);
    if (retryWhenIdle) {
      this.submitRetryTimer = setTimeout(() => {
        this.submitRetryTimer = null;
        if (this.pendingSubmission !== pending) return;
        if (!this.closed && this.status === 'idle') this.terminal.write('\r');
        this.pendingSubmission = null;
      }, delay + this.submitRetryMs);
    }
  }

  writeInput(data, { fromUser = false } = {}) {
    if (!this.terminal || this.closed) return;
    this.flushScreen();
    const input = String(data || '');
    if (input && !this.menu.length && !TERMINAL_REPORT.test(input)) {
      if (fromUser && this.pendingSubmission?.nativeInput) {
        if (input === '\x03' || input === '\x1b') this.abortWakeReset('You interrupted the clear. Type your next message in the terminal.');
        else {
          const keys = this.pendingSubmission.nativeInput;
          keys.push(input);
          return keys.length === 1 ? this.pendingSubmission.completion : undefined;
        }
      }
      if (fromUser && betweenWakes(this) && !this.hasDraft() && autoClearAt(this) <= this.now()
          && (/^[^\x00-\x1f\x7f/]/u.test(input) || input.startsWith(BRACKETED_PASTE_START))) {
        return this.resetWithNativeInput([input]).completion;
      }
      if (fromUser) {
        if (this.nativeDraftStarted && this.completedAt && (input === '\r' || input === '\n')) {
          this.completedAt = 0;
          this.saveWakeState();
        }
        this.nativeDraftStarted = !['\r', '\n', '\x03', '\x1b'].includes(input);
      }
      if (fromUser) this.stagedPrefix = '';
      this.rawInputOrigin = fromUser ? 'desktop' : 'agent';
      if (input !== this.provider.interruptInput) this.endReply('Input changed in CliDeck. Check the conversation there.');
    }
    // Codex delays its native clear hook until the next prompt. Invalidate the
    // old reading on submission; only a native hook may bind the new rollout.
    if (this.provider.id === 'codex' && !this.menu.length
      && (input === '\r' || input === '\n')
      && this.provider.screen.submitsCommand(this.screen.lines(), '/clear')) {
      // The raw Enter has not reached the CLI yet. Preserve its recovery handle
      // until the native hook supplies the replacement.
      if (betweenWakes(this)) this.typedClear = this.screen.clearCount;
      this.resetConversation(false);
      this.awaitingClearHook = true;
    }
    if (this.provider.turnFromInput && !this.turnOpen && !this.menu.length
      && (input === '\r' || input === '\n')) {
      this.beginTurn();
      this.setStatus('working');
    }
    // Menu approval continues the current turn, regardless of how it was submitted.
    if (this.menu.length && this.turnOpen && /[\r\n0-9]/.test(input)) {
      this.beginTurn();
      this.setStatus('working');
    }
    // Recorded after the checks above: typing into a session already due still clears it first.
    if (fromUser && this.isUserTyping()) this.userActiveAt = this.now();
    this.terminal.write(input);
    if (this.status === 'working' && input === this.provider.interruptInput) {
      this.cancelTurn();
    }
  }

  resize(cols, rows) {
    if (!this.terminal || this.closed) return;
    this.flushScreen();
    const nextCols = Math.max(20, Number(cols || this.cols));
    const nextRows = Math.max(5, Number(rows || this.rows));
    // Even an unchanged PTY resize can make Codex clear its scrollback.
    if (nextCols === this.cols && nextRows === this.rows) return;
    this.cols = nextCols;
    this.rows = nextRows;
    this.terminal.resize(this.cols, this.rows);
    this.screen.resize(this.cols, this.rows);
  }

  snapshot() {
    return {
      type: 'session.created',
      sessionId: this.id,
      protocol: 1,
      provider: this.provider.id,
      name: this.name,
      pid: this.terminal?.pid,
      cwd: this.cwd,
      cols: this.cols,
      rows: this.rows,
      muted: this.muted,
      readAloud: this.readAloud,
      ...wakeSettings(this),
      modelOverride: this.modelOverride,
      live: true,
      model: this.model,
      bracketedPaste: this.bracketedPasteMode,
      projectId: this.projectId ?? null,
      awaitingFirstReply: this.awaitingFirstReply,
      ...(this.lastAgentAt && { lastAgentAt: this.lastAgentAt }),
      ...(this.lastUserAt && { lastUserAt: this.lastUserAt }),
      ...(this.contextUsage !== undefined && { contextUsage: this.contextUsage }),
      ...(this.commandId && { commandId: this.commandId, label: this.commandLabel }),
    };
  }

  recordResumeMetadata(metadata = {}) {
    const path = String(metadata.transcriptPath || '').trim();
    if (metadata.handle) this.resumeHandle = metadata.handle;
    if (path) {
      this.resumeTranscriptPath = path;
      this.attachContextMonitor(path);
    }
  }

  requestExit() {
    if (!this.terminal) {
      this.handleExit(null, null);
      return;
    }
    try {
      if (!this.provider.closeInput) {
        this.killTerminal();
        return;
      }
      this.terminal.write(this.provider.closeInput);
      clearTimeout(this.closeKillTimer);
      this.closeKillTimer = setTimeout(() => this.killTerminal(), this.closeGraceMs);
      this.closeKillTimer.unref?.();
    } catch {
      this.killTerminal();
    }
  }

  killTerminal() {
    clearTimeout(this.closeKillTimer);
    this.closeKillTimer = null;
    this.stopContextMonitor();
    this.stopContextMonitor = () => {};
    if (!this.terminal) {
      this.handleExit(null, null);
      return;
    }
    try {
      this.terminal.kill();
    } catch {
      this.handleExit(null, null);
    }
  }

  close() {
    if (this.closed || this.closeRequested) return;
    this.closeRequested = true;
    this.pendingSubmission?.resolve({ ok: false, error: 'target_closed' });
    this.pendingSubmission = null;
    clearTimeout(this.submitTimer);
    clearTimeout(this.submitRetryTimer);
    const pendingTranscript = this.provider.requiresResumeTranscript
      && this.userPrompts.length > 0
      && this.resumeTranscriptPath
      && !hasNonemptyFile(this.resumeTranscriptPath);
    if (!pendingTranscript) {
      this.requestExit();
      return;
    }
    waitForNonemptyFile(this.resumeTranscriptPath, this.transcriptWaitMs).then((ready) => {
      if (this.closed) return;
      if (ready) this.requestExit();
      else this.killTerminal();
    });
  }

  stopForRestart() {
    if (this.closed) return this.closedPromise;
    this.restarting = true;
    this.closeRequested = true;
    this.pendingSubmission?.resolve({ ok: false, error: 'target_closed' });
    this.pendingSubmission = null;
    clearTimeout(this.submitTimer);
    clearTimeout(this.submitRetryTimer);
    clearTimeout(this.activityTimer);
    this.killTerminal();
    return this.closedPromise;
  }

  waitForClose() {
    return this.closedPromise;
  }

  handleExit(exitCode, signal) {
    if (this.closed) return;
    this.endReply('The session stopped before its reply was captured.');
    this.flushScreen();
    this.closed = true;
    clearTimeout(this.autoClearTimer);
    this.pendingSubmission?.resolve({ ok: false, error: 'target_closed' });
    this.pendingSubmission = null;
    this.pendingPromptEchoes = [];
    this.recordedPromptIds.clear();
    clearTimeout(this.outputTimer);
    this.outputTimer = null;
    clearTimeout(this.submitTimer);
    clearTimeout(this.submitRetryTimer);
    clearTimeout(this.activityTimer);
    clearTimeout(this.closeKillTimer);
    this.closeKillTimer = null;
    this.stopContextMonitor();
    this.stopContextMonitor = () => {};
    if (!this.restarting) this.finalizeTurn();
    this.launchCleanup();
    this.emitProtocol('session.closed', {
      exitCode,
      signal,
      ...(this.restarting && { restarting: true }),
    });
    this.resolveClosed();
  }
}

module.exports = { AgentSession, sessionEnvironment };
