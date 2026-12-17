const { cwdGroupName, sessionAddress } = require('./project-scope');

// Subscription cache lifetimes are opaque. These are CliDeck's wake policy defaults.
const IDLE_MS = 55 * 60 * 1000;
const IDLE_MIN_TOKENS = 65_000;
const DEFAULT_MIN_TOKENS = 256_000;

function validWakeSettings(value) {
  return (value.autoClear === undefined || typeof value.autoClear === 'boolean')
    && (value.autoClearMinTokens === undefined || (Number.isSafeInteger(value.autoClearMinTokens) && value.autoClearMinTokens > 0))
    && (value.promptIds === undefined || (Array.isArray(value.promptIds)
      && value.promptIds.every(id => typeof id === 'string' && id.trim() && !id.includes('\0'))
      && new Set(value.promptIds).size === value.promptIds.length));
}

function wakeSettings(value) {
  return {
    promptIds: [...(value.promptIds || [])],
    autoClear: value.autoClear === true,
    autoClearMinTokens: value.autoClearMinTokens || DEFAULT_MIN_TOKENS,
  };
}

function betweenWakes(session, reservation = null) {
  return session.status === 'idle' && !session.turnOpen && !session.pendingFinal
    && !session.menu.length && !session.closed && !session.closeRequested && (!session.isSubmitting() || session.pendingSubmission === reservation);
}

function autoClearAt(session) {
  if (!session.autoClear || !session.provider.resetCommand || session.freshConversation || session.awaitingNativeIdle
    || !session.completedAt || session.wakeTokens == null || session.wakeTokens < IDLE_MIN_TOKENS) return Infinity;
  const due = session.wakeTokens >= session.autoClearMinTokens ? session.completedAt : session.completedAt + IDLE_MS;
  // The user may be mid-conversation, so their last key press or message always gets the idle wait.
  return session.userActiveAt ? Math.max(due, session.userActiveAt + IDLE_MS) : due;
}

function firstMessage(session, text) {
  const { projects = [], prompts = [] } = session.wakeConfig();
  const library = new Map(prompts.map(prompt => [prompt.id, prompt.text]));
  const placeholders = {
    project_name: projects.find(project => project.id === session.projectId)?.name || cwdGroupName(session.cwd),
    session_name: sessionAddress(session, projects),
  };
  const prefix = session.promptIds.map(id => library.get(id))
    .filter(prompt => typeof prompt === 'string' && prompt.trim())
    .map(prompt => prompt.replace(/\{\{\s*(session_name|project_name)\s*\}\}/g, (_, key) => placeholders[key]));
  return [...prefix, text].join('\n');
}

module.exports = { validWakeSettings, wakeSettings, betweenWakes, autoClearAt, firstMessage };
