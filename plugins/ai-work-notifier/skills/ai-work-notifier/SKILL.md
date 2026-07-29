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

The script idempotently merges native Codex hooks into `~/.codex/hooks.json`, preserving other hooks, and creates a per-user `launchd` agent. Codex session logs provide completion and failure fallback detection. They also cover Codex Desktop `functions.exec` calls whose nested `exec_command(require_escalated)` or Browser external-origin navigation does not trigger the native hook: the watchdog waits 20 seconds and alerts only while the call still has no matching output. Claude Code uses the plugin hooks and shares the watchdog for abnormal-stop detection. Start a new Codex task after hook changes.

## Events

- `PermissionRequest` sends an approval alert and never approves or denies the request. Codex Browser Use and MCP elicitation requests such as `access_browser_origin` are covered by this native hook.
- `watchdog.mjs` tracks Codex JSONL `require_escalated` calls and literal Browser HTTP(S) navigation origins by `call_id`. A request is reported only after 20 seconds without a matching `custom_tool_call_output` or `function_call_output`; outputs, rejections, aborts, and completed turns clear pending requests before notification. Its alerts use the same request ID as the native hook for deduplication.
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

- approval requests: `healthnotification`
- successful completion and all other notifications: `multiwayinvitation`
