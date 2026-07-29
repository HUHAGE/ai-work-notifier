#!/bin/zsh
set -eu

SCRIPT_DIR="${0:A:h}"
PLUGIN_ROOT="${1:-${SCRIPT_DIR:h}}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
WATCHDOG="$PLUGIN_ROOT/scripts/watchdog.mjs"
LABEL="com.ai.work-notifier.watchdog"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
STATE_DIR="${AI_WORK_NOTIFIER_STATE_DIR:-${CODEX_NOTIFIER_STATE_DIR:-$HOME/.codex/state/ai-work-notifier}}"
LEGACY_LABEL="com.codex.work-notifier.watchdog"
LEGACY_PLIST="$HOME/Library/LaunchAgents/$LEGACY_LABEL.plist"

if [[ ! -x "$NODE_BIN" ]]; then
  print -u2 "Could not find a usable node executable. Set NODE_BIN and retry."
  exit 1
fi

if [[ ! -f "$WATCHDOG" || ! -f "$PLUGIN_ROOT/scripts/work-notify.mjs" || ! -f "$PLUGIN_ROOT/scripts/install-codex-hooks.mjs" ]]; then
  print -u2 "Notifier scripts were not found under $PLUGIN_ROOT."
  exit 1
fi

"$NODE_BIN" "$PLUGIN_ROOT/scripts/install-codex-hooks.mjs"

mkdir -p "$(dirname "$PLIST")" "$STATE_DIR"
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$NODE_BIN</string><string>$WATCHDOG</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>AI_WORK_NOTIFIER_STATE_DIR</key><string>$STATE_DIR</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$STATE_DIR/watchdog.log</string>
  <key>StandardErrorPath</key><string>$STATE_DIR/watchdog.error.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)" "$LEGACY_PLIST" 2>/dev/null || true
if [[ -f "$LEGACY_PLIST" ]]; then
  LEGACY_BACKUP="$LEGACY_PLIST.disabled"
  [[ -e "$LEGACY_BACKUP" ]] && LEGACY_BACKUP="$LEGACY_BACKUP.$EPOCHSECONDS"
  mv "$LEGACY_PLIST" "$LEGACY_BACKUP"
fi
launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl print "gui/$(id -u)/$LABEL" >/dev/null
print "Installed and started $LABEL from $WATCHDOG"
