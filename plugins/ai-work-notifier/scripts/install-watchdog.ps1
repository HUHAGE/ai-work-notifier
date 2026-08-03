[CmdletBinding()]
param(
    [string]$BarkUrl,
    [string]$PluginRoot,
    [string]$TaskName = "AI Work Notifier Watchdog",
    [switch]$NoScheduledTask,
    [switch]$NoStart
)

$ErrorActionPreference = "Stop"

if (-not $PluginRoot) {
    $PluginRoot = Split-Path -Parent $PSScriptRoot
}

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    throw "Could not find node.exe. Install Node.js 18 or newer and retry."
}

$resolvedRoot = (Resolve-Path -LiteralPath $PluginRoot).Path
$watchdog = Join-Path $resolvedRoot "scripts\watchdog.mjs"
$notifier = Join-Path $resolvedRoot "scripts\work-notify.mjs"
$hookInstaller = Join-Path $resolvedRoot "scripts\install-codex-hooks.mjs"
$watchdogRunner = Join-Path $resolvedRoot "scripts\run-watchdog.ps1"
foreach ($requiredFile in @($watchdog, $notifier, $hookInstaller, $watchdogRunner)) {
    if (-not (Test-Path -LiteralPath $requiredFile -PathType Leaf)) {
        throw "Required notifier script was not found: $requiredFile"
    }
}

& $nodeCommand.Source $hookInstaller
if ($LASTEXITCODE -ne 0) {
    throw "Codex hook installation failed with exit code $LASTEXITCODE."
}

$profileDir = [Environment]::GetFolderPath("UserProfile")
$stateDir = if ($env:AI_WORK_NOTIFIER_STATE_DIR) {
    $env:AI_WORK_NOTIFIER_STATE_DIR
} elseif ($env:CODEX_NOTIFIER_STATE_DIR) {
    $env:CODEX_NOTIFIER_STATE_DIR
} else {
    Join-Path $profileDir ".codex\state\ai-work-notifier"
}
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

if ($BarkUrl) {
    $parsedUrl = $null
    if (-not [Uri]::TryCreate($BarkUrl, [UriKind]::Absolute, [ref]$parsedUrl) -or
        $parsedUrl.Scheme -notin @("http", "https")) {
        throw "BarkUrl must be an absolute HTTP(S) URL."
    }
    $secureUrl = ConvertTo-SecureString -String $BarkUrl -AsPlainText -Force
    $encryptedUrl = ConvertFrom-SecureString -SecureString $secureUrl
    $credentialFile = Join-Path $stateDir "bark-url.dpapi"
    [IO.File]::WriteAllText($credentialFile, $encryptedUrl, [Text.UTF8Encoding]::new($false))
    Write-Output "Stored the Bark URL with Windows DPAPI in $credentialFile"
}

if ($NoScheduledTask) {
    Write-Output "Installed Codex hooks; skipped scheduled task registration."
    return
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$powerShell = (Get-Command powershell.exe -ErrorAction Stop).Source
$actionArguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -NodePath "{1}"' -f $watchdogRunner, $nodeCommand.Source
$action = New-ScheduledTaskAction -Execute $powerShell -Argument $actionArguments
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -MultipleInstances IgnoreNew `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited

Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Description "Monitor Codex sessions and send Bark notifications for approvals, completion, and abnormal stops." `
    -Force | Out-Null

if (-not $NoStart) {
    Start-ScheduledTask -TaskName $TaskName
}

Write-Output "Installed Windows scheduled task '$TaskName' for $watchdog"
