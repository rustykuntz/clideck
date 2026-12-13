const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join } = require('node:path');
const { promisify, stripVTControlCharacters } = require('node:util');
const { augmentedPath } = require('./custom-command');

const run = promisify(execFile);

function validModel(value) {
  return typeof value === 'string' && value.length <= 256 && !/^[-]|[\x00-\x1f\x7f]/.test(value);
}

// A session choice replaces the CLI Agents default without changing other launch flags.
function withModel(options, provider, model) {
  if (!model) return options;
  const flags = ['--model', '-m'];
  if (provider === 'pi' && model.includes('/')) {
    flags.push('--provider');
    delete options.providerName;
  }
  const args = options.extraArgs || [];
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i])) i++;
    else if (!flags.some(flag => args[i].startsWith(flag + '='))) rest.push(args[i]);
  }
  options.extraArgs = ['--model', model, ...rest];
  delete options.model; // Pi can also receive its default directly.
  return options;
}

function cliModels(provider, output) {
  const models = new Map();
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    let id, label;
    if (provider === 'antigravity') [id, label] = line.trim().split('\t');
    if (provider === 'opencode' && /^\S+\/\S+$/.test(line.trim())) id = label = line.trim();
    if (provider === 'pi') {
      const [source, name, context] = line.trim().split(/\s+/);
      if (context && source !== 'provider' && /^\d/.test(context)) id = label = source + '/' + name;
    }
    if (id && label && validModel(id)) models.set(id, label);
  }
  return [...models].map(([id, label]) => ({ id, label }));
}

async function providerModels(provider, command, options = {}) {
  if (provider === 'claude-code') return ['fable', 'opus', 'sonnet', 'haiku'].map(id => ({ id, label: id[0].toUpperCase() + id.slice(1) }));
  if (provider === 'gemini') return ['auto', 'pro', 'flash', 'flash-lite'].map(id => ({ id, label: id }));
  if (provider === 'codex') {
    const home = options.codexHome || process.env.CODEX_HOME || join(homedir(), '.codex');
    const { models } = JSON.parse(await readFile(join(home, 'models_cache.json'), 'utf8'));
    return models.filter(m => m.visibility === 'list' && m.slug && validModel(m.slug))
      .map(m => ({ id: m.slug, label: m.display_name || m.slug }));
  }
  if (!['opencode', 'pi', 'antigravity'].includes(provider)) return [];
  const { stdout } = await run(command, [provider === 'pi' ? '--list-models' : 'models'], {
    env: { ...process.env, PATH: augmentedPath(), NO_COLOR: '1' }, timeout: 10000, windowsHide: true,
  });
  return cliModels(provider, stdout);
}

module.exports = { validModel, withModel, providerModels, cliModels };
