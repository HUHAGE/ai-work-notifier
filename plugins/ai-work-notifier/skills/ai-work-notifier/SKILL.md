---
name: ai-work-notifier
description: Configure and use iPhone Bark notifications for Codex and Claude Code approval requests, completed turns, explicit task completion, failures, and suspected abnormal stops. Use when setting up, testing, or troubleshooting AI coding-agent work reminders.
---

# AI Work Notifier

Use the bundled hooks and scripts to send Codex and Claude Code lifecycle reminders to an iPhone through Bark.

## Configuration

Set `AI_WORK_NOTIFIER_BARK_URL` to the Bark POST endpoint, for example `https://api.day.app/<your-key>`.
For a persistent macOS setup, store it in Keychain:

```bash
security add-generic-password -a "$USER" -s ai-work-notifier-bark-url -w 'https://api.day.app/<your-key>' -U
```

The notifier falls back to the legacy `CODEX_BARK_URL` environment variable and `codex-bark-url` Keychain item. Never put the key in this skill or a repository.

Set `AI_WORK_NOTIFIER_DRY_RUN=1` to test without sending a phone notification.
Set `AI_WORK_NOTIFIER_STATE_DIR` only when the default state directory is unsuitable.

Install the abnormal-stop watchdog with:

```bash
scripts/install-watchdog.sh
```

The script creates a per-user `launchd` agent. Codex session logs provide fallback event detection; Claude Code uses its native hooks and shares the watchdog for abnormal-stop detection.

## Events

- `PermissionRequest` sends an approval alert and never approves or denies the request.
- `Stop` sends a turn-finished alert with a clipped, redacted final message.
- `SessionEnd` sends a session-ended alert.
- `watchdog.mjs` reports an active Codex or Claude Code session when its client process disappears after the stale threshold.

For semantic completion, run:

```bash
node scripts/work-notify.mjs --event done --provider codex <<'JSON'
{"cwd":"/path/to/repo","session_id":"manual","turn_id":"manual","summary":"Task completed"}
JSON
```

Use `--provider claude` when the completion belongs to Claude Code.

## Validation

Run the notifier in dry-run mode with representative Codex and Claude Code JSON fixtures. Verify provider-specific titles and groups, duplicate suppression, secret redaction, and these Bark sounds:

- approval requests: `calypso`
- successful completion and all other notifications: `healthnotification`
