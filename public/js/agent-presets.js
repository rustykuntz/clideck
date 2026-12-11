// Client display names and minimum supported versions for the built-in commands.
export const AGENT_PRESETS = {
  "claude-code": { command: "claude",   minVersion: "2.1.90" },
  "antigravity": { command: "agy",      minVersion: "" },
  "codex":       { command: "codex",    minVersion: "0.118.0" },
  "opencode":    { command: "opencode", minVersion: "1.2.26" },
  "pi":          { command: "pi",       minVersion: "0.79.3" },
  "shell":       { command: "",         minVersion: "" },
};

function verParts(s) { const m = String(s == null ? "" : s).match(/(\d+)\.(\d+)\.(\d+)/); return m ? [+m[1], +m[2], +m[3]] : null; }
function cmp(a, b) { for (let i = 0; i < 3; i++) { const d = (a[i] || 0) - (b[i] || 0); if (d) return d; } return 0; }

// Health of a built-in provider given its availability entry {available,version,error}:
//   'ok'       — installed (and, if we know a minVersion, current enough)
//   'missing'  — not installed → offer the install command
//   'outdated' — installed but below minVersion → offer the update command
//   'unknown'  — no availability data yet (check hasn't replied)
export function providerHealth(id, entry) {
  const preset = AGENT_PRESETS[id] || {};
  if (id === "shell") return { state: "ok", version: (entry && entry.version) || "" };
  if (!entry) return { state: "unknown" };
  const install = { installCmd: entry.installCmd, installShell: entry.installShell, canInstall: entry.canInstall === true };
  if (entry.available === false) return { state: "missing", ...install };
  const cur = verParts(entry.version), min = preset.minVersion ? verParts(preset.minVersion) : null;
  if (cur && min && cmp(cur, min) < 0) return { state: "outdated", version: entry.version, minVersion: preset.minVersion, ...install };
  return { state: "ok", version: entry.version || "" };
}
