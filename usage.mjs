import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BRIDGE_DATA_DIR = process.env.BRIDGE_USAGE_DIR || path.join(__dirname, "data");

const TAIL_BYTES = 262_144; // 256 KB tail read keeps parsing < 5ms even on large transcripts
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const AGY_CACHE_TTL_MS = 60_000;
// Claude Code's docs warn that its plan-limit lookup is itself rate limited, so ask rarely.
const CLAUDE_USAGE_TTL_MS = 5 * 60_000;
const CLAUDE_USAGE_FORCE_GAP_MS = 10_000;
const CLAUDE_USAGE_TIMEOUT_MS = 8_000;
// The structured `/usage` report is documented from Agent SDK v0.3.273 on, taken here as
// Claude Code 2.1.273. Older builds are skipped: they could send "/usage" to the model.
const CLAUDE_USAGE_MIN_VERSION = "2.1.273";
const CLAUDE_USAGE_ARGS = [
  "-p", "/usage",
  "--output-format", "stream-json", "--verbose",
  // No user hooks, MCP servers (this bridge included), tools, or saved session.
  "--safe-mode", "--strict-mcp-config", "--setting-sources", "", "--tools", "",
  "--no-session-persistence",
  "--max-budget-usd", "0.01",
];

let agyRefreshInFlight = false;
let claudeRefreshInFlight = false;

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function normalizeQuota(q) {
  if (q?.used_percent == null || !Number.isFinite(Number(q.used_percent))) return null;
  const used = Math.max(0, Math.min(100, round1(q.used_percent)));
  const remaining = q.remaining_percent != null && Number.isFinite(Number(q.remaining_percent))
    ? Math.max(0, Math.min(100, round1(q.remaining_percent)))
    : Math.max(0, Math.min(100, round1(100 - used)));
  return {
    label: q.label || "Usage limit",
    used_percent: used,
    remaining_percent: remaining,
    resets_at: q.resets_at || null,
  };
}

/** Normalized quotas whose window has not reset yet; a passed reset makes the reading meaningless. */
export function liveQuotas(quotas, now = Date.now()) {
  if (!Array.isArray(quotas)) return [];
  return quotas
    .map(normalizeQuota)
    .filter((q) => q && !(q.resets_at && Date.parse(q.resets_at) <= now));
}

/** Quotas plus where and when they were read. Without a live quota there is nothing to date. */
function quotaFields(quotas, updatedAt, source) {
  const live = liveQuotas(quotas);
  return {
    quotas: live,
    quotas_updated_at: live.length > 0 ? updatedAt || null : null,
    quotas_source: live.length > 0 ? source : null,
  };
}

function pastMs(iso) {
  const ms = Date.parse(iso || "");
  return Number.isFinite(ms) && ms <= Date.now() ? ms : 0;
}

function writeJsonAtomic(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.writeFileSync(filePath, JSON.stringify(obj, null, 2), "utf8");
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  } catch {
    // non-fatal
  }
}

function readJsonFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readTailText(filePath, maxBytes = TAIL_BYTES) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return "";
    const start = Math.max(0, stat.size - maxBytes);
    const len = stat.size - start;
    const fd = fs.openSync(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, start);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const firstNl = text.indexOf("\n");
        return firstNl >= 0 ? text.slice(firstNl + 1) : text;
      }
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

function collectRecentFiles(rootDir, { ext = ".jsonl", maxDepth = 4, maxFiles = 20, maxAgeMs = SEVEN_DAYS_MS } = {}) {
  const results = [];
  const cutoff = Date.now() - maxAgeMs;

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === "node_modules" || ent.name === ".git") continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && (!ext || ent.name.endsWith(ext))) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoff) {
            results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          // ignore race
        }
      }
    }
  }

  if (rootDir && fs.existsSync(rootDir)) {
    walk(rootDir, 0);
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results.slice(0, maxFiles);
}

function inferClaudeContextWindow(model) {
  const m = String(model || "").toLowerCase();
  if (!m) return 200_000;
  if (m.includes("1m") || m.includes("[1m]")) return 1_000_000;
  if (m.includes("opus-4-6") || m.includes("opus-5") || m.includes("sonnet-4-6") || m.includes("sonnet-5")) {
    return 1_000_000;
  }
  return 200_000;
}

export function findAgyBinary() {
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) {
    return process.env.AGY_BIN;
  }
  const home = os.homedir();
  const candidates = process.platform === "win32"
    ? [
        path.join(home, ".gemini", "bin", "agy.exe"),
        path.join(home, ".gemini", "bin", "agy.cmd"),
        path.join(home, ".local", "bin", "agy.exe"),
      ]
    : [
        path.join(home, ".gemini", "bin", "agy"),
        path.join(home, ".local", "bin", "agy"),
        "/usr/local/bin/agy",
      ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

export function parseAgyUsageJson(rawText) {
  const text = String(rawText || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Handle any leading non-JSON lines if present
    const start = text.indexOf("{");
    if (start < 0) return null;
    try {
      parsed = JSON.parse(text.slice(start));
    } catch {
      return null;
    }
  }

  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;

  const geminiGroup =
    groups.find((g) => /gemini/i.test(String(g?.name || ""))) ||
    groups[0];
  const buckets = Array.isArray(geminiGroup?.buckets) ? geminiGroup.buckets : [];

  const quotas = [];
  for (const b of buckets) {
    if (!b || b.disabled) continue;
    const remFrac = Number(b.remaining_fraction);
    if (!Number.isFinite(remFrac)) continue;
    const remPct = Math.max(0, Math.min(100, round1(remFrac * 100)));
    const usedPct = Math.max(0, Math.min(100, round1((1 - remFrac) * 100)));
    const win = String(b.window || "").toLowerCase();
    const label =
      win === "5h"
        ? "5h limit"
        : win === "weekly" || win === "7d"
          ? "7d limit"
          : (b.name || "Usage limit").replace(/\s+Remaining$/i, "");
    quotas.push({
      label,
      used_percent: usedPct,
      remaining_percent: remPct,
      resets_at: b.reset_time || null,
      window: win,
    });
  }

  // Order 5h first, then weekly/7d, then anything else
  const order = { "5h": 0, weekly: 1, "7d": 1 };
  quotas.sort((a, b) => (order[a.window] ?? 9) - (order[b.window] ?? 9));

  return {
    updated_at: new Date().toISOString(),
    source: "agy_cli",
    model: geminiGroup?.name || "Gemini Models",
    quotas: quotas.map(({ label, used_percent, remaining_percent, resets_at }) => ({
      label,
      used_percent,
      remaining_percent,
      resets_at,
    })),
  };
}

function refreshAgyUsageCacheSync(agyBin, cachePath) {
  try {
    const out = execFileSync(agyBin, ["usage", "--json"], {
      encoding: "utf8",
      timeout: 6000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const parsed = parseAgyUsageJson(out);
    if (parsed && parsed.quotas.length > 0) {
      writeJsonAtomic(cachePath, parsed);
      return parsed;
    }
  } catch {
    // non-fatal: keep existing cache if available
  }
  return null;
}

function triggerAgyUsageRefreshAsync(agyBin, cachePath) {
  if (agyRefreshInFlight) return;
  agyRefreshInFlight = true;
  try {
    const child = execFile(
      agyBin,
      ["usage", "--json"],
      { encoding: "utf8", timeout: 6000, windowsHide: true },
      (err, stdout) => {
        agyRefreshInFlight = false;
        if (err || !stdout) return;
        const parsed = parseAgyUsageJson(stdout);
        if (parsed && parsed.quotas.length > 0) {
          writeJsonAtomic(cachePath, parsed);
        }
      }
    );
    child.unref?.();
  } catch {
    agyRefreshInFlight = false;
  }
}

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * A Claude Code program that can produce the structured `/usage` report: the newest one bundled
 * with an IDE extension, else the terminal install.
 */
export function findClaudeBinary({ home = os.homedir() } = {}) {
  if (process.env.CLAUDE_BIN && fs.existsSync(process.env.CLAUDE_BIN)) {
    return process.env.CLAUDE_BIN;
  }
  const exe = process.platform === "win32" ? "claude.exe" : "claude";
  const found = [];
  for (const ide of [".antigravity-ide", ".antigravity", ".vscode", ".vscode-insiders", ".cursor", ".windsurf"]) {
    const dir = path.join(home, ide, "extensions");
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const version = name.match(/^anthropic\.claude-code-(\d+\.\d+\.\d+)/)?.[1];
      if (!version || compareVersions(version, CLAUDE_USAGE_MIN_VERSION) < 0) continue;
      const bin = path.join(dir, name, "resources", "native-binary", exe);
      if (fs.existsSync(bin)) found.push({ version, bin });
    }
  }
  if (found.length > 0) {
    found.sort((a, b) => compareVersions(b.version, a.version));
    return found[0].bin;
  }

  const terminalBin = path.join(home, ".local", "bin", exe);
  if (!fs.existsSync(terminalBin)) return null;
  try {
    const out = execFileSync(terminalBin, ["--version"], { encoding: "utf8", timeout: 3000, windowsHide: true });
    const version = out.match(/\d+\.\d+\.\d+/)?.[0];
    return version && compareVersions(version, CLAUDE_USAGE_MIN_VERSION) >= 0 ? terminalBin : null;
  } catch {
    return null;
  }
}

/**
 * Parse the output of the documented `/usage` prompt: an assistant message with `usage_report`
 * (Agent SDK `SDKUsageReport`, marked experimental, so every field is checked).
 */
export function parseClaudeUsageReport(rawText) {
  for (const line of String(rawText || "").split(/\r?\n/)) {
    if (!line.includes('"usage_report"')) continue;
    let limits;
    try {
      limits = JSON.parse(line)?.usage_report?.rate_limits?.limits;
    } catch {
      continue;
    }
    if (!Array.isArray(limits)) continue;

    const quotas = [];
    for (const row of limits) {
      if (!row || typeof row.percent !== "number") continue;
      const kind = String(row.kind || "");
      const scope = row.scope?.model?.display_name || row.scope?.surface?.display_name || "";
      const base =
        kind === "session"
          ? "5h limit"
          : kind.startsWith("weekly")
            ? "7d limit"
            : kind.replace(/_/g, " ") || "Usage limit";
      const q = normalizeQuota({
        label: scope ? `${base} (${scope})` : base,
        used_percent: row.percent,
        resets_at: row.resets_at,
      });
      if (q) quotas.push(q);
    }
    if (quotas.length > 0) {
      return { updated_at: new Date().toISOString(), source: "claude_usage_command", quotas };
    }
  }
  return null;
}

/** Store a `/usage` reading and keep the context data that the status line wrote. */
function storeClaudeUsageReport(cachePath, report) {
  if (!report) return;
  writeJsonAtomic(cachePath, {
    ...(readJsonFile(cachePath) || {}),
    quotas: report.quotas,
    quotas_updated_at: report.updated_at,
    quotas_source: report.source,
  });
}

function refreshClaudeUsage(claudeBin, dataDir, { sync, forceRefresh, ttlMs }) {
  const cachePath = path.join(dataDir, "claude-usage.json");
  const attemptPath = path.join(dataDir, "claude-usage-check.json");
  const cached = readJsonFile(cachePath);
  const lastReading = cached?.quotas?.length > 0 ? pastMs(cached.quotas_updated_at || cached.updated_at) : 0;
  // The attempt file is shared by all bridge processes, so a failing lookup is not repeated by each.
  const lastAttempt = pastMs(readJsonFile(attemptPath)?.attempted_at);
  const now = Date.now();
  const due = forceRefresh
    ? now - lastAttempt >= CLAUDE_USAGE_FORCE_GAP_MS
    : now - Math.max(lastReading, lastAttempt) >= ttlMs;
  if (!due || claudeRefreshInFlight) return;
  const resolvedBin = claudeBin !== undefined ? claudeBin : findClaudeBinary();
  if (!resolvedBin) return;
  writeJsonAtomic(attemptPath, { attempted_at: new Date(now).toISOString() });

  const [file, ...prefix] = [].concat(resolvedBin);
  const args = [...prefix, ...CLAUDE_USAGE_ARGS];
  const options = { encoding: "utf8", timeout: CLAUDE_USAGE_TIMEOUT_MS, windowsHide: true, cwd: __dirname };
  if (sync) {
    try {
      const out = execFileSync(file, args, { ...options, stdio: ["ignore", "pipe", "ignore"] });
      storeClaudeUsageReport(cachePath, parseClaudeUsageReport(out));
    } catch {
      // non-fatal: keep the last reading
    }
    return;
  }
  claudeRefreshInFlight = true;
  try {
    const child = execFile(file, args, options, (err, stdout) => {
      claudeRefreshInFlight = false;
      if (!err) storeClaudeUsageReport(cachePath, parseClaudeUsageReport(stdout));
    });
    child.stdin?.end();
    child.unref?.();
  } catch {
    claudeRefreshInFlight = false;
  }
}

export function collectCodexUsage({ codexDir = path.join(os.homedir(), ".codex") } = {}) {
  const sessionsDir = path.join(codexDir, "sessions");
  const files = collectRecentFiles(sessionsDir, { ext: ".jsonl", maxDepth: 4, maxFiles: 8 });
  if (files.length === 0) {
    return {
      agent_id: "codex",
      label: "Codex",
      source: "none",
      available: false,
    };
  }

  let latestTokenCount = null;
  let latestTimestamp = null;
  let latestModel = "";

  for (const f of files) {
    const tail = readTailText(f.path);
    if (!tail) continue;
    const lines = tail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (!latestModel && line.includes('"model"')) {
        try {
          const obj = JSON.parse(line);
          const candidate = obj?.payload?.model || obj?.model;
          if (typeof candidate === "string" && candidate) latestModel = candidate;
        } catch {
          // ignore malformed line
        }
      }
      if (!latestTokenCount && line.includes('"token_count"')) {
        try {
          const obj = JSON.parse(line);
          if (obj?.payload?.type === "token_count" && (obj.payload.info || obj.payload.rate_limits)) {
            latestTokenCount = obj.payload;
            latestTimestamp = obj.timestamp || new Date(f.mtimeMs).toISOString();
            break;
          }
        } catch {
          // ignore malformed line
        }
      }
    }
    if (latestTokenCount) break;
  }

  if (!latestTokenCount) {
    return {
      agent_id: "codex",
      label: "Codex",
      source: "local_log",
      available: false,
    };
  }

  const info = latestTokenCount.info || {};
  const lastUsage = info.last_token_usage || {};
  const totalUsage = info.total_token_usage || {};
  const rl = latestTokenCount.rate_limits || {};

  const contextLimit = Number(info.model_context_window || 0) || null;
  const contextUsed = Number(lastUsage.total_tokens || lastUsage.input_tokens || 0);
  const contextPercent =
    contextLimit && contextUsed >= 0
      ? Math.min(100, Math.round((contextUsed / contextLimit) * 1000) / 10)
      : null;

  const quotas = [];
  if (rl.primary && typeof rl.primary.used_percent === "number") {
    const mins = Number(rl.primary.window_minutes || 300);
    const label = mins >= 1440 ? `${Math.round(mins / 1440)}d limit` : `${Math.round(mins / 60)}h limit`;
    const q = normalizeQuota({
      label,
      used_percent: rl.primary.used_percent,
      resets_at: rl.primary.resets_at ? new Date(Number(rl.primary.resets_at) * 1000).toISOString() : null,
    });
    if (q) quotas.push(q);
  }
  if (rl.secondary && typeof rl.secondary.used_percent === "number") {
    const mins = Number(rl.secondary.window_minutes || 10080);
    const label = mins >= 1440 ? `${Math.round(mins / 1440)}d limit` : `${Math.round(mins / 60)}h limit`;
    const q = normalizeQuota({
      label,
      used_percent: rl.secondary.used_percent,
      resets_at: rl.secondary.resets_at ? new Date(Number(rl.secondary.resets_at) * 1000).toISOString() : null,
    });
    if (q) quotas.push(q);
  }

  return {
    agent_id: "codex",
    label: "Codex",
    source: "local_log",
    available: true,
    model: latestModel || rl.limit_name || "codex",
    plan: rl.plan_type || "",
    context_used: contextUsed,
    context_limit: contextLimit,
    context_percent: contextPercent,
    session_total_tokens: Number(totalUsage.total_tokens || 0),
    session_cached_tokens: Number(totalUsage.cached_input_tokens || 0),
    session_output_tokens: Number(totalUsage.output_tokens || 0),
    ...quotaFields(quotas, latestTimestamp, "local_log"),
    updated_at: latestTimestamp,
  };
}

export function collectClaudeUsage({
  claudeDir = path.join(os.homedir(), ".claude"),
  dataDir = BRIDGE_DATA_DIR,
  claudeBin = undefined, // path, or [program, ...leading arguments]
  skipLiveCli = process.env.BRIDGE_SKIP_LIVE_CLI === "1",
  allowSyncCli = false,
  forceRefresh = false,
  claudeTtlMs = CLAUDE_USAGE_TTL_MS,
} = {}) {
  if (!skipLiveCli) {
    refreshClaudeUsage(claudeBin, dataDir, {
      sync: allowSyncCli || forceRefresh,
      forceRefresh,
      ttlMs: claudeTtlMs,
    });
  }

  // Limits come from `/usage` or the status line; context data only from the status line.
  const snapshot = readJsonFile(path.join(dataDir, "claude-usage.json"));
  const projectsDir = path.join(claudeDir, "projects");
  const files = collectRecentFiles(projectsDir, {
    ext: ".jsonl",
    maxDepth: 3,
    maxFiles: 15,
    maxAgeMs: SEVEN_DAYS_MS,
  });

  if (files.length === 0 && !snapshot) {
    return {
      agent_id: "claude",
      label: "Claude Code",
      source: "none",
      available: false,
    };
  }

  let latestModel = "";
  let latestContextUsed = 0;
  let latestTimestamp = null;
  let window5hTokens = 0;
  let window7dTokens = 0;
  let window5hOutput = 0;
  const now = Date.now();
  const seenIds = new Set();

  for (let idx = 0; idx < files.length; idx++) {
    const f = files[idx];
    const tail = readTailText(f.path, idx === 0 ? TAIL_BYTES * 2 : TAIL_BYTES);
    if (!tail) continue;
    const lines = tail.split(/\r?\n/);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.includes('"usage"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const msg = obj?.message;
      const u = msg?.usage;
      if (!u || typeof u !== "object") continue;

      const msgId = msg?.id || obj?.uuid || `${f.path}:${i}`;
      if (seenIds.has(msgId)) continue;
      seenIds.add(msgId);

      const inputTok = Number(u.input_tokens || 0);
      const cacheCreate = Number(u.cache_creation_input_tokens || 0);
      const cacheRead = Number(u.cache_read_input_tokens || 0);
      const outputTok = Number(u.output_tokens || 0);
      const ctxTok = inputTok + cacheCreate + cacheRead;
      const tsMs = obj.timestamp ? Date.parse(obj.timestamp) : f.mtimeMs;
      const validTs = Number.isFinite(tsMs) ? tsMs : f.mtimeMs;

      if (idx === 0 && !latestTimestamp && ctxTok > 0) {
        latestModel = msg.model || "";
        latestContextUsed = ctxTok;
        latestTimestamp = new Date(validTs).toISOString();
      }

      const ageMs = now - validTs;
      const turnBillable = inputTok + cacheCreate + outputTok;
      if (ageMs <= SEVEN_DAYS_MS) {
        window7dTokens += turnBillable;
      }
      if (ageMs <= FIVE_HOURS_MS) {
        window5hTokens += turnBillable;
        window5hOutput += outputTok;
      }
    }
  }

  if (!latestTimestamp && window7dTokens === 0 && !snapshot) {
    return {
      agent_id: "claude",
      label: "Claude Code",
      source: "local_log",
      available: false,
    };
  }

  let contextLimit = inferClaudeContextWindow(latestModel);
  let contextUsed = latestContextUsed;
  let contextPercent =
    contextLimit > 0
      ? Math.min(100, Math.round((contextUsed / contextLimit) * 1000) / 10)
      : null;
  let model = latestModel || "claude";
  let source = "local_log";
  let updatedAt = latestTimestamp || (files[0] ? new Date(files[0].mtimeMs).toISOString() : null);

  // A status line snapshot from an earlier terminal session must not hide a newer panel session.
  const snapshotMs = Date.parse(snapshot?.updated_at || "");
  if (Number.isFinite(snapshotMs) && !(Date.parse(latestTimestamp || "") > snapshotMs)) {
    if (snapshot.model) model = snapshot.model;
    if (Number(snapshot.context_limit) > 0) contextLimit = Number(snapshot.context_limit);
    // null means "not reported yet", as at the start of a session
    if (typeof snapshot.context_used === "number") contextUsed = snapshot.context_used;
    if (typeof snapshot.context_percent === "number") {
      contextPercent = Math.min(100, round1(snapshot.context_percent));
    }
    updatedAt = snapshot.updated_at;
    source = "claude_statusline";
  }

  return {
    agent_id: "claude",
    label: "Claude Code",
    source,
    available: true,
    model,
    plan: "",
    context_used: contextUsed,
    context_limit: contextLimit,
    context_percent: contextPercent,
    window_5h_tokens: window5hTokens,
    window_5h_output_tokens: window5hOutput,
    window_7d_tokens: window7dTokens,
    ...quotaFields(
      snapshot?.quotas,
      snapshot?.quotas_updated_at || snapshot?.updated_at,
      snapshot?.quotas_source || "claude_statusline"
    ),
    updated_at: updatedAt,
  };
}

export function collectGeminiUsage({
  geminiDir = path.join(os.homedir(), ".gemini", "antigravity", "brain"),
  dataDir = BRIDGE_DATA_DIR,
  agyBin = undefined,
  skipLiveCli = process.env.BRIDGE_SKIP_LIVE_CLI === "1",
  allowSyncCli = false,
  forceRefresh = false,
  cacheTtlMs = AGY_CACHE_TTL_MS,
} = {}) {
  const cachePath = path.join(dataDir, "gemini-usage.json");
  let reportedFile = readJsonFile(cachePath);

  if (!skipLiveCli) {
    const resolvedAgy = agyBin !== undefined ? agyBin : findAgyBinary();
    if (resolvedAgy) {
      const updatedMs = reportedFile?.updated_at ? Date.parse(reportedFile.updated_at) : 0;
      const isStale = !reportedFile || !Number.isFinite(updatedMs) || Date.now() - updatedMs >= cacheTtlMs;
      if (forceRefresh || (allowSyncCli && isStale)) {
        const fresh = refreshAgyUsageCacheSync(resolvedAgy, cachePath);
        if (fresh) reportedFile = fresh;
      } else if (isStale) {
        triggerAgyUsageRefreshAsync(resolvedAgy, cachePath);
      }
    }
  }

  const files = collectRecentFiles(geminiDir, {
    ext: ".jsonl",
    maxDepth: 4,
    maxFiles: 8,
    maxAgeMs: SEVEN_DAYS_MS,
  }).filter((f) => path.basename(f.path) === "transcript.jsonl");

  if (files.length === 0 && !reportedFile) {
    return {
      agent_id: "gemini",
      label: "Gemini (Antigravity)",
      source: "none",
      available: false,
    };
  }

  let estimatedTokens = 0;
  let turnCount = 0;
  let updatedAt = null;
  if (files.length > 0) {
    const newest = files[0];
    estimatedTokens = Math.round(newest.size / 4);
    updatedAt = new Date(newest.mtimeMs).toISOString();
    try {
      const tail = readTailText(newest.path, TAIL_BYTES);
      const lines = tail.split(/\r?\n/).filter((l) => l.trim().length > 0);
      turnCount = lines.length;
    } catch {
      // ignore
    }
  }

  const contextLimit = Number(reportedFile?.context_limit || 1_000_000);
  const contextUsed = Number.isFinite(Number(reportedFile?.context_used))
    ? Number(reportedFile.context_used)
    : estimatedTokens;
  const contextPercent = Math.min(100, Math.round((contextUsed / contextLimit) * 1000) / 10);

  return {
    agent_id: "gemini",
    label: "Gemini (Antigravity)",
    source: reportedFile ? (reportedFile.source || "agy_cli") : "local_transcript_est",
    available: true,
    model: reportedFile?.model || "gemini",
    plan: reportedFile?.plan || "",
    context_used: contextUsed,
    context_limit: contextLimit,
    context_percent: contextPercent,
    estimated: !Number.isFinite(Number(reportedFile?.context_used)),
    recent_entries: turnCount,
    ...quotaFields(reportedFile?.quotas, reportedFile?.updated_at, reportedFile?.source || "agy_cli"),
    updated_at: reportedFile?.updated_at || updatedAt,
  };
}

function mergeReportedUsage(localEntry, agentSessions = []) {
  const reported = agentSessions
    .filter((a) => a.agent_id === localEntry.agent_id && a.usage && Object.keys(a.usage).length > 0)
    .sort((a, b) => Date.parse(b.last_seen_at || 0) - Date.parse(a.last_seen_at || 0))[0]?.usage;

  if (!reported) return localEntry;

  const merged = { ...localEntry, available: true };
  if (reported.model) merged.model = reported.model;
  if (reported.plan) merged.plan = reported.plan;
  if (Number.isFinite(Number(reported.context_used))) {
    merged.context_used = Number(reported.context_used);
    merged.estimated = false;
  }
  if (Number.isFinite(Number(reported.context_limit)) && Number(reported.context_limit) > 0) {
    merged.context_limit = Number(reported.context_limit);
  }
  if (merged.context_limit > 0 && Number.isFinite(merged.context_used)) {
    merged.context_percent = Math.min(
      100,
      Math.round((merged.context_used / merged.context_limit) * 1000) / 10
    );
  }
  // Self-reported limits carry no time of their own, so they only fill in for a missing reading.
  if (!localEntry.quotas?.length) {
    const reportedQuotas =
      Array.isArray(reported.quotas) && reported.quotas.length > 0
        ? reported.quotas
        : [{
            label: reported.quota_label,
            used_percent: reported.quota_used_percent,
            resets_at: reported.quota_resets_at,
          }];
    Object.assign(merged, quotaFields(reportedQuotas, reported.updated_at, "agent_reported"));
  }
  merged.source = localEntry.source === "none" ? "agent_reported" : `${localEntry.source}+reported`;
  return merged;
}

export function collectAllUsage(agentSessions = [], options = {}) {
  const claude = mergeReportedUsage(collectClaudeUsage(options), agentSessions);
  const codex = mergeReportedUsage(collectCodexUsage(options), agentSessions);
  const gemini = mergeReportedUsage(collectGeminiUsage(options), agentSessions);
  return {
    collected_at: new Date().toISOString(),
    tools: [claude, codex, gemini],
  };
}
