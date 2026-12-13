#!/usr/bin/env node

const { requestHook } = require('./hook-url');

const port = Number(process.argv[2]);
const sessionId = process.argv[3];
const route = process.argv[4];
const guidePath = process.argv[5];
if (!port || !sessionId || !route) process.exit(0);

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  // Gemini records the final request's actual token total in its native chat.
  // Read it in the hook process so large transcripts never block the engine.
  if (route === 'stop') {
    try {
      const payload = JSON.parse(input);
      const chat = JSON.parse(require('fs').readFileSync(payload.transcript_path, 'utf8'));
      const last = chat.messages.findLast(message => message.type === 'gemini');
      if (Number.isSafeInteger(last?.tokens?.total)) {
        input = JSON.stringify({ ...payload, wakeTokens: last.tokens.total });
      }
    } catch {}
  }
  const request = requestHook(`/hooks/${sessionId}/${route}`, port, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(input),
    },
    timeout: 2000,
  }, process.argv[6] || process.env.CLIDECK_URL);
  request.on('error', () => {});
  request.end(input || '{}');
  let output = {};
  if (route === 'session-start' && guidePath) {
    try {
      const guide = require('fs').readFileSync(guidePath, 'utf8');
      output = {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: guide,
        },
      };
    } catch {}
  }
  process.stdout.write(JSON.stringify(output));
});
process.stdin.resume();
