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
  for (const hookEvent of ["PermissionRequest", "UserPromptSubmit", "Stop", "SessionEnd"]) {
    const owned = hookConfig.hooks[hookEvent]
      .flatMap((matcher) => matcher.hooks || [])
      .filter((hook) => hook.command?.includes("# ai-work-notifier"));
    assert.equal(owned.length, 1, `${hookEvent} must contain one notifier hook`);
    assert.match(owned[0].command, /--provider codex/);
  }

  const watchdogSessions = path.join(tempRoot, "watchdog-sessions");
  const watchdogState = path.join(tempRoot, "watchdog-state");
  fs.mkdirSync(watchdogSessions, { recursive: true });
  const watchdogSession = path.join(watchdogSessions, "019fab74-208b-7371-b433-589ab3459587.jsonl");
  const now = new Date().toISOString();
  fs.writeFileSync(watchdogSession, [
    JSON.stringify({
      timestamp: now,
      type: "turn_context",
      payload: { cwd: "/tmp/project" }
    }),
    JSON.stringify({
      timestamp: now,
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        call_id: "auto-approved-call",
        name: "exec",
        input: JSON.stringify({
          sandbox_permissions: "require_escalated",
          justification: "Allow public API access"
        })
      }
    }),
    JSON.stringify({
      timestamp: now,
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "Completed after automatic approval" }
    })
  ].join("\n") + "\n");
  const watchdogRun = spawnSync(process.execPath, [watchdog], {
    encoding: "utf8",
    env: {
      ...process.env,
      AI_WORK_NOTIFIER_DRY_RUN: "1",
      AI_WORK_NOTIFIER_STATE_DIR: watchdogState,
      CODEX_SESSIONS_DIR: watchdogSessions,
      CODEX_WATCHDOG_ONCE: "1"
    }
  });
  assert.equal(watchdogRun.status, 0, watchdogRun.stderr);
  const watchdogOutbox = fs.readFileSync(path.join(watchdogState, "outbox.ndjson"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(watchdogOutbox.length, 1, "watchdog must not report auto-approved escalation requests");
  assert.equal(watchdogOutbox[0].event, "stop", "watchdog must retain completion fallback detection");

  console.log("AI Work Notifier smoke tests passed");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
