import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TAIL_BYTES = 262_144; // 256 KB tail read keeps parsing < 5ms even on large transcripts
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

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
    quotas.push({
      label,
      used_percent: Math.round(rl.primary.used_percent * 10) / 10,
      resets_at: rl.primary.resets_at ? new Date(Number(rl.primary.resets_at) * 1000).toISOString() : null,
    });
  }
  if (rl.secondary && typeof rl.secondary.used_percent === "number") {
    const mins = Number(rl.secondary.window_minutes || 10080);
    const label = mins >= 1440 ? `${Math.round(mins / 1440)}d limit` : `${Math.round(mins / 60)}h limit`;
    quotas.push({
      label,
      used_percent: Math.round(rl.secondary.used_percent * 10) / 10,
      resets_at: rl.secondary.resets_at ? new Date(Number(rl.secondary.resets_at) * 1000).toISOString() : null,
    });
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
    quotas,
    updated_at: latestTimestamp,
  };
}

export function collectClaudeUsage({ claudeDir = path.join(os.homedir(), ".claude") } = {}) {
  const projectsDir = path.join(claudeDir, "projects");
  const files = collectRecentFiles(projectsDir, {
    ext: ".jsonl",
    maxDepth: 3,
    maxFiles: 15,
    maxAgeMs: SEVEN_DAYS_MS,
  });

  if (files.length === 0) {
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

  if (!latestTimestamp && window7dTokens === 0) {
    return {
      agent_id: "claude",
      label: "Claude Code",
      source: "local_log",
      available: false,
    };
  }

  const contextLimit = inferClaudeContextWindow(latestModel);
  const contextPercent =
    contextLimit > 0
      ? Math.min(100, Math.round((latestContextUsed / contextLimit) * 1000) / 10)
      : null;

  return {
    agent_id: "claude",
    label: "Claude Code",
    source: "local_log",
    available: true,
    model: latestModel || "claude",
    plan: "",
    context_used: latestContextUsed,
    context_limit: contextLimit,
    context_percent: contextPercent,
    window_5h_tokens: window5hTokens,
    window_5h_output_tokens: window5hOutput,
    window_7d_tokens: window7dTokens,
    quotas: [],
    updated_at: latestTimestamp || new Date(files[0].mtimeMs).toISOString(),
  };
}

export function collectGeminiUsage({
  geminiDir = path.join(os.homedir(), ".gemini", "antigravity", "brain"),
} = {}) {
  const files = collectRecentFiles(geminiDir, {
    ext: ".jsonl",
    maxDepth: 4,
    maxFiles: 8,
    maxAgeMs: SEVEN_DAYS_MS,
  }).filter((f) => path.basename(f.path) === "transcript.jsonl");

  if (files.length === 0) {
    return {
      agent_id: "gemini",
      label: "Gemini (Antigravity)",
      source: "none",
      available: false,
    };
  }

  const newest = files[0];
  let estimatedTokens = Math.round(newest.size / 4);
  let turnCount = 0;
  try {
    const tail = readTailText(newest.path, TAIL_BYTES);
    const lines = tail.split(/\r?\n/).filter((l) => l.trim().length > 0);
    turnCount = lines.length;
  } catch {
    // ignore
  }

  const contextLimit = 1_000_000;
  const contextPercent = Math.min(100, Math.round((estimatedTokens / contextLimit) * 1000) / 10);

  return {
    agent_id: "gemini",
    label: "Gemini (Antigravity)",
    source: "local_transcript_est",
    available: true,
    model: "gemini",
    plan: "",
    context_used: estimatedTokens,
    context_limit: contextLimit,
    context_percent: contextPercent,
    estimated: true,
    recent_entries: turnCount,
    quotas: [],
    updated_at: new Date(newest.mtimeMs).toISOString(),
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
  if (Array.isArray(reported.quotas) && reported.quotas.length > 0) {
    merged.quotas = reported.quotas;
  } else if (Number.isFinite(Number(reported.quota_used_percent))) {
    merged.quotas = [
      {
        label: reported.quota_label || "Usage limit",
        used_percent: Math.round(Number(reported.quota_used_percent) * 10) / 10,
        resets_at: reported.quota_resets_at || null,
      },
    ];
  }
  merged.source = localEntry.source === "none" ? "agent_reported" : `${localEntry.source}+reported`;
  return merged;
}

export function collectAllUsage(agentSessions = [], dirs = {}) {
  const claude = mergeReportedUsage(collectClaudeUsage(dirs), agentSessions);
  const codex = mergeReportedUsage(collectCodexUsage(dirs), agentSessions);
  const gemini = mergeReportedUsage(collectGeminiUsage(dirs), agentSessions);
  return {
    collected_at: new Date().toISOString(),
    tools: [claude, codex, gemini],
  };
}
