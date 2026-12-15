const { execFileSync } = require('child_process');
const { randomBytes } = require('crypto');
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } = require('fs');
const { tmpdir } = require('os');
const { basename, delimiter, join } = require('path');
const { pathToFileURL } = require('url');
const { augmentedPath } = require('./custom-command');

// Each launch gets its own copy of the bridge, so upgrading CliDeck while a
// session runs never swaps the plugin under it.
const V1_BRIDGE = join(__dirname, 'opencode-bridge-v1.mjs');
const V2_BRIDGE = join(__dirname, 'opencode-bridge-v2.mjs');
const TASK_PREVIEW = join(__dirname, 'task-preview.js');

// Both bridges import './task-preview.js', so it is copied next to them.
function copyBridge(source, dir, name) {
  const target = join(dir, name);
  copyFileSync(source, target);
  copyFileSync(TASK_PREVIEW, join(dir, 'task-preview.js'));
  return target;
}

// OpenCode 2.x subcommands, from `opencode --help` in 2.4.6. Launching
// one of these is not an interactive session, so CliDeck adds neither a server nor a
// session flag. Re-check this list against `opencode --help` when OpenCode adds commands.
const SUBCOMMANDS = new Set([
  'acp', 'api', 'auth', 'debug', 'machine', 'mcp', 'mini', 'models', 'pair',
  'plugin', 'reload', 'run', 'serve', 'service', 'session', 'stats', 'uninstall',
  'update', 'upgrade',
]);

const SESSION_ID_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
let lastIdTime = 0;
let idCounter = 0;

// Mirrors OpenCode 2.x's own descending session IDs: "ses_" + 12 hex digits of an
// inverted millisecond timestamp and counter + 14 base-62 characters. Matching the
// shape keeps CliDeck-created sessions sorted with native ones.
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

// Returns OpenCode's major version, or null when it cannot be read. Only the
// OpenCode binary itself is asked: a wrapper such as `npx` or `bunx` would
// report its own version, and Node will not run a Windows .cmd shim without a
// shell. Anything else returns null and gets the 2.x launch. The answer is
// cached until the binary changes, so updating OpenCode takes effect.
function isOpenCodeBinary(command) {
  return /^opencode(?:\.exe)?$/i.test(basename(String(command || '')));
}

function binaryIdentity(command, path) {
  const candidates = basename(command) === command
    ? path.split(delimiter).flatMap((dir) => [join(dir, command), join(dir, `${command}.exe`)])
    : [command];
  for (const file of candidates) {
    try {
      const stat = statSync(file);
      if (stat.isFile()) return [file, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
    } catch {}
  }
  return command;
}

function opencodeMajorVersion(command) {
  if (!isOpenCodeBinary(command)) return null;
  const path = augmentedPath(process.env.PATH);
  const identity = binaryIdentity(command, path);
  if (majorVersions.has(identity)) return majorVersions.get(identity);
  let major = null;
  try {
    const output = execFileSync(command, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, PATH: path },
    });
    const match = String(output).match(/(\d+)\.\d+\.\d+/);
    if (match) major = Number(match[1]);
  } catch {}
  // Only cache a real answer, so an install after a failed check is seen.
  if (major !== null) majorVersions.set(identity, major);
  return major;
}

function hasFlag(args, long, short) {
  return args.some((arg) => arg === long || arg === short || arg.startsWith(`${long}=`));
}

// OpenCode flags that take a separate value, so that value is not read as a subcommand.
const VALUE_FLAGS = new Set(['--server', '--session', '-s', '--prompt', '-p', '--log-level']);

function firstPositional(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (VALUE_FLAGS.has(arg)) index += 1;
    else if (!arg.startsWith('-')) return arg;
  }
  return '';
}

// The OpenCode package or program inside a wrapper command: `opencode`,
// `opencode-ai`, `opencode-ai@1.4.2` or a path ending in `/opencode`.
const PACKAGE_RE = /(?:^|[/@])opencode(?:-ai)?(?:@|$)/i;

// The arguments OpenCode itself receives. For a custom command such as
// `npx opencode-ai@2 --auto`, the wrapper's own arguments up to and including the
// OpenCode package are not OpenCode's and must not be read as OpenCode flags.
function openCodeArgs(command, commandArgs, extraArgs) {
  const wrapper = commandArgs.map(String);
  const providerArgs = extraArgs.map(String).slice(wrapper.length);
  if (isOpenCodeBinary(command)) return [...wrapper, ...providerArgs];
  // The last match, so `npx -p opencode-ai opencode run` reads `run`.
  const packageIndex = wrapper.findLastIndex((arg) => PACKAGE_RE.test(arg));
  return [...(packageIndex === -1 ? [] : wrapper.slice(packageIndex + 1)), ...providerArgs];
}

// A wrapper that pins OpenCode's version, such as `npx opencode-ai@1`, states the
// major version itself. Returns null when there is no wrapper or no pin.
function pinnedMajorVersion(command, commandArgs) {
  if (isOpenCodeBinary(command)) return null;
  const token = commandArgs.map(String).find((arg) => PACKAGE_RE.test(arg)) || '';
  const match = token.match(/opencode(?:-ai)?@[~^=v]*(\d+)(?:\.|$)/i);
  return match ? Number(match[1]) : null;
}

function writeLaunchConfig(dir, fields, agentGuide) {
  const configPath = join(dir, 'opencode.json');
  let guidePath = '';
  if (agentGuide) {
    guidePath = join(dir, 'CLIDECK.md');
    writeFileSync(guidePath, agentGuide, { mode: 0o600 });
  }
  writeFileSync(configPath, `${JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    ...fields,
    ...(guidePath && { instructions: [guidePath] }),
  }, null, 2)}\n`, { mode: 0o600 });
  return configPath;
}

// OpenCode 1.x: a single-file plugin under `plugin`, routed through the environment.
function createLegacyLaunch({ command, port, sessionId, resumeHandle, agentGuide }) {
  const dir = mkdtempSync(join(tmpdir(), 'clideck-next-opencode-'));
  const pluginPath = copyBridge(V1_BRIDGE, dir, 'bridge.js');
  const configPath = writeLaunchConfig(dir, { plugin: [pathToFileURL(pluginPath).href] }, agentGuide);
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

// OpenCode 2.x: plugins are folders under `plugins` with a default `{ id, setup }`
// export, and they run inside an OpenCode server rather than the terminal process.
// Routing therefore travels in the plugin options of this launch's config.
function createOpenCodeLaunch({
  command = 'opencode', port, serverUrl, sessionId, resumeHandle, agentGuide, extraArgs = [],
  commandArgs = [], detectMajorVersion = opencodeMajorVersion,
}) {
  const major = pinnedMajorVersion(command, commandArgs) ?? detectMajorVersion(command);
  if (major !== null && major < 2) {
    return createLegacyLaunch({ command, port, sessionId, resumeHandle, agentGuide });
  }

  const userArgs = openCodeArgs(command, commandArgs, extraArgs);
  const subcommand = SUBCOMMANDS.has(firstPositional(userArgs));
  // The user's own arguments win: a chosen server, or a chosen conversation.
  const chosenServer = hasFlag(userArgs, '--server') || userArgs.includes('--standalone');
  const chosenSession = hasFlag(userArgs, '--session', '-s') || hasFlag(userArgs, '--continue', '-c');

  // CliDeck picks the native ID for a new conversation so that the bridge can
  // report it the moment the plugin loads, before the first prompt. Without an
  // ID the bridge adopts the first top-level conversation it sees.
  const nativeSessionId = subcommand || chosenSession ? '' : (resumeHandle || createNativeSessionId());

  const dir = mkdtempSync(join(tmpdir(), 'clideck-next-opencode-'));
  const pluginDir = join(dir, 'bridge');
  mkdirSync(pluginDir, { mode: 0o700 });
  copyBridge(V2_BRIDGE, pluginDir, 'index.js');
  const configPath = writeLaunchConfig(dir, {
    plugins: [{
      package: pluginDir,
      options: { url: serverUrl || `http://127.0.0.1:${port}`, sessionId, nativeSessionId },
    }],
  }, agentGuide);

  // The shared background service reads its configuration per project folder,
  // not from this terminal's OPENCODE_CONFIG, so its plugins would not get this
  // launch's options. A private server per terminal loads this config. With a
  // user-chosen `--server` the bridge does not load, so CliDeck gets no status,
  // final text or resume handle for that session.
  const args = [];
  if (!subcommand && !chosenServer) args.push('--standalone');
  if (nativeSessionId) args.push('--session', nativeSessionId);

  return {
    command,
    args,
    env: { OPENCODE_CONFIG: configPath },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

module.exports = { createOpenCodeLaunch, createNativeSessionId, opencodeMajorVersion };
