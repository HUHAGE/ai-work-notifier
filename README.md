# AI Work Notifier

AI Work Notifier 把 Codex 和 Claude Code 的关键状态通过 [Bark](https://github.com/Finb/Bark) 推送到 iPhone。离开电脑后，你仍能及时知道 AI 编程任务何时需要授权、何时完成，以及是否疑似异常退出。

## 功能

- 同时支持 Codex 和 Claude Code。
- 请求授权时发送提醒，但不会自动批准或拒绝操作。
- 回合完成、会话结束、任务失败时发送结果提醒。
- Windows 和 macOS watchdog 可检测 Codex/Claude Code 进程异常消失。
- 自动去重，避免同一事件重复推送。
- 推送前裁剪长文本，并遮盖常见 token、key、secret 和 Bearer 凭据。
- Bark 地址可存入 Windows DPAPI 或 macOS Keychain，无需写入代码或配置仓库。

## 提醒事件和铃声

| 场景 | 来源 | Bark 铃声 |
| --- | --- | --- |
| 请求授权 | Claude Code / Codex `PermissionRequest`；Codex JSONL 延迟兜底 | `healthnotification` |
| 回合或任务完成 | Claude Code `Stop` / Codex `Stop` 或 `task_complete` | `multiwayinvitation` |
| 会话结束 | Claude Code / Codex `SessionEnd` | `multiwayinvitation` |
| 失败或疑似异常退出 | watchdog | `multiwayinvitation` |

Codex 和 Claude Code 都保留原生 hooks。Codex 的 `PermissionRequest` hook 可覆盖 Browser Use/MCP elicitation 类授权，例如 `access_browser_origin`。对于 Codex Desktop 未触发该 hook 的 `functions.exec` 内嵌 `exec_command(require_escalated)`，以及 Browser 外部网址导航授权，watchdog 会从 Codex JSONL 会话日志记录请求并提取 Browser origin；仅当同一 `call_id` 持续 20 秒仍没有对应的 `custom_tool_call_output` 或 `function_call_output` 时才推送。自动批准、快速完成、拒绝、中止和已完成回合会在推送前清除 pending 状态。原生 hook 与 watchdog 共用 `call_id` 去重，同一请求只推送一次。

## 环境要求

- Windows 10/11（watchdog 使用任务计划程序，密钥安全存储使用当前用户 DPAPI）或 macOS（watchdog 使用 `launchd`，密钥安全存储使用 Keychain）
- Node.js 18 或更高版本
- 已安装 Codex CLI 或 Claude Code
- iPhone 已安装 Bark，并取得个人推送地址，例如 `https://api.day.app/<your-key>`

## 安装

先克隆仓库：

```bash
git clone https://github.com/HUHAGE/ai-work-notifier.git
cd ai-work-notifier
```

### Claude Code

把仓库添加为 marketplace，再安装插件：

```bash
claude plugin marketplace add "$PWD"
claude plugin install ai-work-notifier@ai-work-notifier --scope user
```

重启 Claude Code，使 hooks 生效。

### Codex

把同一仓库添加为 marketplace，再安装插件：

```bash
codex plugin marketplace add "$PWD"
codex plugin add ai-work-notifier@ai-work-notifier
```

安装下面的 watchdog 后，重新打开一个 Codex 任务，使新 hooks 生效。

### 安装异常退出监控

Windows PowerShell：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\plugins\ai-work-notifier\scripts\install-watchdog.ps1 -BarkUrl "https://api.day.app/<your-key>"
```

脚本会幂等合并 notifier hooks、用当前用户 DPAPI 加密保存 Bark 地址，并创建和启动用户级计划任务 `AI Work Notifier Watchdog`。传入 `-NoScheduledTask` 可只安装 hooks，传入 `-NoStart` 可注册任务但不立即启动。

macOS：

```bash
./plugins/ai-work-notifier/scripts/install-watchdog.sh
```

两个安装脚本都会保留其他 hooks，并在配置变更前创建带时间戳的备份。macOS 脚本会创建用户级 `launchd` 服务 `com.ai.work-notifier.watchdog`。状态和日志默认写到 `~/.codex/state/ai-work-notifier/`；watchdog 默认每 10 秒轮询一次，审批兜底门槛为 20 秒，测试时可用 `CODEX_WATCHDOG_APPROVAL_DELAY_MS` 覆盖门槛。

## 配置 Bark

Windows 推荐在安装 watchdog 时通过 `-BarkUrl` 传入地址。安装器使用当前用户 DPAPI 加密，密文保存到 `%USERPROFILE%\.codex\state\ai-work-notifier\bark-url.dpapi`。

macOS 推荐把 Bark 地址写入 Keychain：

```bash
security add-generic-password \
  -a "$USER" \
  -s ai-work-notifier-bark-url \
  -w 'https://api.day.app/<your-key>' \
  -U
```

也可以在启动 Codex 或 Claude Code 前设置环境变量：

```bash
export AI_WORK_NOTIFIER_BARK_URL='https://api.day.app/<your-key>'
```

DPAPI/Keychain 和新环境变量都不存在时，插件会兼容读取旧配置 `CODEX_BARK_URL`；macOS 还会读取旧 Keychain 项 `codex-bark-url`。不要把真实 Bark 地址提交到仓库。

## 验证

运行内置测试，检查双端事件、去重、脱敏和铃声映射：

```bash
node plugins/ai-work-notifier/scripts/smoke-test.mjs
```

也可以执行一次不会发送到手机的 dry run：

```bash
AI_WORK_NOTIFIER_DRY_RUN=1 \
node plugins/ai-work-notifier/scripts/work-notify.mjs \
  --event permission-request \
  --provider claude <<'JSON'
{"cwd":"/tmp/demo","session_id":"test","tool_name":"Bash","tool_input":{"command":"echo hello"}}
JSON
```

通知 JSON 会输出到标准错误，其中授权提醒的 `sound` 应为 `healthnotification`。

Windows PowerShell 的等效 dry run：

```powershell
$env:AI_WORK_NOTIFIER_DRY_RUN = "1"
'{"cwd":"C:\\demo","session_id":"test","tool_name":"shell","tool_input":{"command":"echo hello"}}' |
  node .\plugins\ai-work-notifier\scripts\work-notify.mjs --event permission-request --provider codex
```

## 手动发送完成提醒

```bash
node plugins/ai-work-notifier/scripts/work-notify.mjs \
  --event done \
  --provider codex <<'JSON'
{"cwd":"/path/to/repo","session_id":"manual","turn_id":"manual","summary":"Task completed"}
JSON
```

Claude Code 任务请把 `--provider codex` 改为 `--provider claude`。

## 更新

```bash
git pull
claude plugin marketplace update ai-work-notifier
claude plugin update ai-work-notifier@ai-work-notifier
codex plugin add ai-work-notifier@ai-work-notifier
```

更新后再次运行当前平台的 `install-watchdog.ps1` 或 `install-watchdog.sh`，确保后台服务指向当前脚本和 Node.js 路径，并重启对应客户端。

## 排障

### 手机没有收到推送

1. 在 Bark App 中直接测试个人推送地址。
2. 用上面的 dry run 确认事件能生成通知 JSON。
3. Windows 检查加密凭据文件和任务状态：

```powershell
Test-Path "$env:USERPROFILE\.codex\state\ai-work-notifier\bark-url.dpapi"
Get-ScheduledTask -TaskName "AI Work Notifier Watchdog"
Get-Content "$env:USERPROFILE\.codex\state\ai-work-notifier\watchdog.error.log" -Tail 50
```

macOS 检查 Keychain 项：

```bash
security find-generic-password -a "$USER" -s ai-work-notifier-bark-url -w
```

4. macOS 检查 watchdog：

```bash
launchctl print "gui/$(id -u)/com.ai.work-notifier.watchdog"
tail -n 50 ~/.codex/state/ai-work-notifier/watchdog.error.log
```

### 铃声没有变化

确认 Bark App 支持并允许对应铃声，且系统没有开启静音或专注模式。重新运行 smoke test，授权事件应显示 `healthnotification`，其余事件应显示 `multiwayinvitation`。

### Claude Code 没有触发提醒

运行 `claude plugin list` 确认插件已启用，然后重启 Claude Code。插件 hooks 使用 `${CLAUDE_PLUGIN_ROOT}` 定位脚本，不依赖当前工作目录。

### Codex 没有触发提醒

运行 `codex plugin list` 确认插件已安装，检查 `~/.codex/hooks.json` 是否有 notifier 的 `PermissionRequest` 条目，并检查 watchdog 是否正在运行。对于 `functions.exec` 内嵌审批或 Browser origin 授权，再检查 `~/.codex/state/ai-work-notifier/watchdog-state.json` 中的 `pendingApprovals`；已有对应 output 的请求不应保留。修改 hooks 后需要新建 Codex 任务。

## 隐私和安全

- 插件不会批准、拒绝或修改任何授权请求。
- 发送给 Bark 的字段仅包括标题、正文、分组和铃声。
- 通知正文会裁剪，并遮盖常见凭据格式；仍建议避免在任务完成信息中输出敏感内容。
- 运行状态和通知 outbox 仅保存在本机状态目录，不应提交到 Git。
- 仓库不包含 Bark 地址、API 密钥或用户运行数据。
