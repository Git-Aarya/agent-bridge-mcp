#!/usr/bin/env node
/**
 * Official Claude Code `statusLine` telemetry bridge for Agent Bridge MCP.
 * Reads Claude Code's documented statusLine JSON payload from stdin, writes
 * exact live `rate_limits` (5h / 7d used_percentage + resets_at) and
 * `context_window` metrics to `data/claude-usage.json`, and outputs a crisp
 * one-line summary for Claude Code's own status bar.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const outPath = process.env.BRIDGE_USAGE_OUT || path.join(__dirname, "data", "claude-usage.json");

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function fmtNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 10) / 10;
}

function toIso(epochVal) {
  if (typeof epochVal === "string" && epochVal.includes("T")) {
    const ms = Date.parse(epochVal);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  const n = Number(epochVal);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Support both Unix seconds and milliseconds
  const ms = n > 1e12 ? n : n * 1000;
  return new Date(ms).toISOString();
}

const raw = (await readStdin()).trim();
if (!raw) process.exit(0);

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const model =
  payload?.model?.display_name ||
  payload?.model?.id ||
  (typeof payload?.model === "string" ? payload.model : "");

const cw = payload?.context_window || {};
const cwUsage = cw?.current_usage;
let contextUsed = null;
if (typeof cwUsage === "number") {
  contextUsed = cwUsage;
} else if (cwUsage && typeof cwUsage === "object") {
  contextUsed =
    Number(cwUsage.input_tokens || 0) +
    Number(cwUsage.cache_creation_input_tokens || 0) +
    Number(cwUsage.cache_read_input_tokens || 0);
}
const contextLimit = Number(cw?.context_window_size || 0) || null;
const contextPercent = fmtNum(cw?.used_percentage);

const rl = payload?.rate_limits || {};
const quotas = [];
if (rl.five_hour && rl.five_hour.used_percentage !== undefined && rl.five_hour.used_percentage !== null) {
  const used = fmtNum(rl.five_hour.used_percentage);
  if (used !== null) {
    quotas.push({
      label: "5h limit",
      used_percent: used,
      remaining_percent: fmtNum(Math.max(0, 100 - used)),
      resets_at: toIso(rl.five_hour.resets_at),
    });
  }
}
if (rl.seven_day && rl.seven_day.used_percentage !== undefined && rl.seven_day.used_percentage !== null) {
  const used = fmtNum(rl.seven_day.used_percentage);
  if (used !== null) {
    quotas.push({
      label: "7d limit",
      used_percent: used,
      remaining_percent: fmtNum(Math.max(0, 100 - used)),
      resets_at: toIso(rl.seven_day.resets_at),
    });
  }
}
if (rl.extra_usage && rl.extra_usage.used_percentage !== undefined && rl.extra_usage.used_percentage !== null) {
  const used = fmtNum(rl.extra_usage.used_percentage);
  if (used !== null) {
    quotas.push({
      label: "Extra usage",
      used_percent: used,
      remaining_percent: fmtNum(Math.max(0, 100 - used)),
      resets_at: toIso(rl.extra_usage.resets_at),
    });
  }
}

const snapshot = {
  updated_at: new Date().toISOString(),
  model,
  context_used: contextUsed,
  context_limit: contextLimit,
  context_percent: contextPercent,
  quotas,
};

try {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2), "utf8");
  try {
    fs.renameSync(tmp, outPath);
  } catch {
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), "utf8");
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
} catch {
  // never break Claude Code status line
}

// Output clean one-line status back to Claude Code terminal
const parts = [];
if (model) parts.push(model);
if (contextPercent !== null) parts.push(`ctx ${contextPercent}%`);
for (const q of quotas) {
  if (q.used_percent !== null) parts.push(`${q.label.replace(" limit", "")} ${q.used_percent}%`);
}
if (parts.length > 0) {
  process.stdout.write(parts.join(" | "));
}
