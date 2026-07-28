#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const stateDir = process.env.AI_WORK_NOTIFIER_STATE_DIR
  || process.env.CODEX_NOTIFIER_STATE_DIR
  || path.join(os.homedir(), ".codex", "state", "ai-work-notifier");
const notifierStatePath = path.join(stateDir, "state.json");
const monitorStatePath = path.join(stateDir, "watchdog-state.json");
const sessionsRoot = process.env.CODEX_SESSIONS_DIR || path.join(os.homedir(), ".codex", "sessions");
const staleMs = Number(process.env.CODEX_WATCHDOG_STALE_MS || 15 * 60 * 1000);
const pollMs = Number(process.env.CODEX_WATCHDOG_POLL_MS || 10 * 1000);
const initialLookbackMs = Number(process.env.CODEX_WATCHDOG_INITIAL_LOOKBACK_MS || 10 * 60 * 1000);
const notifyScript = path.join(path.dirname(fileURLToPath(import.meta.url)), "work-notify.mjs");

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}

async function writeMonitorState(state) {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const temp = `${monitorStatePath}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, monitorStatePath);
}

function clientProcessExists(provider) {
  const pattern = provider === "claude" ? "(^|/)(claude|claude-code)($|[ /-])" : "(^|/)codex($|[ /-])";
  return spawnSync("pgrep", ["-f", pattern], { stdio: "ignore" }).status === 0;
}

function emit(event, input, provider = input?.provider || "codex") {
  return spawnSync(process.execPath, [notifyScript, "--event", event, "--provider", provider], {
    input: JSON.stringify(input),
    stdio: ["pipe", "ignore", "ignore"]
  }).status;
}

function sessionId(file) {
  return path.basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i)?.[1] || file;
}

function decodedField(source, field) {
  const match = String(source || "").match(new RegExp(`${field}[\"']*\\s*:\\s*[\"']((?:\\\\.|[^\"])*)\"`));
  if (!match) return "";
  try { return JSON.parse(`"${match[1]}"`); } catch { return match[1]; }
}

function recentSessionFiles(knownFiles) {
  const result = spawnSync("/usr/bin/find", [sessionsRoot, "-type", "f", "-name", "*.jsonl", "-mmin", "-120"], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024
  });
  const discovered = result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
  return [...new Set([...knownFiles, ...discovered])];
}

function processEvent(file, item, freshAfter, monitorState) {
  const timestamp = Date.parse(item?.timestamp || 0);
  if (!timestamp || timestamp < freshAfter) return;
  const payload = item?.payload || {};
  const session = sessionId(file);
  const turn = payload?.internal_chat_message_metadata_passthrough?.turn_id || payload.turn_id || "unknown";

  if (item.type === "turn_context" && payload.cwd) {
    monitorState.cwds[session] = payload.cwd;
    if (payload.model === "codex-auto-review" || payload?.collaboration_mode?.settings?.model === "codex-auto-review") {
      monitorState.ignoredSessions[session] = true;
    }
    return;
  }

  if (monitorState.ignoredSessions[session]) return;

  if (item.type === "response_item" && ["custom_tool_call", "function_call"].includes(payload.type)) {
    const source = payload.input || payload.arguments || "";
    if (!/sandbox_permissions[\\"']*\s*:\s*[\\"']require_escalated/.test(source)) return;
    const reason = decodedField(source, "justification") || "Codex requested permission to run a local action";
    const cwd = decodedField(source, "workdir") || monitorState.cwds[session] || "";
    emit("permission-request", {
      provider: "codex",
      hook_event_name: "PermissionRequest",
      session_id: session,
      turn_id: turn,
      tool_use_id: payload.call_id || payload.id || "",
      cwd,
      tool_name: payload.name || "tool",
      tool_input: { description: reason }
    });
    return;
  }

  if (item.type !== "event_msg") return;
  if (payload.type === "task_complete") {
    emit("stop", {
      provider: "codex",
      hook_event_name: "Stop",
      session_id: session,
      turn_id: turn,
      cwd: monitorState.cwds[session] || "",
      last_assistant_message: payload.last_agent_message || "Task completed"
    });
  } else if (["turn_aborted", "stream_error"].includes(payload.type)) {
    emit("failed", {
      provider: "codex",
      session_id: session,
      turn_id: turn,
      cwd: monitorState.cwds[session] || "",
      summary: payload.message || payload.error || `Codex reported ${payload.type}`
    });
  }
}

async function scanSessionFile(file, monitorState, now) {
  let stat;
  try { stat = await fs.stat(file); } catch { delete monitorState.offsets[file]; return; }
  const initial = monitorState.offsets[file] === undefined;
  let offset = initial ? Math.max(0, stat.size - 512 * 1024) : monitorState.offsets[file];
  if (stat.size < offset) offset = 0;
  if (stat.size === offset) return;
  const handle = await fs.open(file, "r");
  try {
    const length = stat.size - offset;
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, offset);
    let text = buffer.toString("utf8");
    // Only a first-time tail read can start in the middle of a JSONL record.
    // A tracked offset is already the exact previous EOF and must keep its first line.
    if (initial && offset > 0) {
      const newline = text.indexOf("\n");
      text = newline >= 0 ? text.slice(newline + 1) : "";
    }
    const freshAfter = initial ? now - initialLookbackMs : 0;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try { processEvent(file, JSON.parse(line), freshAfter, monitorState); } catch { /* Ignore incomplete or non-event lines. */ }
    }
    monitorState.offsets[file] = stat.size;
  } finally { await handle.close(); }
}

async function checkAbnormalStops(monitorState, now) {
  const notifierState = await readJson(notifierStatePath, { active: {} });
  const active = notifierState.active || {};
  if (!Object.keys(active).length) return;
  const processStatus = {};
  for (const [activeKey, item] of Object.entries(active)) {
    const provider = item.provider || (activeKey.startsWith("claude:") ? "claude" : "codex");
    processStatus[provider] ??= clientProcessExists(provider);
    if (processStatus[provider]) continue;
    const started = Date.parse(item.started_at || 0);
    if (!started || now - started < staleMs || monitorState.reportedFailures[activeKey]) continue;
    emit("failed", {
      ...item,
      provider,
      summary: `${provider === "claude" ? "Claude Code" : "Codex"} process disappeared before a normal stop event`
    }, provider);
    monitorState.reportedFailures[activeKey] = now;
  }
}

async function check() {
  const now = Date.now();
  const monitorState = await readJson(monitorStatePath, { offsets: {}, reportedFailures: {}, cwds: {}, ignoredSessions: {} });
  monitorState.offsets ||= {};
  monitorState.reportedFailures ||= {};
  monitorState.cwds ||= {};
  monitorState.ignoredSessions ||= {};
  const files = recentSessionFiles(Object.keys(monitorState.offsets));
  for (const file of files) await scanSessionFile(file, monitorState, now);
  await checkAbnormalStops(monitorState, now);
  monitorState.reportedFailures = Object.fromEntries(
    Object.entries(monitorState.reportedFailures).filter(([, time]) => now - time < 86_400_000)
  );
  await writeMonitorState(monitorState);
}

await check();
setInterval(() => check().catch(() => {}), pollMs);
