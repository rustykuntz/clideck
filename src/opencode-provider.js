const { providerInstaller } = require('./provider-installer');
const screen = require('./opencode-screen');
const { createOpenCodeLaunch } = require('./opencode-launch');
const { structuredContextUsage } = require('./context-usage');

const opencodeProvider = {
  id: 'opencode',
  ...providerInstaller(
    'curl -fsSL https://opencode.ai/install | bash',
    'npm install -g opencode-ai',
  ),
  command: 'opencode',
  supportsAsk: true,
  resetCommand: '/new',
  freshScreen: lines => lines.some(line => /Ask anything(?:…|\.\.\.)/i.test(line))
    && lines.some(line => /tab agents\s+ctrl\+p commands/i.test(line)),
  screen,
  streamsAgentTextFromScreen: false,
  finalizeOnStop: true,
  requiresSessionStart: true,
  contextUsage(payload) {
    return structuredContextUsage(payload);
  },
  finalText(payload) {
    return String(payload.last_assistant_message || '').trim();
  },
  resumeMetadata(payload) {
    return { handle: String(payload.session_id || '').trim() };
  },
  createLaunch(options) {
    return createOpenCodeLaunch({ ...options, command: options.command || this.command });
  },
};

module.exports = { opencodeProvider };
