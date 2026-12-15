const { providerInstaller } = require('./provider-installer');
const screen = require('./codex-screen');
const { createCodexLaunch } = require('./codex-launch');
const { watchCodexContext } = require('./context-usage');

const codexProvider = {
  id: 'codex',
  ...providerInstaller(
    'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
  ),
  command: 'codex',
  supportsAsk: true,
  resetCommand: '/clear',
  // Codex emits SessionStart(clear) lazily on the following user turn.
  freshScreen: (lines, erased) => erased && screen.hasSettledPrompt(lines) && !screen.hasInputCommand(lines, '/clear'),
  closeInput: '/exit',
  closeSubmit(lines) {
    return screen.hasInputCommand(lines, '/exit') ? '\r' : '';
  },
  finalizeOnStop: true,
  screenFinalFallback: false,
  interruptInput: '\x1b',
  screen,
  streamsAgentTextFromScreen: false,
  requiresSessionStart: false,
  watchContextUsage: watchCodexContext,
  model: (payload) => payload.model,
  finalText(payload) {
    return String(payload.last_assistant_message || '').trim();
  },
  userText(payload) {
    return typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  },
  resumeMetadata(payload) {
    return {
      handle: String(payload.session_id || '').trim(),
      transcriptPath: String(payload.transcript_path || '').trim(),
    };
  },
  createLaunch(options) {
    return createCodexLaunch({ ...options, command: options.command || this.command });
  },
};

module.exports = { codexProvider };
