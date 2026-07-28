#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const notifier = path.join(scriptsDir, "work-notify.mjs");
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
  assert.equal(approval.sound, "calypso");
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
  assert.equal(codexStop.sound, "healthnotification");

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

  console.log("AI Work Notifier smoke tests passed");
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
