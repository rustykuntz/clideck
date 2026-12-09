const { execFileSync } = require('child_process');
const { randomBytes } = require('crypto');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { pathToFileURL } = require('url');
const { augmentedPath } = require('./custom-command');

// OpenCode 1.x: a single-file plugin loaded from the `plugin` config field.
const V1_PLUGIN_SOURCE = `
const env = globalThis.process?.env || {};
const endpoint = (route) => new URL(\`/hooks/\${env.CLIDECK_NEXT_SESSION_ID}/\${route}\`, env.CLIDECK_URL || \`http://127.0.0.1:\${env.CLIDECK_NEXT_PORT}\`).href;
let primarySession = '';
let latestText = '';
let currentModel = null;
let providerClient = null;
let providersPromise = null;

async function post(route, payload = {}) {
  try {
    await fetch(endpoint(route), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {}
}

async function contextWindow() {
  if (!providerClient || !currentModel) return 0;
  if (!providersPromise) providersPromise = providerClient.provider.list().catch(() => null);
  const response = await providersPromise;
  const data = response?.data || response || {};
  const providers = data.all || data.providers || [];
  const provider = providers.find?.((item) => item?.id === currentModel.providerID);
  return Number(provider?.models?.[currentModel.modelID]?.limit?.context || 0);
}

export const CliDeckNextBridge = async ({ client }) => {
  providerClient = client;
  await post('session-start');
  return { event: async ({ event }) => {
    const properties = event?.properties || {};
    const sessionID = properties.sessionID || properties.info?.id || properties.part?.sessionID || '';
    if (!primarySession && sessionID && (
      event?.type === 'session.created'
      || (event?.type === 'message.updated' && properties.info?.role === 'user')
      || (event?.type === 'session.status' && properties.status?.type === 'busy')
    )) {
      primarySession = sessionID;
      await post('session-start', { session_id: sessionID });
      if (event?.type === 'session.created') await post('idle', { session_id: sessionID });
    }
    if (!primarySession || sessionID !== primarySession) return;

    if (event.type === 'message.updated' && properties.info?.role === 'user') latestText = '';
    if (event.type === 'message.updated' && properties.info?.role === 'assistant') {
      currentModel = {
        providerID: properties.info.providerID || '',
        modelID: properties.info.modelID || '',
      };
    }
    if (event.type === 'message.part.updated') {
      const part = properties.part || {};
      if (part.type === 'text' && part.time) latestText = part.text || '';
      if (part.type === 'step-finish') {
        const windowTokens = await contextWindow();
        const tokens = part.tokens || {};
        const usedTokens = Number(tokens.total ?? (
          Number(tokens.input || 0)
          + Number(tokens.output || 0)
          + Number(tokens.reasoning || 0)
          + Number(tokens.cache?.read || 0)
          + Number(tokens.cache?.write || 0)
        ));
        if (usedTokens >= 0 && windowTokens > 0) {
          await post('context', {
            context_usage: { used_tokens: usedTokens, window_tokens: windowTokens },
          });
        }
      }
    }
    if (event.type === 'session.status' && properties.status?.type === 'busy') {
      await post('start', { session_id: primarySession });
    }
    if ((event.type === 'session.status' && properties.status?.type === 'idle')
      || event.type === 'session.idle') {
      await post('stop', {
        session_id: primarySession,
        last_assistant_message: latestText,
      });
    }
  } };
};
`;


// OpenCode 2.x: plugins are directories listed under `plugins`, export a default
// `{ id, setup }` definition and run inside an OpenCode server. That server may be
// shared by every OpenCode client, so routing comes from the plugin options
// written into this launch's config, never from process.env.
const V2_PLUGIN_SOURCE = `
const TERMINAL = new Set([
  'session.execution.succeeded',
  'session.execution.failed',
  'session.execution.interrupted',
]);

export default {
  id: 'clideck.bridge',
  setup(ctx) {
    const options = ctx.options || {};
    const sessionId = String(options.sessionId || '');
    const baseUrl = String(options.url || '');
    if (!sessionId || !baseUrl) return;

    let primarySession = String(options.nativeSessionId || '');
    let latestText = '';
    let currentModel = null;
    const topLevel = new Map();
    const windows = new Map();
    const controller = new AbortController();

    async function post(route, payload = {}) {
      try {
        await fetch(new URL(\`/hooks/\${encodeURIComponent(sessionId)}/\${route}\`, baseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
      } catch {}
    }

    async function isTopLevel(sessionID) {
      if (topLevel.has(sessionID)) return topLevel.get(sessionID);
      let result = false;
      try {
        const session = await ctx.session.get({ sessionID });
        result = Boolean(session) && !session.parentID;
      } catch {}
      topLevel.set(sessionID, result);
      return result;
    }

    async function adopt(sessionID) {
      primarySession = sessionID;
      latestText = '';
      currentModel = null;
      await post('session-start', { session_id: sessionID });
    }

    async function contextWindow() {
      if (!currentModel?.providerID || !currentModel?.id) return 0;
      const key = \`\${currentModel.providerID}/\${currentModel.id}\`;
      if (!windows.has(key)) {
        windows.set(key, ctx.model.list().then((response) => {
          const models = Array.isArray(response) ? response : response?.data || [];
          const model = models.find((item) => item?.providerID === currentModel.providerID
            && (item?.id === currentModel.id || item?.modelID === currentModel.id));
          return Number(model?.limit?.context || 0);
        }).catch(() => 0));
      }
      return windows.get(key);
    }

    async function handle(event) {
      const data = event?.data || {};
      const sessionID = String(data.sessionID || '');
      if (!sessionID) return;

      if (event.type === 'session.created') {
        topLevel.set(sessionID, !data.parentID);
        // A new top-level session in this terminal (for example /new) replaces
        // the conversation CliDeck should resume.
        if (!data.parentID && sessionID !== primarySession) await adopt(sessionID);
        return;
      }
      if (sessionID !== primarySession) {
        // Switching to another existing conversation shows up as its first run.
        if (event.type !== 'session.execution.started' || !(await isTopLevel(sessionID))) return;
        await adopt(sessionID);
      }

      if (event.type === 'session.execution.started') {
        latestText = '';
        await post('start', { session_id: sessionID });
      } else if (event.type === 'session.step.started') {
        currentModel = data.model || currentModel;
      } else if (event.type === 'session.text.ended') {
        if (String(data.text || '').trim()) latestText = data.text;
      } else if (event.type === 'session.step.ended') {
        const tokens = data.tokens || {};
        const usedTokens = Number(tokens.input || 0) + Number(tokens.output || 0)
          + Number(tokens.reasoning || 0) + Number(tokens.cache?.read || 0)
          + Number(tokens.cache?.write || 0);
        const windowTokens = await contextWindow();
        if (windowTokens > 0) {
          await post('context', {
            context_usage: { used_tokens: usedTokens, window_tokens: windowTokens },
          });
        }
      } else if (TERMINAL.has(event.type)) {
        await post('stop', { session_id: sessionID, last_assistant_message: latestText });
      }
    }

    (async () => {
      if (primarySession) await post('session-start', { session_id: primarySession });
      else await post('session-start');
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          try { await handle(event); } catch {}
        }
      } catch {}
    })();

    return () => controller.abort();
  },
};
`;

const SESSION_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastIdTime = 0;
let idCounter = 0;

// Same shape as OpenCode's own session IDs ("ses_" + 12 hex digits of an inverted
// timestamp + 14 random characters), so new sessions sort with native ones.
// `opencode --session <id>` creates the session under this ID when it does not exist.
function createNativeSessionId(now = Date.now()) {
  if (now !== lastIdTime) {
    lastIdTime = now;
    idCounter = 0;
  }
  idCounter += 1;
  const inverted = ~(BigInt(now) * 0x1000n + BigInt(idCounter));
  const time = Array.from({ length: 6 }, (_, index) => Number((inverted >> BigInt(40 - 8 * index)) & 0xffn)
    .toString(16).padStart(2, '0')).join('');
  const random = Array.from(randomBytes(14), (byte) => SESSION_ID_ALPHABET[byte % 62]).join('');
  return `ses_${time}${random}`;
}

const majorVersions = new Map();

function opencodeMajorVersion(command) {
  if (majorVersions.has(command)) return majorVersions.get(command);
  let major = null;
  try {
    const output = execFileSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PATH: augmentedPath(process.env.PATH) },
    });
    const match = String(output).match(/(\d+)\.\d+\.\d+/);
    if (match) major = Number(match[1]);
  } catch {}
  // Only cache a real answer, so an install or upgrade after a failed check is seen.
  if (major !== null) majorVersions.set(command, major);
  return major;
}

function writeGuide(dir, agentGuide) {
  if (!agentGuide) return null;
  const guidePath = join(dir, 'CLIDECK.md');
  writeFileSync(guidePath, agentGuide, { mode: 0o600 });
  return guidePath;
}

function writeConfig(configPath, fields, guidePath) {
  writeFileSync(configPath, `${JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    ...fields,
    ...(guidePath && { instructions: [guidePath] }),
  }, null, 2)}\n`, { mode: 0o600 });
}

function createLegacyLaunch({ command, port, sessionId, resumeHandle, agentGuide }) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-next-opencode-'));
  const pluginPath = join(dir, 'bridge.js');
  const configPath = join(dir, 'opencode.json');
  writeFileSync(pluginPath, V1_PLUGIN_SOURCE, { mode: 0o600 });
  writeConfig(configPath, { plugin: [pathToFileURL(pluginPath).href] }, writeGuide(dir, agentGuide));

  return {
    command,
    args: resumeHandle ? ['--session', resumeHandle] : [],
    env: {
      OPENCODE_CONFIG: configPath,
      CLIDECK_NEXT_PORT: String(port),
      CLIDECK_NEXT_SESSION_ID: sessionId,
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function createOpenCodeLaunch({
  command = 'opencode', port, serverUrl, sessionId, resumeHandle, agentGuide, extraArgs = [],
  detectMajorVersion = opencodeMajorVersion,
}) {
  const major = detectMajorVersion(command);
  if (major !== null && major < 2) {
    return createLegacyLaunch({ command, port, sessionId, resumeHandle, agentGuide });
  }

  const dir = mkdtempSync(join(tmpdir(), 'clideck-next-opencode-'));
  const pluginDir = join(dir, 'bridge');
  const configPath = join(dir, 'opencode.json');
  mkdirSync(pluginDir, { mode: 0o700 });
  writeFileSync(join(pluginDir, 'index.js'), V2_PLUGIN_SOURCE, { mode: 0o600 });

  // CliDeck picks the native ID up front, so the conversation can be resumed
  // even before the bridge has reported anything.
  const nativeSessionId = resumeHandle || createNativeSessionId();
  writeConfig(configPath, {
    plugins: [{
      package: pluginDir,
      options: {
        url: serverUrl || `http://127.0.0.1:${port}`,
        sessionId,
        nativeSessionId,
      },
    }],
  }, writeGuide(dir, agentGuide));

  // The shared background service keys configuration by directory, so two
  // CliDeck sessions in one project would share one config and one bridge.
  // A private server per terminal loads this launch's config. Respect a user
  // who chose a server explicitly through the OpenCode arguments.
  const chosenServer = extraArgs.some((arg) => arg === '--standalone' || arg === '--server'
    || String(arg).startsWith('--server='));
  return {
    command,
    args: [...(chosenServer ? [] : ['--standalone']), '--session', nativeSessionId],
    env: {
      OPENCODE_CONFIG: configPath,
      CLIDECK_NEXT_PORT: String(port),
      CLIDECK_NEXT_SESSION_ID: sessionId,
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

module.exports = { createOpenCodeLaunch, createNativeSessionId, opencodeMajorVersion };
