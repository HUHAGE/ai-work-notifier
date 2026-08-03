[CmdletBinding()]
param(
    [string]$PluginRoot,
    [string]$NodePath
)

$ErrorActionPreference = "Stop"
if (-not $PluginRoot) {
    $PluginRoot = Split-Path -Parent $PSScriptRoot
}
$nodeExecutable = if ($NodePath) {
    (Resolve-Path -LiteralPath $NodePath -ErrorAction Stop).Path
} else {
    (Get-Command node.exe -ErrorAction Stop).Source
}
$watchdog = Join-Path $PluginRoot "scripts\watchdog.mjs"
$profileDir = [Environment]::GetFolderPath("UserProfile")
$stateDir = if ($env:AI_WORK_NOTIFIER_STATE_DIR) {
    $env:AI_WORK_NOTIFIER_STATE_DIR
} elseif ($env:CODEX_NOTIFIER_STATE_DIR) {
    $env:CODEX_NOTIFIER_STATE_DIR
} else {
    Join-Path $profileDir ".codex\state\ai-work-notifier"
}

New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$standardLog = Join-Path $stateDir "watchdog.log"
$errorLog = Join-Path $stateDir "watchdog.error.log"
& $nodeExecutable $watchdog 1>> $standardLog 2>> $errorLog
exit $LASTEXITCODE
