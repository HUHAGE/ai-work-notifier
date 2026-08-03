#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const notifier = path.join(scriptsDir, "work-notify.mjs");
const hookInstaller = path.join(scriptsDir, "install-codex-hooks.mjs");
const watchdog = path.join(scriptsDir, "watchdog.mjs");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ai-work-notifier-test-"));

function run(event, provider, input, stateName) {
  const stateDir = path.join(tempRoot, stateName);
  const result = spawnSync(process.execPath, [notifier, "--event", event, "--provider", provider], {
    input: JSON.stringify(input),
    encoding: "utf8",
    env: {
      ...process.env,
      AI_WORK_NOTIFIER_DRY_RUN: "1",
      AI_WORK_NOTIFIER_STATE_DIR: stateDir
    }
  });
  assert.equal(result.status, 0, result.stderr);
  return { stateDir, notification: result.stderr.trim() ? JSON.parse(result.stderr.trim()) : null };
}

try {
  const approval = run("permission-request", "claude", {
    hook_event_name: "PermissionRequest",
    session_id: "claude-session",
    tool_use_id: "tool-1",
    cwd: "/tmp/project",
    tool_name: "Bash",
    tool_input: { command: "curl 'https://example.test?token=secret-value'" }
  }, "approval").notification;
  assert.equal(approval.provider, "claude");
  assert.equal(approval.title, "Claude Code needs approval");
  assert.equal(approval.group, "ai-work-notifier-claude");
  assert.equal(approval.sound, "healthnotification");
  assert.match(approval.body, /token=\[redacted\]/);
  assert.doesNotMatch(approval.body, /secret-value/);

  const codexStop = run("stop", "codex", {
    hook_event_name: "Stop",
    session_id: "codex-session",
    turn_id: "turn-1",
    cwd: "/tmp/project",
    last_assistant_message: "Completed"
  }, "codex-stop").notification;
  assert.equal(codexStop.provider, "codex");
  assert.equal(codexStop.title, "Codex turn finished");
  assert.equal(codexStop.group, "ai-work-notifier-codex");
  assert.equal(codexStop.sound, "multiwayinvitation");

  const browserInput = {
    hook_event_name: "PermissionRequest",
    session_id: "codex-browser-session",
    turn_id: "turn-1",
    tool_use_id: "browser-origin-1",
    cwd: "/tmp/project",
    tool_name: "access_browser_origin",
    tool_input: { origin: "https://www.huhage.fun" }
  };
  const browser = run("permission-request", "codex", browserInput, "browser-approval");
  run("permission-request", "codex", browserInput, "browser-approval");
  assert.equal(browser.notification.provider, "codex");
  assert.equal(browser.notification.title, "Codex needs approval");
  assert.equal(browser.notification.sound, "healthnotification");
  assert.match(browser.notification.body, /access_browser_origin: https:\/\/www\.huhage\.fun/);
  const browserOutbox = fs.readFileSync(path.join(browser.stateDir, "outbox.ndjson"), "utf8").trim().split("\n");
  assert.equal(browserOutbox.length, 1, "the same Browser Use request must be deduplicated");

  const first = run("stop", "claude", {
    hook_event_name: "Stop",
    session_id: "no-turn-id",
    last_assistant_message: "First result"
  }, "claude-consecutive");
  run("stop", "claude", {
    hook_event_name: "Stop",
    session_id: "no-turn-id",
    last_assistant_message: "Second result"
  }, "claude-consecutive");
  const outbox = fs.readFileSync(path.join(first.stateDir, "outbox.ndjson"), "utf8").trim().split("\n");
  assert.equal(outbox.length, 2, "distinct Claude Stop events must not be deduplicated");

  const active = run("user-prompt-submit", "claude", {
    hook_event_name: "UserPromptSubmit",
    session_id: "active-session",
    user_prompt: "Start work"
  }, "active");
  const state = JSON.parse(fs.readFileSync(path.join(active.stateDir, "state.json"), "utf8"));
  assert.equal(state.active["claude:active-session"].provider, "claude");

  const hooksFile = path.join(tempRoot, "codex", "hooks.json");
  fs.mkdirSync(path.dirname(hooksFile), { recursive: true });
  fs.writeFileSync(hooksFile, JSON.stringify({
    hooks: {
      PermissionRequest: [{ matcher: "Bash", hooks: [{ type: "command", command: "third-party-hook" }] }]
    },
    preserved: true
  }));
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const install = spawnSync(process.execPath, [hookInstaller], {
      encoding: "utf8",
      env: { ...process.env, AI_WORK_NOTIFIER_CODEX_HOOKS_FILE: hooksFile }
    });
    assert.equal(install.status, 0, install.stderr);
  }
  const hookConfig = JSON.parse(fs.readFileSync(hooksFile, "utf8"));
  assert.equal(hookConfig.preserved, true);
  assert.equal(hookConfig.hooks.PermissionRequest[0].hooks[0].command, "third-party-hook");
  let permissionCommand = "";
  for (const hookEvent of ["PermissionRequest", "UserPromptSubmit", "Stop", "SessionEnd"]) {
    const owned = hookConfig.hooks[hookEvent]
      .flatMap((matcher) => matcher.hooks || [])
      .filter((hook) => hook.command?.includes("# ai-work-notifier"));
    assert.equal(owned.length, 1, `${hookEvent} must contain one notifier hook`);
    assert.match(owned[0].command, /--provider codex/);
    if (hookEvent === "PermissionRequest") permissionCommand = owned[0].command;
  }
  if (process.platform === "win32") {
    assert.match(permissionCommand, /^node /);
    const hookExecution = spawnSync(permissionCommand, {
      shell: true,
      input: JSON.stringify({
        hook_event_name: "PermissionRequest",
        session_id: "windows-hook-session",
        tool_use_id: "windows-hook-request",
        cwd: "C:\\demo",
        tool_name: "shell",
        tool_input: { description: "Test Windows hook" }
      }),
      encoding: "utf8",
      env: {
        ...process.env,
        AI_WORK_NOTIFIER_DRY_RUN: "1",
        AI_WORK_NOTIFIER_STATE_DIR: path.join(tempRoot, "windows-hook-state")
      }
    });
    assert.equal(hookExecution.status, 0, hookExecution.stderr);
    assert.equal(JSON.parse(hookExecution.stderr).title, "Codex needs approval");
  }

  const watchdogSessions = path.join(tempRoot, "watchdog-sessions");
  const watchdogState = path.join(tempRoot, "watchdog-state");
  fs.mkdirSync(watchdogSessions, { recursive: true });
  const watchdogSession = path.join(watchdogSessions, "019fab74-208b-7371-b433-589ab3459587.jsonl");
  const completedSession = path.join(watchdogSessions, "019fab74-208b-7371-b433-589ab3459588.jsonl");
  const old = new Date(Date.now() - 30_000).toISOString();
  const recent = new Date(Date.now() - 5_000).toISOString();
  fs.writeFileSync(watchdogSession, [
    JSON.stringify({ timestamp: old, type: "turn_context", payload: { cwd: "/tmp/project" } }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "auto-approved-call",
        name: "exec",
        input: "const result = await tools.exec_command({ cmd: 'curl https://example.test', sandbox_permissions: 'require_escalated', justification: 'Allow public API access' });"
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "auto-approved-call", output: "approved" }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "function_call",
        call_id: "quick-function-call",
        name: "exec_command",
        arguments: JSON.stringify({
          sandbox_permissions: "require_escalated",
          justification: "Quick function call"
        })
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: { type: "function_call_output", call_id: "quick-function-call", output: "completed" }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "rejected-call",
        name: "exec",
        input: JSON.stringify({ sandbox_permissions: "require_escalated", justification: "Rejected request" })
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "rejected-call", output: "rejected" }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "aborted-call",
        name: "exec",
        input: JSON.stringify({ sandbox_permissions: "require_escalated", justification: "Aborted request" })
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "event_msg",
      payload: { type: "turn_aborted", message: "Turn interrupted" }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "watchdog-only-call",
        name: "exec",
        input: "const result = await tools.exec_command({ cmd: 'curl https://example.test', workdir: '/tmp/project', sandbox_permissions: 'require_escalated', justification: 'Needs a human decision' });"
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "native-covered-call",
        name: "exec",
        input: JSON.stringify({ sandbox_permissions: "require_escalated", justification: "Also seen by native hook" })
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "browser-origin-call",
        name: "exec",
        input: "const r = await tools.mcp__node_repl__js({code:`await browser.nameSession('Search');\nvar tab = await browser.tabs.new();\nawait tab.goto(\"https://www.google.com/search?q=codex\");`,title:'Search'});"
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "quick-browser-call",
        name: "exec",
        input: "const r = await tools.mcp__node_repl__js({code:`await browser.nameSession('Local');\nvar tab = await browser.tabs.new();\nawait tab.goto('https://example.test/page');`});"
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: { type: "custom_tool_call_output", call_id: "quick-browser-call", output: "completed" }
    }),
    JSON.stringify({
      timestamp: recent,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "recent-call",
        name: "exec",
        input: JSON.stringify({ sandbox_permissions: "require_escalated", justification: "Still inside grace period" })
      }
    })
  ].join("\n") + "\n");
  fs.writeFileSync(completedSession, [
    JSON.stringify({ timestamp: old, type: "turn_context", payload: { cwd: "/tmp/project" } }),
    JSON.stringify({
      timestamp: old,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "completed-call",
        name: "exec",
        input: JSON.stringify({ sandbox_permissions: "require_escalated", justification: "Completed turn" })
      }
    }),
    JSON.stringify({
      timestamp: old,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "Completed without a dangling approval" }
    })
  ].join("\n") + "\n");

  const nativeCovered = run("permission-request", "codex", {
    hook_event_name: "PermissionRequest",
    session_id: "019fab74-208b-7371-b433-589ab3459587",
    tool_use_id: "native-covered-call",
    cwd: "/tmp/project",
    tool_name: "exec"
  }, "watchdog-state");
  assert.ok(nativeCovered.notification, "the native PermissionRequest hook fixture must notify");

  function runWatchdog() {
    const result = spawnSync(process.execPath, [watchdog], {
      encoding: "utf8",
      env: {
        ...process.env,
        AI_WORK_NOTIFIER_DRY_RUN: "1",
        AI_WORK_NOTIFIER_STATE_DIR: watchdogState,
        CODEX_SESSIONS_DIR: watchdogSessions,
        CODEX_WATCHDOG_ONCE: "1"
      }
    });
    assert.equal(result.status, 0, result.stderr);
  }

  function watchdogOutbox() {
    return fs.readFileSync(path.join(watchdogState, "outbox.ndjson"), "utf8")
      .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  runWatchdog();
  const watchdogEvents = watchdogOutbox();
  const approvalEvents = watchdogEvents.filter((item) => item.event === "permission-request");
  assert.deepEqual(
    approvalEvents.map((item) => item.request_id).sort(),
    ["browser-origin-call", "native-covered-call", "watchdog-only-call"],
    "only unresolved permission-like calls older than 20 seconds may use the watchdog fallback"
  );
  const browserApproval = approvalEvents.find((item) => item.request_id === "browser-origin-call");
  assert.equal(browserApproval.title, "Codex needs approval");
  assert.match(browserApproval.body, /access_browser_origin: https:\/\/www\.google\.com/,
    "a blocked Browser navigation must report the requested origin");
  assert.equal(
    approvalEvents.filter((item) => item.request_id === "native-covered-call").length,
    1,
    "the watchdog and native hook must deduplicate by call_id"
  );
  assert.equal(watchdogEvents.filter((item) => item.event === "stop").length, 1,
    "watchdog must retain completion fallback detection");

  const monitorState = JSON.parse(fs.readFileSync(path.join(watchdogState, "watchdog-state.json"), "utf8"));
  const pending = monitorState.pendingApprovals;
  assert.equal(pending["019fab74-208b-7371-b433-589ab3459587:recent-call"].notified_at, undefined,
    "a request inside the 20-second grace period must remain silent");
  for (const callId of ["auto-approved-call", "quick-function-call", "quick-browser-call", "rejected-call", "aborted-call", "completed-call"]) {
    const session = callId === "completed-call"
      ? "019fab74-208b-7371-b433-589ab3459588"
      : "019fab74-208b-7371-b433-589ab3459587";
    assert.equal(pending[`${session}:${callId}`], undefined, `${callId} must not remain pending`);
  }

  const eventCount = watchdogEvents.length;
  runWatchdog();
  assert.equal(watchdogOutbox().length, eventCount, "a pending request must be reported at most once");
  const duplicateNative = run("permission-request", "codex", {
    hook_event_name: "PermissionRequest",
    session_id: "019fab74-208b-7371-b433-589ab3459587",
    tool_use_id: "watchdog-only-call",
    cwd: "/tmp/project",
    tool_name: "exec"
  }, "watchdog-state");
  assert.equal(duplicateNative.notification, null, "a later native hook event must not duplicate the watchdog alert");

  console.log("AI Work Notifier smoke tests passed");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
