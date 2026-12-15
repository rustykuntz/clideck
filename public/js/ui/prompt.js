// Image annotation requests follow the selected session.
import { store } from "../store.js";
import { answerPrompt, cancelPrompt } from "../ws.js";
import { toast } from "./toast.js";
import { shortId } from "../util.js";
import { openAnnotate, closeAnnotate, annotateOpenFor } from "./annotate.js";

const ASK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.2 9a2.8 2.8 0 0 1 5.5.8c0 1.9-2.8 2.5-2.8 2.5"/><path d="M12 17h.01"/></svg>';
const pending = new Map();        // sessionId -> ev (the full prompt.show)
const promptSession = new Map();  // promptId  -> sessionId

export function initPrompt() {
  store.on("prompt:show", onShow);
  store.on("prompt:resolved", onResolved);
  store.on("active", renderActive);
  store.on("session:remove", (id) => { const ev = pending.get(id); if (ev) { promptSession.delete(ev.promptId); pending.delete(id); if (id === store.activeId) renderActive(); } });
  store.on("reset", () => { pending.clear(); promptSession.clear(); renderActive(); });
}

function label(sid) { const s = store.sessions.get(sid); return (s && (s.name || shortId(sid))) || shortId(sid) || "a session"; }

function onShow(ev) {
  if (!ev || !ev.promptId) return;
  // Release a question sent by an older engine without showing it.
  if (!ev.annotate) { cancelPrompt(ev.promptId); return; }
  pending.set(ev.sessionId, ev);
  promptSession.set(ev.promptId, ev.sessionId);
  if (ev.sessionId === store.activeId) renderActive();
  else toast.info({
    id: "prompt:" + ev.promptId,
    title: label(ev.sessionId),
    body: "wants you to annotate an image",
    iconHtml: ASK_ICON,
    duration: 0,   // sticky — a blocked agent shouldn't time its ask off the screen
    onClick: () => store.select(ev.sessionId),
  });
}

function onResolved(ev) {
  const sid = ev && ev.promptId != null ? promptSession.get(ev.promptId) : null;
  if (sid == null) { if (ev && annotateOpenFor() === ev.promptId) closeAnnotate(); return; }
  promptSession.delete(ev.promptId);
  if (pending.get(sid)?.promptId === ev.promptId) {
    pending.delete(sid);
    if (sid === store.activeId) renderActive();
  }
  if (annotateOpenFor() === ev.promptId) closeAnnotate();
}

function answer(promptId, value) {
  const sid = promptSession.get(promptId);
  answerPrompt(promptId, value);
  if (sid != null) { promptSession.delete(promptId); if (pending.get(sid)?.promptId === promptId) pending.delete(sid); }   // optimistic dismiss; prompt.resolved re-affirms
  renderActive();
  if (annotateOpenFor() === promptId) closeAnnotate();
}

// Reconcile the surfaces to the ACTIVE session's pending prompt.
function renderActive() {
  const ev = pending.get(store.activeId);
  if (!ev) { if (annotateOpenFor()) closeAnnotate(); return; }
  if (annotateOpenFor() !== ev.promptId) openAnnotate(ev, (value) => answer(ev.promptId, value));
}
