#!/usr/bin/env node

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const marker = "# ai-work-notifier";
const eventArgs = {
  PermissionRequest: "permission-request",
  UserPromptSubmit: "user-prompt-submit",
  Stop: "stop",
  SessionEnd: "session-end"
};
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const notifier = path.join(scriptsDir, "work-notify.mjs");
const hooksFile = process.env.AI_WORK_NOTIFIER_CODEX_HOOKS_FILE
  || path.join(os.homedir(), ".codex", "hooks.json");

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function windowsCommand(event) {
  const quote = (value) => `"${String(value).replaceAll('"', '\\"')}"`;
  return [
    "node",
    quote(notifier),
    "--event",
    eventArgs[event],
    "--provider codex",
    quote(marker)
  ].join(" ");
}

async function readExisting() {
  try {
    const raw = await fs.readFile(hooksFile, "utf8");
    return { raw, config: JSON.parse(raw) };
  } catch (error) {
    if (error.code === "ENOENT") return { raw: "", config: { hooks: {} } };
    if (error instanceof SyntaxError) throw new Error(`Cannot parse ${hooksFile}: ${error.message}`);
    throw error;
  }
}

function removeOwnedHooks(matchers) {
  if (!Array.isArray(matchers)) return [];
  return matchers.flatMap((matcher) => {
    if (!matcher || !Array.isArray(matcher.hooks)) return [matcher];
    const hooks = matcher.hooks.filter((hook) => !String(hook?.command || "").includes(marker));
    return hooks.length ? [{ ...matcher, hooks }] : [];
  });
}

function ownedMatcher(event) {
  const command = process.platform === "win32"
    ? windowsCommand(event)
    : [
        shellQuote(process.execPath),
        shellQuote(notifier),
        "--event",
        eventArgs[event],
        "--provider codex",
        marker
      ].join(" ");
  return {
    matcher: ".*",
    hooks: [{ type: "command", command, async: true, timeout: 3 }]
  };
}

async function writeAtomic(config, raw) {
  await fs.mkdir(path.dirname(hooksFile), { recursive: true });
  if (raw.trim()) {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fs.copyFile(hooksFile, `${hooksFile}.backup-${stamp}`);
  }
  const temporary = `${hooksFile}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, hooksFile);
}

async function main() {
  const { raw, config } = await readExisting();
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`${hooksFile} must contain a JSON object`);
  }
  config.hooks = config.hooks && typeof config.hooks === "object" && !Array.isArray(config.hooks)
    ? config.hooks
    : {};
  for (const event of Object.keys(eventArgs)) {
    config.hooks[event] = [...removeOwnedHooks(config.hooks[event]), ownedMatcher(event)];
  }
  const updated = `${JSON.stringify(config, null, 2)}\n`;
  if (updated === raw) {
    console.log(`Codex hooks are already installed in ${hooksFile}`);
    return;
  }
  await writeAtomic(config, raw);
  console.log(`Installed Codex hooks in ${hooksFile}`);
}

main().catch((error) => {
  console.error(`[ai-work-notifier] ${error.message}`);
  process.exitCode = 1;
});
