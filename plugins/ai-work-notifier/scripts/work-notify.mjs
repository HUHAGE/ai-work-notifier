#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : "";
};
const event = valueAfter("--event") || "manual";
const requestedProvider = valueAfter("--provider");
const stateDir = process.env.AI_WORK_NOTIFIER_STATE_DIR
  || process.env.CODEX_NOTIFIER_STATE_DIR
  || path.join(os.homedir(), ".codex", "state", "ai-work-notifier");
const statePath = path.join(stateDir, "state.json");
const outboxPath = path.join(stateDir, "outbox.ndjson");
const lockPath = path.join(stateDir, "state.lock");
const credentialPath = process.env.AI_WORK_NOTIFIER_BARK_CREDENTIAL_FILE
  || path.join(stateDir, "bark-url.dpapi");
const maxText = 900;

const clients = {
  claude: { name: "Claude Code", group: "ai-work-notifier-claude" },
  codex: { name: "Codex", group: "ai-work-notifier-codex" }
};

function clip(value, limit = maxText) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function repoName(cwd) {
  if (!cwd) return "unknown workspace";
  return path.basename(path.resolve(cwd)) || cwd;
}

function redact(value) {
  return clip(value)
    .replace(/(Bearer\s+)[^\s]+/gi, "$1[redacted]")
    .replace(/([?&](?:token|key|secret|password)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/(sk-[A-Za-z0-9_-]+)/g, "[redacted-key]");
}

function providerFor(input) {
  const candidate = requestedProvider || input?.provider;
  if (clients[candidate]) return candidate;
  if (process.env.CLAUDE_PLUGIN_ROOT || String(input?.transcript_path || "").includes("/.claude/")) return "claude";
  return "codex";
}

function hash(value) {
  return createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}

async function writeJson(file, value) {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temp, file);
}

async function withStateLock(work) {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await fs.mkdir(lockPath);
      try { return await work(); } finally { await fs.rm(lockPath, { recursive: true, force: true }); }
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw new Error("state lock timeout");
}

function inputField(input, name, fallback = "") { return input?.[name] ?? fallback; }

function approvalDetail(input, client) {
  const candidates = [
    input?.tool_input?.command,
    input?.tool_input?.cmd,
    input?.tool_input?.description,
    input?.tool_input?.origin,
    input?.tool_input?.tool_params?.origin,
    input?.origin,
    input?.message,
    input?.reason
  ];
  const value = candidates.find((candidate) => candidate !== undefined && candidate !== null && candidate !== "");
  if (value === undefined) return `${client.name} requested an action`;
  return typeof value === "string" ? value : JSON.stringify(value);
}

function barkUrl() {
  if (process.env.AI_WORK_NOTIFIER_BARK_URL) return process.env.AI_WORK_NOTIFIER_BARK_URL;
  if (process.env.CODEX_BARK_URL) return process.env.CODEX_BARK_URL;
  if (process.platform === "win32") {
    try {
      const encrypted = readFileSync(credentialPath, "utf8").trim();
      if (encrypted) {
        const script = [
          "$encrypted = [Console]::In.ReadToEnd().Trim()",
          "$secure = ConvertTo-SecureString -String $encrypted",
          "$credential = [System.Net.NetworkCredential]::new('', $secure)",
          "[Console]::Out.Write($credential.Password)"
        ].join("; ");
        const value = execFileSync("powershell.exe", [
          "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script
        ], {
          input: encrypted,
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true
        }).toString().trim();
        if (value) return value;
      }
    } catch { /* Fall through when no Windows credential has been configured. */ }
  }
  if (process.platform !== "darwin") return "";
  for (const service of ["ai-work-notifier-bark-url", "codex-bark-url"]) {
    try {
      const value = execFileSync("security", ["find-generic-password", "-a", os.userInfo().username, "-s", service, "-w"], {
        stdio: ["ignore", "pipe", "ignore"]
      }).toString().trim();
      if (value) return value;
    } catch { /* Try the legacy service before giving up. */ }
  }
  return "";
}

function buildNotification(input) {
  const provider = providerFor(input);
  const client = clients[provider];
  const cwd = inputField(input, "cwd");
  const workspace = repoName(cwd);
  const session = inputField(input, "session_id", "unknown");
  const turn = inputField(input, "turn_id");
  const requestId = inputField(input, "tool_use_id") || inputField(input, "request_id");
  const isApproval = event === "permission-request" || input?.hook_event_name === "PermissionRequest";
  const base = {
    provider, client: client.name, session_id: session, turn_id: turn, request_id: requestId,
    cwd, workspace, event, timestamp: new Date().toISOString(), level: "active",
    group: client.group, sound: isApproval ? "healthnotification" : "multiwayinvitation"
  };

  if (isApproval) {
    const tool = inputField(input, "tool_name", "tool");
    const raw = approvalDetail(input, client);
    return { ...base, title: `${client.name} needs approval`, body: `[${workspace}] ${tool}: ${redact(raw)}` };
  }
  if (event === "stop" || input?.hook_event_name === "Stop") {
    const message = inputField(input, "last_assistant_message", inputField(input, "reason", "Turn ended"));
    return { ...base, title: `${client.name} turn finished`, body: `[${workspace}] ${redact(message)}` };
  }
  if (event === "session-end" || input?.hook_event_name === "SessionEnd") {
    return { ...base, title: `${client.name} session ended`, body: `[${workspace}] ${clip(inputField(input, "reason", "session ended"))}` };
  }
  const kind = event.replace(/-/g, " ");
  return { ...base, title: `${client.name} ${kind}`, body: `[${workspace}] ${redact(input?.summary || input?.message || kind)}` };
}

function dedupeDetails(input, notification) {
  if (event === "user-prompt-submit") return null;
  const stableId = notification.request_id || notification.turn_id;
  if (stableId) return { key: `${event}:${notification.provider}:${notification.session_id}:${stableId}`, window: event === "stop" ? 30_000 : 300_000 };
  if (event === "stop") {
    return { key: `${event}:${notification.provider}:${notification.session_id}:${hash(input?.last_assistant_message || input?.reason)}`, window: 5_000 };
  }
  if (event === "session-end") return { key: `${event}:${notification.provider}:${notification.session_id}`, window: 300_000 };
  return null;
}

async function sendBark(notification) {
  const endpoint = barkUrl();
  if (process.env.AI_WORK_NOTIFIER_DRY_RUN === "1" || process.env.CODEX_NOTIFY_DRY_RUN === "1" || !endpoint) {
    console.error(JSON.stringify(notification));
    return;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: notification.title,
        body: notification.body,
        level: notification.level,
        group: notification.group,
        sound: notification.sound
      }),
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`Bark returned HTTP ${response.status}`);
  } finally { clearTimeout(timer); }
}

async function main() {
  let raw = "";
  for await (const chunk of process.stdin) raw += chunk;
  const input = raw.trim() ? JSON.parse(raw) : {};
  const notification = buildNotification(input);
  await withStateLock(async () => {
    const state = await readJson(statePath, { active: {}, recent: {} });
    const activeKey = `${notification.provider}:${notification.session_id}`;
    const now = Date.now();
    state.active ||= {};
    state.recent ||= {};
    state.recent = Object.fromEntries(Object.entries(state.recent).filter(([, time]) => now - time < 86_400_000));

    if (event === "user-prompt-submit") {
      state.active[activeKey] = { ...notification, started_at: new Date(now).toISOString() };
      await writeJson(statePath, state);
      return;
    }

    const dedupe = dedupeDetails(input, notification);
    if (dedupe && state.recent[dedupe.key] && now - state.recent[dedupe.key] < dedupe.window) return;
    if (dedupe) state.recent[dedupe.key] = now;
    if (["stop", "session-end", "done", "failed"].includes(event)) delete state.active[activeKey];
    await writeJson(statePath, state);
    await fs.appendFile(outboxPath, `${JSON.stringify(notification)}\n`, { mode: 0o600 });
    await sendBark(notification);
  });
}

main().catch((error) => { console.error(`[ai-work-notifier] ${error.message}`); process.exitCode = 0; });
