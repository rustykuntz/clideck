const { betweenWakes } = require('./session-wake');

// Keep one submission receipt while the native command and the wake message
// share the terminal. Only the native clear hook (or the provider's fresh
// conversation screen for CLIs that defer hooks) releases the message.
function resetBeforeWake(session, deliver, nativeInput) {
  const command = session.provider.resetCommand;
  const oldHandle = session.resumeHandle;
  let clearsAtSubmit = null;
  let resolve;
  const completion = new Promise(done => { resolve = done; });
  const pending = {
    completion,
    nativeInput,
    deliver,
    resolve(result) {
      clearTimeout(timer);
      resolve(result);
    },
    reset: true,
    observeScreen(screen) {
      if (session.pendingSubmission !== pending) return;
      if (!betweenWakes(session, pending)) {
        session.abortWakeReset('The session became busy. The wake message was held.');
        return;
      }
      if (clearsAtSubmit === null) {
        // Match the editable line. Completion descriptions contain more text.
        if (screen.cursorLine().trim().replace(/^[│┃❯›>\s]+|[│┃\s]+$/gu, '') !== command) return;
        clearsAtSubmit = screen.clearCount;
        session.terminal.write('\r');
      } else if (session.provider.freshScreen?.(screen.lines().slice(-screen.rows), screen.clearCount > clearsAtSubmit)) {
        finish();
      }
    },
    observeHook(route, payload) {
      if (clearsAtSubmit === null) return;
      const handle = session.provider.resumeMetadata?.(payload)?.handle;
      if ((route === 'session-start' && payload.source === 'clear')
        || (oldHandle && handle && handle !== oldHandle && route === session.provider.freshHandleHook)) finish();
    },
  };
  function finish() {
    if (session.pendingSubmission !== pending) return;
    if (!betweenWakes(session, pending)) {
      session.abortWakeReset('The session became busy. The wake message was held.');
      return;
    }
    clearTimeout(timer);
    session.pendingSubmission = null;
    if (session.provider.id === 'codex') session.awaitingClearHook = true;
    session.resetConversation();
    session.clearedHandle = oldHandle;
    resolve(pending.deliver() ?? { ok: true });
  }
  const timer = setTimeout(() => {
    if (session.pendingSubmission !== pending) return;
    session.pendingSubmission = null;
    pending.resolve({ ok: false, error: 'clear_unconfirmed',
      message: 'The CLI did not confirm a fresh conversation. The wake message was held. Check the terminal before retrying.' });
  }, 10_000);
  session.pendingSubmission = pending;
  session.terminal.write(command);
  return pending;
}

module.exports = { resetBeforeWake };
