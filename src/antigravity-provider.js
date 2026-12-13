const { providerInstaller } = require('./provider-installer');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { join } = require('path');
const { AGENT_SESSION_GUIDE } = require('./agent-session-guide');
const { claudeContextUsage } = require('./context-usage');
const { DEFAULT_DATA_DIR } = require('./persistence');
const screen = require('./claude-screen');

const antigravityProvider = {
  id: 'antigravity',
  ...providerInstaller(
    'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    'irm https://antigravity.google/cli/install.ps1 | iex',
  ),
  command: 'agy',
  supportsAsk: true,
  freshHandleHook: 'context',
  resetCommand: '/clear',
  closeInput: '\x04',
  interruptInput: '\x1b',
  screen: {
    ...screen,
    // Claude Code's startup suggestion check is not known to fit Antigravity.
    hasFreshPrompt: undefined,
    hasInputPrompt(lines) {
      const tail = lines.slice(-12);
      return screen.hasInputPrompt(tail) || (tail.some(line => /^\s*>($|\s)/.test(line))
        && tail.some(line => /\? for shortcuts/i.test(line)));
    },
  },
  streamsAgentTextFromScreen: false,
  screenFinalFallback: false,
  finalizeOnStop: true,
  contextUsage: claudeContextUsage,
  model: payload => payload.model?.display_name || payload.modelName,
  userText: payload => payload.lastUserInput?.trim(),
  finalText: payload => payload.last_assistant_message?.trim(),
  acceptsHook(session, route, payload) {
    // Native subagents run the same workspace hooks, with their own conversation IDs.
    // The TUI status line identifies the foreground conversation after /new or /resume.
    const id = payload.conversation_id || payload.conversationId;
    if (route === 'context' || !session.resumeHandle || session.resumeHandle === id) {
      if (id) session.resumeHandle = id;
      return true;
    }
    return false;
  },
  resumeMetadata(payload) {
    const handle = payload.conversationId || payload.conversation_id;
    return handle ? { handle, transcriptPath: payload.transcriptPath || payload.transcript_path || '' } : null;
  },
  createLaunch({ command, resumeHandle, hookToken, agentGuide, dataDir = DEFAULT_DATA_DIR }) {
    // The hooks and guide must survive OS temp cleanup for the lifetime of the TUI.
    const root = join(dataDir, 'launches');
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const directory = mkdtempSync(join(root, 'agy-'));
    const cleanup = () => rmSync(directory, { recursive: true, force: true });
    try {
      const hooks = join(directory, '.agents');
      mkdirSync(hooks);
      writeFileSync(join(directory, 'AGENTS.md'), agentGuide || AGENT_SESSION_GUIDE);
      const script = join(__dirname, 'antigravity-hook.js');
      const handler = route => ({ type: 'command', command: `"${process.execPath}" "${script}" ${route}` });
      writeFileSync(join(hooks, 'hooks.json'), JSON.stringify({ CliDeck: {
        SessionStart: [handler('session-start')], PreInvocation: [handler('start')], Stop: [handler('stop')],
      } }));
      const settings = { statusLine: { ...handler('context'), stack_with_default: true } };
      const args = ['--add-dir', directory, '--settings', JSON.stringify(settings)];
      if (resumeHandle) args.push('--conversation', resumeHandle);
      return { command: command || this.command, args, env: { CLIDECK_HOOK_TOKEN: hookToken }, cleanup };
    } catch (error) {
      cleanup();
      throw error;
    }
  },
};

module.exports = { antigravityProvider };
