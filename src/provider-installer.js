const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { npmCli, runNpm } = require('./update-install');

const run = promisify(execFile);

// Only provider definitions supply these commands. The browser requests an install by ID.
function providerInstaller(unix, windows, platform = process.platform) {
  const installCmd = platform === 'win32' ? windows : unix;
  if (platform === 'win32' && installCmd.startsWith('npm ')) {
    const cli = npmCli(process.execPath);
    return { installCmd, install: cli && (() => runNpm(process.execPath, cli, installCmd.split(' ').slice(1), 300_000)) };
  }
  const install = platform === 'win32'
    ? () => run('powershell.exe', ['-NoProfile', '-Command', "$ErrorActionPreference='Stop'; " + installCmd + "; if (!$?) { exit 1 }"], { timeout: 300_000 })
    : () => run('bash', ['-o', 'pipefail', '-c', installCmd], { timeout: 300_000 });
  return { installCmd, install };
}

module.exports = { providerInstaller };
