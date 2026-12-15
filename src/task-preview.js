const { stripVTControlCharacters } = require('node:util');

const MAX_TASK_BYTES = 96;

function taskPreview(value) {
  if (typeof value !== 'string') return '';
  const text = stripVTControlCharacters(value)
    .replace(/^\[CliDeck (?:ask|steer) from [^\r\n]+\]\r?\n\r?\n/, '')
    .trimStart().split(/[\r\n\u2028\u2029]/, 1)[0]
    .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, ' ').trim();
  if (Buffer.byteLength(text) <= MAX_TASK_BYTES) return text;
  const bytes = Buffer.from(text.slice(0, MAX_TASK_BYTES));
  let end = MAX_TASK_BYTES - Buffer.byteLength('…');
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end).trimEnd() + '…';
}

module.exports = { taskPreview };
