---
name: ai-work-notifier
description: Configure and use iPhone Bark notifications for Codex and Claude Code approval requests, completed turns, explicit task completion, failures, and suspected abnormal stops on Windows and macOS. Use when installing, configuring, testing, or troubleshooting AI coding-agent work reminders.
---

# AI Work Notifier

Use the bundled hooks and scripts to send Codex and Claude Code lifecycle reminders to an iPhone through Bark. Require Node.js 18 or newer. Never put a Bark key in this skill or a repository.

## Install On Windows

Run the bundled installer from this skill directory in PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\install-watchdog.ps1 -BarkUrl "https://api.day.app/<your-key>"
```

The installer merges notifier hooks into `%USERPROFILE%\.codex\hooks.json`, preserves existing hooks, stores the Bark URL with current-user Windows DPAPI, and creates the per-user `AI Work Notifier Watchdog` scheduled task. Omit `-BarkUrl` to keep an existing credential or use `AI_WORK_NOTIFIER_BARK_URL`. Start a new Codex task after hook changes.

For a hooks-only installation, pass `-NoScheduledTask`. Use `-NoStart` to register the watchdog without starting it immediately.

Inspect the Windows service and logs with:

```powershell
Get-ScheduledTask -TaskName "AI Work Notifier Watchdog"
Get-Content "$env:USERPROFILE\.codex\state\ai-work-notifier\watchdog.error.log" -Tail 50
```

## Install On macOS

Store the Bark URL in Keychain, then install the launch agent:

```bash
security add-generic-password -a "$USER" -s ai-work-notifier-bark-url -w 'https://api.day.app/<your-key>' -U
scripts/install-watchdog.sh
```

The notifier also accepts `AI_WORK_NOTIFIER_BARK_URL`, the legacy `CODEX_BARK_URL`, and the legacy `codex-bark-url` Keychain item. Set `AI_WORK_NOTIFIER_DRY_RUN=1` to test without sending a phone notification. Set `AI_WORK_NOTIFIER_STATE_DIR` only when the default state directory is unsuitable.

## Events

- `PermissionRequest` sends an approval alert and never approves or denies the request.
- `watchdog.mjs` tracks unresolved Codex `require_escalated` calls and Browser HTTP(S) navigation by `call_id`, waits 20 seconds, and deduplicates against native hooks.
- `Stop` sends a turn-finished alert with a clipped, redacted final message.
- `SessionEnd` sends a session-ended alert.
- The watchdog reports an active Codex or Claude Code session when its client process disappears after the stale threshold.

## Send Explicit Completion

On Windows, pipe a JSON payload into the notifier:

```powershell
'{"cwd":"C:\\path\\to\\repo","session_id":"manual","turn_id":"manual","summary":"Task completed"}' | node scripts\work-notify.mjs --event done --provider codex
```

Use `--provider claude` for Claude Code. On macOS, use the equivalent shell pipeline or heredoc.

## Validate

Run:

```powershell
node scripts\smoke-test.mjs
```

Verify provider-specific titles and groups, duplicate suppression, secret redaction, and Bark sounds. Approval requests use `healthnotification`; successful completion and other notifications use `multiwayinvitation`.
