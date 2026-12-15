# Backup and restore

Open **Settings → General → Backup & restore**. **Backup** downloads one dated ZIP
file with your settings, projects and session definitions, including stopped sessions.
It also includes this browser's appearance preferences, Ctrl+V paste setting and
recent picker choices. The Ctrl+V setting is restored with **Behavior**.

Choose **Restore**, open the file, and tick what you want to bring back. Everything
starts selected. You can restore all settings, individual settings sections, whole
projects, or individual sessions. A session brings its project and any required
custom command or terminal theme with it.

Existing projects and sessions are kept when their IDs match. Missing sessions are
added stopped, ready to resume when you choose. Selected settings are applied;
saved prompts, custom commands and custom themes are merged by ID, keeping unrelated
entries. Older session-only CliDeck backups can also be restored here.

Install this version on both computers and make a fresh ZIP on the source machine.
Each selected session carries its saved CliDeck messages. For Claude Code and
Codex, CliDeck also retains the provider conversation while it is available and
includes it in the ZIP. Retention begins with existing sessions when the upgraded
engine starts and follows new sessions. Deleting the CliDeck session removes its
retained copy.

If a Claude transcript had already disappeared before the upgrade, restore can
rebuild a resumable text conversation from the recorded user and assistant
messages. Restore identifies these sessions. Tool calls, attachments and any
unrecorded exchanges require an original transcript. If neither source exists,
restore identifies the missing conversation. Select previously imported sessions
again to fill missing files. Existing local conversations take priority.

Project files, terminal scrollback and viewer files require a separate transfer.
Working directories stay as saved. Other providers still need their own native
history to resume. Older JSON backups remain readable and carry session
references only. Plugins must
already be installed. Plugin secrets and provider login files are not included;
custom commands and their environment values are, so keep the backup private.
Browser notification and microphone permissions remain under the browser's control.

Optional [session archives](SESSION-ARCHIVE.md) separately record new conversation
events, available native tool/reasoning records and attachments as JSONL. Their
files and machine-local enablement/folder setting are not included in this backup.

## Automatic recovery

CliDeck writes `sessions.json` atomically and keeps its previous valid snapshot as
`sessions.backup.json` in its data directory (normally `~/.clideck-next`). The first
save seeds both copies. If the registry is missing or invalid, startup uses a valid
recovery copy and retains the invalid file as `sessions.json.corrupt-<timestamp>`.

If neither copy is usable, startup stops with a recovery message. It does not start
with an empty registry and overwrite the saved state. Startup also preserves
unrecognized transcript and viewer-payload files, since they may be newer than the
recovered registry. Explicit session/content deletion still removes its own data.

Avoid editing the registry while CliDeck is running: the engine owns it and saves
over external edits. Use Restore for downloaded backups.
