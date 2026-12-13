const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { join, resolve } = require('path');

function piSessionsDirectory(env, home, cwd, args) {
  const option = name => {
    const index = args.lastIndexOf(name);
    return index < 0 ? undefined : args[index + 1];
  };
  const absolute = path => resolve(cwd, path.replace(/^~(?=$|[\\/])/, () => home));
  const explicit = option('--session-dir') || env.PI_CODING_AGENT_SESSION_DIR;
  if (explicit) return absolute(explicit);
  const agent = absolute(option('--agent-dir') || env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'));
  for (const directory of [join(cwd, '.pi'), agent]) {
    try {
      const { sessionDir } = JSON.parse(readFileSync(join(directory, 'settings.json'), 'utf8'));
      if (typeof sessionDir === 'string' && sessionDir) return absolute(sessionDir);
    } catch { /* Pi falls back when settings are absent or unreadable. */ }
  }
  return join(agent, 'sessions');
}

const EXTENSION_SOURCE = `
const env = globalThis.process?.env || {};
const endpoint = (route) => new URL(\`/hooks/\${env.CLIDECK_NEXT_SESSION_ID}/\${route}\`, env.CLIDECK_URL || \`http://127.0.0.1:\${env.CLIDECK_NEXT_PORT}\`).href;

async function post(route, payload = {}) {
  try {
    await fetch(endpoint(route), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {}
}

function metadata(ctx) {
  return {
    session_id: ctx.sessionManager.getSessionId() || '',
    transcript_path: ctx.sessionManager.getSessionFile() || '',
  };
}

function contextUsage(ctx) {
  const usage = ctx.getContextUsage?.();
  if (!usage || usage.tokens == null || !usage.contextWindow) return null;
  return {
    used_tokens: usage.tokens,
    window_tokens: usage.contextWindow,
    percent: usage.percent,
    estimated: true,
  };
}

function messageText(message) {
  if (typeof message?.content === 'string') return message.content.trim();
  return (message?.content || [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text || '')
    .join('\\n')
    .trim();
}

export default function (pi) {
  pi.on('session_start', async (_event, ctx) => {
    await post('session-start', metadata(ctx));
    const usage = contextUsage(ctx);
    if (usage) await post('context', { context_usage: usage });
    await post('idle', metadata(ctx));
  });
  pi.on('agent_start', async (_event, ctx) => {
    await post('start', metadata(ctx));
  });
  pi.on('message_end', async ({ message }, ctx) => {
    if (message.role === 'user') {
      const text = messageText(message);
      if (text) await post('user', { ...metadata(ctx), text });
    }
    const usage = contextUsage(ctx);
    if (usage) await post('context', { context_usage: usage });
  });
  pi.on('agent_end', async (event, ctx) => {
    const usage = contextUsage(ctx);
    if (usage) await post('context', { context_usage: usage });
    const assistant = [...event.messages].reverse().find(message => message?.role === 'assistant');
    await post('stop', { ...metadata(ctx), last_assistant_message: messageText(assistant) });
  });
  pi.on('session_shutdown', async (_event, ctx) => {
    await post('session-end', metadata(ctx));
  });
}
`;

function createPiLaunch({
  command = 'pi', port, sessionId, resumeHandle, providerName, model, agentGuide,
}) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-next-pi-'));
  const extensionPath = join(dir, 'bridge.ts');
  writeFileSync(extensionPath, EXTENSION_SOURCE, { mode: 0o600 });
  const args = [];
  if (providerName) args.push('--provider', providerName);
  if (model) args.push('--model', model);
  if (agentGuide) args.push('--append-system-prompt', agentGuide);
  args.push('--extension', extensionPath);
  if (resumeHandle) args.push('--session', resumeHandle);
  return {
    command,
    args,
    env: {
      CLIDECK_NEXT_PORT: String(port),
      CLIDECK_NEXT_SESSION_ID: sessionId,
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

module.exports = { createPiLaunch, piSessionsDirectory };
