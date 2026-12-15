const { createReadStream } = require('fs');
const { dirname, join } = require('path');
const { createInterface } = require('readline');
const { requestHook } = require('./hook-url');

async function finalResponse(transcript) {
  const lines = createInterface({ input: createReadStream(transcript, { encoding: 'utf8' }), crlfDelay: Infinity });
  let text = '';
  for await (const line of lines) {
    if (!line.trim()) continue;
    const step = JSON.parse(line);
    if (step.type === 'USER_INPUT') text = '';
    if (step.type === 'PLANNER_RESPONSE') {
      text = step.status === 'DONE' && !step.tool_calls?.length ? step.content || '' : '';
    }
  }
  return text;
}

async function main() {
  const route = process.argv[2];
  const { CLIDECK_PORT: port, CLIDECK_SESSION_ID: id, CLIDECK_HOOK_TOKEN: token } = process.env;
  if (!id || !port || !token) return;
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const data = JSON.parse(input);
  if (route === 'start' && data.invocationNum !== 0) return;
  const payload = route === 'context'
    ? { agent_state: data.agent_state, model: data.model, context_window: data.context_window,
        conversation_id: data.conversation_id, transcript_path: data.transcript_path }
    : { conversationId: data.conversationId, transcriptPath: data.transcriptPath,
        modelName: data.modelName, lastUserInput: data.lastUserInput };
  // Stop ends this conversation's execution even while background tasks are running.
  if (route === 'stop' && data.transcriptPath) {
    try {
      payload.last_assistant_message = await finalResponse(join(dirname(data.transcriptPath), 'transcript_full.jsonl'));
    } catch {
      payload.last_assistant_message = await finalResponse(data.transcriptPath).catch(() => '');
    }
    if (data.error) payload.last_assistant_message = data.error;
  }
  const request = requestHook(`/hooks/${id}/${route}`, Number(port), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Clideck-Launch': token }, timeout: 2000,
  });
  request.on('error', () => {});
  request.end(JSON.stringify(payload));
}

main().catch(() => {}).finally(() => {
  if (process.argv[2] !== 'context') process.stdout.write('{}');
});
