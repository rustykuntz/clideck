// CliDeck bridge for OpenCode 2.x. CliDeck copies this file to <launch dir>/bridge/index.js,
// next to task-preview.js, and lists that folder under `plugins` with { url, sessionId,
// nativeSessionId } as options. It reports the native session ID, the prompt, turn start/stop,
// the final text and context usage to CliDeck's /hooks/<session>/<route> endpoint.

import { taskPreview } from './task-preview.js';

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
    const pendingTasks = new Map();
    const controller = new AbortController();

    // Hooks go out in order, but the event loop never waits for CliDeck.
    let queue = Promise.resolve();
    function post(route, payload = {}) {
      queue = queue.then(() => fetch(new URL(`/hooks/${encodeURIComponent(sessionId)}/${route}`, baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      })).catch(() => {});
    }

    async function isTopLevel(sessionID) {
      if (topLevel.has(sessionID)) return topLevel.get(sessionID);
      try {
        const response = await ctx.session.get({ sessionID });
        const session = response?.data ?? response;
        // Remember only real answers, so a failed lookup is tried again next run.
        if (!session?.id) return false;
        topLevel.set(sessionID, !session.parentID);
        return !session.parentID;
      } catch {
        return false;
      }
    }

    function adopt(sessionID) {
      primarySession = sessionID;
      latestText = '';
      currentModel = null;
      post('session-start', { session_id: sessionID });
    }

    async function contextWindow(model) {
      const providerID = model?.providerID;
      const modelID = model?.id;
      if (!providerID || !modelID) return 0;
      const key = `${providerID}/${modelID}`;
      if (windows.has(key)) return windows.get(key);
      try {
        const response = await ctx.model.list();
        const models = Array.isArray(response) ? response : response?.data || [];
        const match = models.find((item) => item?.providerID === providerID
          && (item?.id === modelID || item?.modelID === modelID));
        const size = Number(match?.limit?.context || 0);
        // Remember only real answers, so a failed lookup is tried again next step.
        if (size > 0) windows.set(key, size);
        return size;
      } catch {
        return 0;
      }
    }

    async function handle(event) {
      const data = event?.data || {};
      const sessionID = String(data.sessionID || '');
      if (!sessionID) return;

      if (event.type === 'session.created') {
        topLevel.set(sessionID, !data.parentID);
        // A new top-level conversation in this terminal (for example after /new)
        // becomes the one CliDeck resumes. Sub-agent sessions have a parentID.
        if (!data.parentID && sessionID !== primarySession) adopt(sessionID);
        return;
      }
      // A prompt is queued just before the run it starts, and before a switched-to
      // conversation is adopted. One delivered into a run already under way starts nothing.
      if (event.type === 'session.inbox.enqueued') {
        if (data.item?.type === 'user') {
          pendingTasks.set(sessionID, { id: data.inboxID, prompt: taskPreview(data.item.payload?.text) });
        }
        return;
      }
      if (event.type === 'session.inbox.delivered' || event.type === 'session.inbox.cancelled') {
        if (pendingTasks.get(sessionID)?.id === data.inboxID) pendingTasks.delete(sessionID);
        return;
      }
      if (sessionID !== primarySession) {
        // Switching to another existing conversation shows up as its first run.
        if (event.type !== 'session.execution.started' || !(await isTopLevel(sessionID))) return;
        adopt(sessionID);
      }

      if (event.type === 'session.execution.started') {
        latestText = '';
        const prompt = pendingTasks.get(sessionID)?.prompt || '';
        pendingTasks.delete(sessionID);
        post('start', { session_id: sessionID, prompt });
      } else if (event.type === 'session.step.started') {
        currentModel = data.model || currentModel;
      } else if (event.type === 'session.text.ended') {
        if (String(data.text || '').trim()) latestText = data.text;
      } else if (event.type === 'session.step.ended') {
        // OpenCode 2.x token usage has no total; OpenCode itself sums these five.
        const tokens = data.tokens || {};
        const usedTokens = Number(tokens.input || 0) + Number(tokens.output || 0)
          + Number(tokens.reasoning || 0) + Number(tokens.cache?.read || 0)
          + Number(tokens.cache?.write || 0);
        const windowTokens = await contextWindow(currentModel);
        if (windowTokens > 0) {
          post('context', { context_usage: { used_tokens: usedTokens, window_tokens: windowTokens } });
        }
      } else if (TERMINAL.has(event.type)) {
        post('stop', { session_id: sessionID, last_assistant_message: latestText });
      }
    }

    // Report the ID CliDeck chose as soon as the plugin loads, so the conversation can be
    // resumed even if the terminal closes before the first prompt.
    post('session-start', primarySession ? { session_id: primarySession } : {});
    (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          try { await handle(event); } catch {}
        }
      } catch {}
    })();

    return () => controller.abort();
  },
};
