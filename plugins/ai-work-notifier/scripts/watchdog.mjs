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
const approvalDelayMs = Number(process.env.CODEX_WATCHDOG_APPROVAL_DELAY_MS || 20 * 1000);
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
  if (process.platform === "win32") {
    const executable = provider === "claude" ? "claude(?:-code)?" : "codex";
    const command = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$process = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne ${process.pid} -and (`,
      `  $_.Name -match '^(?i:${executable})(?:\\.exe)?$' -or`,
      `  $_.CommandLine -match '(?i)(?:^|[\\\\/\\s])${executable}(?:\\.ps1|\\.cmd|\\.js)?(?:\\s|$)'`,
      ") } | Select-Object -First 1",
      "if ($null -ne $process) { exit 0 }",
      "exit 1"
    ].join("; ");
    return spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
      stdio: "ignore",
      windowsHide: true
    }).status === 0;
  }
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
  for (const quote of ['"', "'"]) {
    const match = String(source || "").match(new RegExp(`\\b${field}\\s*:\\s*${quote}((?:\\\\.|[^${quote}\\\\])*)${quote}`));
    if (!match) continue;
    if (quote === '"') {
      try { return JSON.parse(`"${match[1]}"`); } catch { /* Return the captured value below. */ }
    }
    return match[1].replace(/\\\\'/g, "'");
  }
  return "";
}

function escalationRequest(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const source = value.trim();
    if (!source) return null;
    try {
      const parsed = JSON.parse(source);
      if (parsed !== source) {
        const nested = escalationRequest(parsed, depth + 1);
        if (nested) return nested;
      }
    } catch { /* functions.exec inputs are JavaScript source, not JSON. */ }
    return /sandbox_permissions[\\"']*\s*:\s*[\\"']require_escalated/.test(source)
      ? source
      : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = escalationRequest(item, depth + 1);
      if (nested) return nested;
    }
    return null;
  }
  if (typeof value === "object") {
    if (value.sandbox_permissions === "require_escalated") return value;
    for (const nestedValue of Object.values(value)) {
      const nested = escalationRequest(nestedValue, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function escalationField(request, field) {
  if (request && typeof request === "object" && !Array.isArray(request)) {
    const value = request[field];
    if (typeof value === "string") return value;
  }
  return typeof request === "string" ? decodedField(request, field) : "";
}

function browserOriginRequest(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    const source = value.trim();
    if (!source) return null;
    try {
      const parsed = JSON.parse(source);
      if (parsed !== source) {
        const nested = browserOriginRequest(parsed, depth + 1);
        if (nested) return nested;
      }
    } catch { /* functions.exec inputs are JavaScript source, not JSON. */ }
    // Browser origin confirmations are not emitted as Codex PermissionRequest events.
    // A literal external navigation is the only useful signal in the session JSONL.
    const navigation = source.match(/\.\s*(?:goto|navigate)\s*\(\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`)/s);
    const target = navigation?.[1] || navigation?.[2] || navigation?.[3];
    if (!target || !/\bbrowser\b/.test(source)) return null;
    try {
      const url = new URL(target);
      return ["http:", "https:"].includes(url.protocol) ? { origin: url.origin } : null;
    } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = browserOriginRequest(item, depth + 1);
      if (nested) return nested;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const nestedValue of Object.values(value)) {
      const nested = browserOriginRequest(nestedValue, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function requestKey(session, callId) {
  return `${session}:${callId}`;
}

function clearPendingForSession(monitorState, session) {
  for (const [key, pending] of Object.entries(monitorState.pendingApprovals)) {
    if (pending.session_id === session) delete monitorState.pendingApprovals[key];
  }
}

async function recentSessionFiles(knownFiles) {
  const discovered = [];
  const cutoff = Date.now() - 120 * 60 * 1000;

  async function walk(directory) {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        try {
          const stat = await fs.stat(file);
          if (stat.mtimeMs >= cutoff) discovered.push(file);
        } catch { /* The file may disappear while scanning. */ }
      }
    }
  }

  await walk(sessionsRoot);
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

  if (item.type === "response_item" && ["custom_tool_call_output", "function_call_output"].includes(payload.type)) {
    const callId = payload.call_id || payload.id;
    if (callId) delete monitorState.pendingApprovals[requestKey(session, callId)];
    return;
  }

  if (item.type === "response_item" && ["custom_tool_call", "function_call"].includes(payload.type)) {
    const toolInput = payload.input ?? payload.arguments;
    const request = escalationRequest(toolInput);
    const browserRequest = request ? null : browserOriginRequest(toolInput);
    const callId = payload.call_id || payload.id;
    if ((!request && !browserRequest) || !callId) return;
    const key = requestKey(session, callId);
    monitorState.pendingApprovals[key] ||= {
      requested_at: timestamp,
      provider: "codex",
      hook_event_name: "PermissionRequest",
      session_id: session,
      turn_id: turn,
      tool_use_id: callId,
      cwd: escalationField(request, "workdir") || monitorState.cwds[session] || "",
      tool_name: browserRequest ? "access_browser_origin" : (payload.name || "tool"),
      tool_input: browserRequest || {
        description: escalationField(request, "justification") || "Codex requested permission to run a local action"
      }
    };
    return;
  }

  if (item.type !== "event_msg") return;
  if (["task_complete", "turn_aborted", "stream_error"].includes(payload.type)) {
    clearPendingForSession(monitorState, session);
  }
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

function checkPendingApprovals(monitorState, now) {
  for (const pending of Object.values(monitorState.pendingApprovals)) {
    if (pending.notified_at || now - pending.requested_at < approvalDelayMs) continue;
    emit("permission-request", pending);
    pending.notified_at = now;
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
  const monitorState = await readJson(monitorStatePath, {
    offsets: {}, reportedFailures: {}, cwds: {}, ignoredSessions: {}, pendingApprovals: {}
  });
  monitorState.offsets ||= {};
  monitorState.reportedFailures ||= {};
  monitorState.cwds ||= {};
  monitorState.ignoredSessions ||= {};
  monitorState.pendingApprovals ||= {};
  const files = await recentSessionFiles(Object.keys(monitorState.offsets));
  for (const file of files) await scanSessionFile(file, monitorState, now);
  checkPendingApprovals(monitorState, now);
  await checkAbnormalStops(monitorState, now);
  monitorState.reportedFailures = Object.fromEntries(
    Object.entries(monitorState.reportedFailures).filter(([, time]) => now - time < 86_400_000)
  );
  await writeMonitorState(monitorState);
}

await check();
if (process.env.CODEX_WATCHDOG_ONCE !== "1") setInterval(() => check().catch(() => {}), pollMs);
