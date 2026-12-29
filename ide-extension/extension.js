"use strict";

const vscode = require("vscode");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");

const POINTER_FILE = path.join(os.homedir(), ".agent-bridge.json");

function readPointerFile() {
  try {
    if (!fs.existsSync(POINTER_FILE)) return {};
    return JSON.parse(fs.readFileSync(POINTER_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function getConfig() {
  const cfg = vscode.workspace.getConfiguration("agentBridge");
  const pointer = readPointerFile();
  const configuredDir = String(cfg.get("bridgeDir", "") || "").trim();
  const bridgeDir =
    configuredDir ||
    pointer.bridgeDir ||
    path.join(os.homedir(), "mcp-bridge");
  const nodePath =
    pointer.nodePath && fs.existsSync(pointer.nodePath)
      ? pointer.nodePath
      : "node";
  return {
    autoOpenMode: cfg.get("autoOpenMode", "dashboard"),
    bridgeDir,
    nodePath,
  };
}

function getLiveStatePath() {
  return path.join(getConfig().bridgeDir, "data", "live-state.json");
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return raw.trim() ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function liveQuotas(quotas) {
  return Array.isArray(quotas)
    ? quotas.filter((q) => q && !(q.resets_at && Date.parse(q.resets_at) <= Date.now()))
    : [];
}

function enrichUsageFromCaches(state) {
  if (!state || typeof state !== "object") return state;
  const dataDir = path.join(getConfig().bridgeDir, "data");
  const tools = Array.isArray(state.usage?.tools) ? state.usage.tools : null;
  if (!tools) return state;

  const caches = [
    { agentId: "gemini", file: path.join(dataDir, "gemini-usage.json") },
    { agentId: "claude", file: path.join(dataDir, "claude-usage.json") },
    { agentId: "codex", file: path.join(dataDir, "codex-usage.json") },
  ];

  for (const { agentId, file } of caches) {
    const cached = readJsonSafe(file);
    if (!cached) continue;
    const entry = tools.find((t) => t && t.agent_id === agentId);
    if (!entry) continue;
    const cachedQuotas = liveQuotas(cached.quotas);
    const cachedAt = cached.quotas_updated_at || cached.updated_at || null;
    const cachedSource =
      cached.quotas_source || cached.source ||
      { claude: "claude_statusline", codex: "codex_app_server", gemini: "agy_cli" }[agentId];
    // Undated limits can come from a bridge process that still runs an older version
    if ((liveQuotas(entry.quotas).length === 0 || !entry.quotas_updated_at) && cachedQuotas.length > 0) {
      entry.available = true;
      entry.quotas = cachedQuotas;
      entry.quotas_updated_at = cachedAt;
      entry.quotas_source = cachedSource;
      if (cached.model && (!entry.model || entry.model === "gemini" || entry.model === "claude")) {
        entry.model = cached.model;
      }
      if (cached.updated_at) entry.updated_at = cached.updated_at;
      if (cached.source && agentId !== "codex") entry.source = cached.source;
    }
    if (agentId === "claude" && Number(cached.context_used) > 0 && !entry.context_used) {
      entry.context_used = Number(cached.context_used);
      if (Number.isFinite(Number(cached.context_limit))) entry.context_limit = Number(cached.context_limit);
      if (Number.isFinite(Number(cached.context_percent))) entry.context_percent = Number(cached.context_percent);
    }
  }
  return state;
}

function readLiveState() {
  const filePath = getLiveStatePath();
  const state = readJsonSafe(filePath);
  return enrichUsageFromCaches(state);
}

function runBridgeCtl(args) {
  return new Promise((resolve) => {
    const { bridgeDir, nodePath } = getConfig();
    const ctlPath = path.join(bridgeDir, "ctl.mjs");
    execFile(
      nodePath,
      ["--no-warnings", ctlPath, ...args],
      { windowsHide: true, timeout: 20000 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: stdout || "", stderr: stderr || (err ? err.message : "") });
      }
    );
  });
}

function getNonce() {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 24; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

function buildWebviewHtml(webview) {
  const nonce = getNonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Agent Bridge</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --panel: var(--vscode-sideBar-background, #252526);
      --card: var(--vscode-editorWidget-background, #2a2d2e);
      --border: var(--vscode-panel-border, rgba(255,255,255,0.12));
      --fg: var(--vscode-foreground, #cccccc);
      --muted: var(--vscode-descriptionForeground, #9aa0a6);
      --btn-bg: var(--vscode-button-secondaryBackground, #3a3d41);
      --btn-fg: var(--vscode-button-secondaryForeground, #ffffff);
      --btn-hover: var(--vscode-button-secondaryHoverBackground, #45494e);
      --danger: #ef4444;
      --claude: #e07a5f;
      --gemini: #60a5fa;
      --codex: #34d399;
      --accent: #a78bfa;
      --mono: var(--vscode-editor-font-family, Consolas, 'Courier New', monospace);
      --sans: var(--vscode-font-family, 'Segoe UI', system-ui, sans-serif);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 16px 20px 28px;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.45;
    }

    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-radius: 10px;
      background: var(--panel);
      border: 1px solid var(--border);
      margin-bottom: 14px;
    }

    .header-left {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 220px;
    }

    .title-row {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .title {
      font-size: 15px;
      font-weight: 650;
      letter-spacing: 0.2px;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.6px;
      padding: 2px 9px;
      border-radius: 999px;
      border: 1px solid transparent;
    }

    .status-pill.active {
      background: rgba(52, 211, 153, 0.14);
      color: #34d399;
      border-color: rgba(52, 211, 153, 0.35);
    }

    .status-pill.inactive {
      background: rgba(148, 163, 184, 0.14);
      color: var(--muted);
      border-color: var(--border);
    }

    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }

    .status-pill.active .dot {
      animation: pulse 1.8s infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.82); }
    }

    .meta-line {
      font-size: 12px;
      color: var(--muted);
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }

    .actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    button {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--btn-bg);
      color: var(--btn-fg);
      border-radius: 6px;
      padding: 5px 11px;
      font-size: 12px;
      font-family: var(--sans);
      cursor: pointer;
      transition: background 0.12s ease, border-color 0.12s ease;
    }

    button:hover { background: var(--btn-hover); }

    button.danger {
      background: rgba(239, 68, 68, 0.15);
      border-color: rgba(239, 68, 68, 0.4);
      color: #f87171;
    }

    button.danger:hover {
      background: rgba(239, 68, 68, 0.28);
    }

    .section-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.8px;
      color: var(--muted);
      margin: 0 0 8px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .agents-row {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
      margin-bottom: 14px;
    }

    .agent-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .agent-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .agent-badge {
      font-weight: 700;
      font-size: 12px;
      padding: 2px 8px;
      border-radius: 999px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .agent-claude { background: rgba(224,122,95,0.18); color: var(--claude); border: 1px solid rgba(224,122,95,0.35); }
    .agent-gemini { background: rgba(96,165,250,0.18); color: var(--gemini); border: 1px solid rgba(96,165,250,0.35); }
    .agent-codex  { background: rgba(52,211,153,0.18); color: var(--codex);  border: 1px solid rgba(52,211,153,0.35); }
    .agent-other  { background: rgba(167,139,250,0.18); color: var(--accent); border: 1px solid rgba(167,139,250,0.35); }

    .state-tag {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }

    .state-tag.listening { color: #38bdf8; }
    .state-tag.busy { color: #fbbf24; }
    .state-tag.online { color: #34d399; }

    .grid-main {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(360px, 1fr));
      gap: 14px;
      margin-bottom: 14px;
    }

    .panel-box {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      min-height: 220px;
      max-height: 460px;
    }

    .scroll-area {
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding-right: 4px;
    }

    .task-card > details { display: inline-block; margin-right: 14px; }
    .task-card > details[open] { display: block; margin-right: 0; }

    .task-card, .msg-card, .kv-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
    }

    .task-top, .msg-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      margin-bottom: 4px;
    }

    .task-title {
      font-weight: 600;
      font-size: 13px;
    }

    .pill {
      font-size: 10.5px;
      font-weight: 600;
      padding: 1px 7px;
      border-radius: 999px;
      font-family: var(--mono);
      border: 1px solid var(--border);
    }

    .st-pending     { color: #94a3b8; border-color: rgba(148,163,184,0.35); }
    .st-in_progress { color: #fbbf24; border-color: rgba(251,191,36,0.4); background: rgba(251,191,36,0.1); }
    .st-review      { color: #c084fc; border-color: rgba(192,132,252,0.4); background: rgba(192,132,252,0.1); }
    .st-completed   { color: #34d399; border-color: rgba(52,211,153,0.4); background: rgba(52,211,153,0.1); }
    .st-blocked, .st-failed { color: #f87171; border-color: rgba(248,113,113,0.4); background: rgba(248,113,113,0.1); }
    .st-cancelled   { color: #64748b; }

    .small-muted {
      font-size: 11.5px;
      color: var(--muted);
    }

    .mono { font-family: var(--mono); font-size: 11.5px; }

    .body-text {
      white-space: pre-wrap;
      word-break: break-word;
      margin-top: 4px;
      font-size: 12.5px;
    }

    details {
      margin-top: 6px;
    }

    summary {
      cursor: pointer;
      color: var(--muted);
      font-size: 11.5px;
      user-select: none;
    }

    .grid-bottom {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
      gap: 14px;
    }

    .empty {
      color: var(--muted);
      font-style: italic;
      padding: 12px 4px;
      font-size: 12px;
    }

    .alerts-strip {
      display: flex;
      flex-direction: column;
      gap: 6px;
      margin-bottom: 12px;
    }

    .alert-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 12px;
      border: 1px solid rgba(251, 191, 36, 0.45);
      background: rgba(251, 191, 36, 0.1);
      color: #fde68a;
    }

    .alert-bar.review {
      border-color: rgba(192, 132, 252, 0.45);
      background: rgba(192, 132, 252, 0.12);
      color: #e9d5ff;
    }

    .policy-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: 8px;
      background: var(--panel);
      border: 1px solid var(--border);
      margin-bottom: 12px;
      font-size: 11.5px;
    }

    /* Claude on the left, Codex in the middle, Gemini on the right, in every row */
    .lanes {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 10px;
      margin-bottom: 16px;
      align-items: start;
    }
    .usage-grid.lanes { align-items: stretch; }
    .lane { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
    .lane-claude { grid-column: 1; }
    .lane-codex { grid-column: 2; }
    .lane-gemini { grid-column: 3; }
    .lane-other { grid-column: 1 / -1; }
    .lanes > .empty { grid-column: 1 / -1; }
    @media (max-width: 720px) {
      .lanes { grid-template-columns: minmax(0, 1fr); }
      .lanes > * { grid-column: 1 !important; }
    }

    .link { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; white-space: nowrap; color: var(--muted); }
    .link .dot { background: transparent; border: 1.5px solid currentColor; }
    .link.on { color: #34d399; }
    .link.on .dot { background: currentColor; }
    .link.callable { color: #38bdf8; }

    .worker-card { border-left: 3px solid #fbbf24; }
    .worker-title { font-weight: 600; overflow-wrap: anywhere; }
    .worker-now { display: flex; gap: 7px; align-items: baseline; font-size: 12px; overflow-wrap: anywhere; }
    .worker-now .dot { flex: none; color: #fbbf24; animation: pulse 1.8s infinite; }
    .steps { margin: 4px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 3px; }
    .steps li { display: flex; gap: 8px; font-size: 11.5px; color: var(--muted); overflow-wrap: anywhere; }
    .steps .mono { flex: none; opacity: 0.75; }
    .worker-foot { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .group-title { font-size: 11px; font-weight: 600; color: var(--muted); padding: 2px 0; }
    .overtime-bar { border-color: rgba(167, 139, 250, 0.45); }
    @media (prefers-reduced-motion: reduce) { .dot { animation: none !important; } }

    .usage-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .meter-block {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }

    .meter-label {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      color: var(--muted);
    }

    .meter-label span:first-child { flex: none; }
    .meter-label span:last-child { text-align: right; }

    .meter-track {
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      overflow: hidden;
    }

    .meter-fill {
      height: 100%;
      border-radius: 999px;
      background: #34d399;
      transition: width 0.2s ease;
    }

    .meter-fill.warn { background: #fbbf24; }
    .meter-fill.crit { background: #f87171; }

    button.approve {
      background: rgba(52, 211, 153, 0.16);
      border-color: rgba(52, 211, 153, 0.45);
      color: #34d399;
      padding: 3px 9px;
      font-size: 11.5px;
      font-weight: 600;
    }

    button.approve:hover {
      background: rgba(52, 211, 153, 0.28);
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <div class="title-row">
        <span class="title">Agent Bridge</span>
        <span id="sessionPill" class="status-pill inactive"><span class="dot"></span><span id="sessionLabel">Dormant</span></span>
      </div>
      <div id="sessionMeta" class="meta-line">Waiting for an on-demand bridge session...</div>
    </div>
    <div class="actions">
      <button id="btnRefresh" title="Sync from SQLite & local AI usage logs">Refresh</button>
      <button id="btnTerminal" title="Open live CLI monitor in an editor terminal tab">Terminal Tab</button>
      <button id="btnClear" title="Forget the tasks, messages and shared memory of this project. Other projects keep theirs.">Clear Project</button>
      <button id="btnStop" class="danger" title="Stop active session and halt listening peers">Stop Session</button>
    </div>
  </div>

  <div id="alertsStrip" class="alerts-strip" style="display:none;"></div>
  <div id="overtimeBar" class="policy-bar overtime-bar" style="display:none;"></div>
  <div id="policyBar" class="policy-bar" style="display:none;"></div>

  <div class="section-title"><span>AI Usage &amp; Context Windows</span><span id="usageUpdated" class="mono"></span></div>
  <div id="usageRow" class="usage-grid lanes"></div>

  <div class="section-title"><span>Agents in This Session</span><span id="updatedAt" class="mono"></span></div>
  <div id="agentsRow" class="lanes"></div>

  <div class="section-title"><span>Working in the Background</span><span id="workerCount" class="mono"></span></div>
  <div id="workersRow" class="lanes"></div>

  <div class="grid-main">
    <div class="panel-box">
      <div class="section-title"><span>Delegated Tasks</span><span id="taskCount" class="mono">0</span></div>
      <div id="tasksList" class="scroll-area"></div>
    </div>
    <div class="panel-box">
      <div class="section-title"><span>Live Messages</span><span id="msgCount" class="mono">0</span></div>
      <div id="msgsList" class="scroll-area"></div>
    </div>
  </div>

  <div class="grid-bottom">
    <div class="panel-box" style="min-height:130px; max-height:240px;">
      <div class="section-title"><span>Active File Locks</span><span id="lockCount" class="mono">0</span></div>
      <div id="locksList" class="scroll-area"></div>
    </div>
    <div class="panel-box" style="min-height:130px; max-height:240px;">
      <div class="section-title"><span>Shared Blackboard Memory</span><span id="memCount" class="mono">0</span></div>
      <div id="memList" class="scroll-area"></div>
    </div>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function agentClass(id) {
      const n = String(id || "").toLowerCase();
      if (n === "claude") return "agent-claude";
      if (n === "gemini") return "agent-gemini";
      if (n === "codex") return "agent-codex";
      return "agent-other";
    }

    // The bridge says how far the PC's clock is from UTC: the editor may not know the newest rule for it
    let clockShift = 0;
    function onClock(time) {
      return new Date(new Date(time).getTime() + clockShift);
    }

    function fmtTime(iso) {
      if (!iso) return "";
      try { return onClock(iso).toLocaleTimeString(); } catch { return iso; }
    }

    function fmtReset(iso) {
      if (!iso) return "";
      try {
        const d = onClock(iso);
        const diffMs = new Date(iso).getTime() - Date.now();
        if (diffMs > 20 * 3600 * 1000) {
          return d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " +
            d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        }
        return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
      } catch {
        return iso;
      }
    }

    function fmtTokens(n) {
      const v = Number(n || 0);
      if (!Number.isFinite(v)) return "0";
      if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + "M";
      if (v >= 1_000) return (v / 1_000).toFixed(1) + "k";
      return String(Math.round(v));
    }

    function meterClass(pct) {
      const v = Number(pct || 0);
      if (v >= 85) return "crit";
      if (v >= 60) return "warn";
      return "";
    }

    function renderMeter(label, rightText, pct) {
      const clamped = Math.max(0, Math.min(100, Number(pct || 0)));
      return '<div class="meter-block">' +
        '<div class="meter-label"><span>' + esc(label) + '</span><span class="mono">' + esc(rightText) + '</span></div>' +
        '<div class="meter-track"><div class="meter-fill ' + meterClass(clamped) + '" style="width:' + clamped.toFixed(1) + '%;"></div></div>' +
      '</div>';
    }

    function fmtAge(iso) {
      const mins = Math.floor((Date.now() - Date.parse(iso)) / 60000);
      if (mins < 1) return "just now";
      if (mins < 60) return mins + "m ago";
      if (mins < 48 * 60) return Math.floor(mins / 60) + "h ago";
      return Math.floor(mins / 1440) + "d ago";
    }

    const QUOTA_SOURCES = {
      claude_usage_command: "from Claude Code /usage",
      claude_statusline: "from CLI statusLine",
      codex_app_server: "from Codex itself",
      agy_cli: "from agy usage",
      local_log: "from session log",
      agent_reported: "reported by agent",
    };

    // When and where the limits below were read, e.g. "Limits updated 2m ago · 4:10 PM · from CLI statusLine"
    function renderFreshness(u) {
      const source = QUOTA_SOURCES[u.quotas_source] || "";
      const readAt = Date.parse(u.quotas_updated_at || "");
      const parts = [];
      if (Number.isFinite(readAt)) {
        const clock = onClock(readAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        parts.push("Limits updated " + fmtAge(u.quotas_updated_at), clock);
      } else {
        parts.push("Limits read at an unknown time");
      }
      if (source) parts.push(source);
      if (Date.now() - readAt > 30 * 60000) parts.push("may be out of date");
      return '<div class="small-muted">' + esc(parts.join(" · ")) + '</div>';
    }

    let lastUsage = null;
    let lastState = null;
    const ORDER = ["claude", "codex", "gemini"];
    const place = (id) => (ORDER.indexOf(id) + 1 || 9);
    const lane = (id) => "lane-" + (ORDER.includes(id) ? id : "other");
    const NAMES = { claude: "Claude", codex: "Codex", gemini: "Gemini", bridge: "Bridge", user: "You" };
    const nameOf = (id) => NAMES[id] || id;

    // Changes only what is different, so that open details and the place in a list stay
    const drawn = {};
    function put(id, html) {
      if (drawn[id] === html) return;
      drawn[id] = html;
      const el = document.getElementById(id);
      const open = el.querySelectorAll ? [...el.querySelectorAll("details[open][data-key]")].map((d) => d.getAttribute("data-key")) : [];
      const top = el.scrollTop;
      el.innerHTML = html;
      if (open.length > 0) {
        for (const d of el.querySelectorAll("details[data-key]")) d.open = open.includes(d.getAttribute("data-key"));
      }
      if (top) el.scrollTop = top;
    }

    function fmtSpan(ms) {
      const min = Math.floor(Math.max(0, ms) / 60000);
      if (min < 1) return Math.floor(Math.max(0, ms) / 1000) + " s";
      return min < 60 ? min + " min" : Math.floor(min / 60) + " h " + (min % 60) + " min";
    }

    // Whether an agent can be reached at all
    function renderLink(id) {
      const c = ((lastState && lastState.connections) || {})[id];
      if (!c) return "";
      const [cls, text, tip] = c.connected > 0
        ? ["on", "Connected", "Its program is open and has the bridge"]
        : c.callable
          ? ["callable", "Can be called", "Its window isn't open, but it can work in the background"]
          : ["", "Not available", "Neither its window nor its command line program was found"];
      return '<span class="link ' + cls + '" title="' + esc(tip) + '"><span class="dot"></span>' + text + '</span>';
    }

    function renderOvertime(ot) {
      const bar = document.getElementById("overtimeBar");
      const on = Boolean(ot && ot.active);
      bar.style.display = on ? "flex" : "none";
      const last = on && ot.log && ot.log.length ? ot.log[ot.log.length - 1] : null;
      put("overtimeBar", !on ? "" :
        '<strong>Overtime</strong><span class="pill">' + esc(nameOf(ot.lead)) + ' leads</span>' +
        '<span class="pill">until ' + esc(fmtReset(ot.until)) + '</span>' +
        (ot.next_wake ? '<span class="pill">next wake-up ' + esc(fmtReset(ot.next_wake)) + '</span>' : '') +
        (last ? '<span class="small-muted">' + esc(fmtTime(last.at) + " · " + last.text) + '</span>' : ''));
    }

    const PRESENCE = {
      working: ["busy", "working"], listening: ["listening", "listening"], active: ["online", "active now"],
      open: ["", "connected, not listening"], offline: ["", "offline"], background: ["", "in the background"],
    };

    // Only who took part in this session
    function renderAgents(agents) {
      put("agentsRow", agents.length === 0
        ? '<div class="empty">Nobody has used the bridge in this session yet.</div>'
        : agents.map((a) => {
          const runs = a.runs || { all: 0, live: 0 };
          let [cls, text] = PRESENCE[a.presence] || ["online", a.presence || a.status];
          if (a.presence === "background" && !runs.live) text = "done";
          if (runs.live && a.presence !== "working") {
            cls = "busy";
            if (a.presence === "offline") text = "in the background";
          }
          const facts = [];
          if (a.role) facts.push(a.role);
          if (a.last_call_at && a.presence !== "listening") facts.push("last used the bridge " + fmtAge(a.last_call_at));
          if (runs.all > 0) facts.push(runs.all + (runs.all === 1 ? " background run" : " background runs") + (runs.live ? ", " + runs.live + " now" : ""));
          return '<div class="agent-card ' + lane(a.agent_id) + '">' +
            '<div class="agent-head">' +
              '<span class="agent-badge ' + agentClass(a.agent_id) + '">' + esc(nameOf(a.agent_id)) + '</span>' +
              '<span class="state-tag ' + cls + '">' + esc(text) + (a.current_task_id ? ' · #' + a.current_task_id : '') + '</span>' +
            '</div>' +
            (a.progress_note ? '<div>' + esc(a.progress_note) + '</div>' : '') +
            (facts.length ? '<div class="small-muted">' + esc(facts.join(" · ")) + '</div>' : '') +
          '</div>';
        }).join(""));
    }

    // Only what runs now. How the others ended is in their tasks.
    function renderWorkers(all) {
      const live = all.filter((w) => ["starting", "running", "stopping"].includes(w.status));
      document.getElementById("workerCount").textContent = live.length > 0 ? live.length + " running" : "";
      const list = (steps) => '<ul class="steps">' +
        steps.map((s) => '<li><span class="mono">' + esc(fmtTime(s.at)) + '</span><span>' + esc(s.text) + '</span></li>').join("") + '</ul>';
      const card = (w) => {
        const past = Date.now() - Date.parse(w.started_at);
        const act = w.activity || {};
        const steps = act.steps || [];
        const now = w.status === "stopping" ? "Is being stopped" : steps.length ? steps[steps.length - 1].text : "Is starting";
        const part = Math.max(0, Math.min(100, (past / 60000 / (w.minutes || 20)) * 100));
        return '<div class="agent-card worker-card">' +
          '<div class="agent-head">' +
            '<span class="agent-badge ' + agentClass(w.agent_id) + '">' + esc(nameOf(w.agent_id)) + (w.lead ? ' · leads' : '') + '</span>' +
            '<span class="small-muted mono">' + esc(w.model || "own model") + '</span>' +
          '</div>' +
          '<div class="worker-title">#' + w.task_id + ' ' + esc(w.title || "") + '</div>' +
          (steps.length > 1 ? list(steps.slice(-4, -1)) : '') +
          '<div class="worker-now"><span class="dot"></span><span>' + esc(now) + '</span></div>' +
          '<div class="meter-track" title="Time used"><div class="meter-fill ' + meterClass(part) + '" style="width:' + part.toFixed(0) + '%;"></div></div>' +
          '<div class="worker-foot"><span class="small-muted">' + esc(fmtSpan(past)) + ' of ' + w.minutes + ' min · may ' + esc(w.access) + (w.created_by ? ' · for ' + esc(nameOf(w.created_by)) : '') + '</span>' +
            '<button class="danger" data-stop-worker="' + w.id + '"' + (w.status === "stopping" ? ' disabled' : '') + '>Stop</button></div>' +
          (steps.length > 4 ? '<details data-key="w' + w.id + '"><summary>Earlier steps (' + (act.count || steps.length) + ' so far)</summary>' + list(steps.slice(0, -4)) + '</details>' : '') +
        '</div>';
      };
      const ids = [...new Set(live.map((w) => w.agent_id))].sort((a, b) => place(a) - place(b));
      put("workersRow", live.length === 0
        ? '<div class="empty">Nobody works in the background right now. What is finished is under Delegated Tasks.</div>'
        : ids.map((id) => '<div class="lane ' + lane(id) + '">' + live.filter((w) => w.agent_id === id).map(card).join("") + '</div>').join(""));
    }

    const OPEN = ["review", "in_progress", "blocked", "pending"];
    function renderTasks(tasks) {
      const open = tasks.filter((t) => OPEN.includes(t.status)).sort((a, b) => OPEN.indexOf(a.status) - OPEN.indexOf(b.status) || a.id - b.id);
      const ended = tasks.filter((t) => !OPEN.includes(t.status)).sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0));
      document.getElementById("taskCount").textContent = open.length + " open · " + ended.length + " finished";
      const card = (t) => {
        const deps = (t.depends_on && t.depends_on.length) ? ('<span class="pill">after #' + t.depends_on.join(', #') + '</span>') : '';
        const waitDep = (t.status === "pending" && !t.ready) ? '<span class="pill st-blocked">waiting</span>' : '';
        const approveBtn = t.status === "review"
          ? '<button class="approve" data-approve="' + t.id + '">Approve</button>'
          : (["in_progress", "blocked"].includes(t.status) && t.claimed_by && t.claimed_by !== t.created_by)
            ? '<button data-take-back="' + t.id + '" title="Give it back to ' + esc(t.created_by) + ' and free its locks">Take back</button>'
            : '';
        const passed = (t.metadata && t.metadata.handovers) || [];
        const passedPill = passed.length > 0
          ? '<span class="pill" title="' + esc(passed.map((h) => (h.from || "nobody") + " → " + h.to + (h.notes ? ": " + h.notes : "")).join("\\n")) + '">handed over ' + passed.length + '×</span>'
          : '';
        const run = t.run;
        const runs = run && ["starting", "running", "stopping"].includes(run.status);
        const runHtml = !run ? '' : '<div class="small-muted">' +
          esc(runs ? "Runs in the background now" : "In the background: " + run.status.replace("_", " ") + (run.took ? " after " + run.took : "")) +
          (run.model ? ' · ' + esc(run.model) : '') + '</div>' +
          (!runs && run.status !== "finished" && run.note ? '<div class="small-muted" title="' + esc(run.note) + '">' + esc(run.note.slice(0, 220)) + '</div>' : '');
        const resultHtml = t.result
          ? '<details data-key="r' + t.id + '"><summary>Result &amp; files</summary><div class="body-text">' + esc(t.result) + '</div>' +
            ((t.artifacts && t.artifacts.length) ? '<div class="small-muted mono" style="margin-top:4px;">Files: ' + esc(t.artifacts.join(', ')) + '</div>' : '') +
            '</details>'
          : '';
        const what = String(t.instructions || "");
        return '<div class="task-card">' +
          '<div class="task-top">' +
            '<span class="task-title">#' + t.id + ' ' + esc(t.title) + '</span>' +
            '<div style="display:flex;gap:6px;align-items:center;">' + approveBtn + '<span class="pill st-' + esc(t.status) + '">' + esc(t.status.replace("_", " ")) + '</span></div>' +
          '</div>' +
          '<div class="small-muted" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
            '<span class="agent-badge ' + agentClass(t.created_by) + '" style="padding:0 6px;font-size:11px;">' + esc(nameOf(t.created_by)) + '</span>' +
            '<span>→</span>' +
            '<span class="agent-badge ' + agentClass(t.claimed_by || t.assigned_to) + '" style="padding:0 6px;font-size:11px;">' + esc(nameOf(t.claimed_by || t.assigned_to)) + '</span>' +
            (t.priority && t.priority !== "normal" ? '<span class="pill">' + esc(t.priority) + '</span>' : '') +
            deps + waitDep + passedPill +
          '</div>' +
          runHtml +
          (what ? '<details data-key="t' + t.id + '"><summary>Task</summary><div class="body-text small-muted">' + esc(what.slice(0, 4000)) + '</div></details>' : '') +
          resultHtml +
        '</div>';
      };
      put("tasksList", tasks.length === 0
        ? '<div class="empty">No delegated tasks yet.</div>'
        : (open.length ? '<div class="group-title">Open</div>' + open.map(card).join("") : '') +
          (ended.length ? '<div class="group-title">Finished</div>' + ended.map(card).join("") : ''));
    }

    function renderUsage(usageState) {
      const usage = usageState || {};
      lastUsage = usage;
      const tools = usage.tools || [];
      document.getElementById("usageUpdated").textContent = usage.collected_at ? ("Synced " + fmtTime(usage.collected_at)) : "";
      if (tools.length === 0) {
        put("usageRow", '<div class="empty">No local AI usage telemetry detected yet.</div>');
        return;
      }
      put("usageRow", tools.slice().sort((a, b) => place(a.agent_id) - place(b.agent_id)).map((u) => {
        const planTag = u.plan ? (' · ' + u.plan) : '';
        const modelLabel = u.model ? (u.model + planTag) : (u.available ? 'active' : 'no recent log');
        let body = "";
        if (!u.available) {
          body = '<div class="small-muted">No recent local session log detected.</div>';
        } else {
          if (u.context_limit) {
            const estPrefix = u.estimated ? "~" : "";
            const ctxText = estPrefix + fmtTokens(u.context_used) + " / " + fmtTokens(u.context_limit) + " (" + Number(u.context_percent || 0).toFixed(1) + "%)";
            body += renderMeter("Context window", ctxText, u.context_percent);
          }
          // Checked again here because a limit can reset while the panel is open
          const quotas = (Array.isArray(u.quotas) ? u.quotas : []).filter(
            (q) => q && !(q.resets_at && Date.parse(q.resets_at) <= Date.now())
          );
          for (const q of quotas) {
            const used = Number(q.used_percent || 0);
            const rem = Number.isFinite(Number(q.remaining_percent))
              ? Number(q.remaining_percent)
              : Math.max(0, 100 - used);
            const resetNote = q.resets_at ? (" · resets " + fmtReset(q.resets_at)) : "";
            body += renderMeter(
              q.label || "Usage limit",
              Number(used.toFixed(1)) + "% used (" + rem.toFixed(0) + "% left)" + resetNote,
              used
            );
          }
          const stats = [];
          if (Number(u.window_5h_tokens || 0) > 0) stats.push("5h: " + fmtTokens(u.window_5h_tokens) + " tok");
          if (Number(u.window_7d_tokens || 0) > 0) stats.push("7d: " + fmtTokens(u.window_7d_tokens) + " tok");
          if (Number(u.session_total_tokens || 0) > 0) stats.push("Session: " + fmtTokens(u.session_total_tokens) + " tok");
          if (Number(u.recent_entries || 0) > 0) stats.push("Recent turns: " + u.recent_entries);
          if (quotas.length > 0) {
            body += renderFreshness(u);
          } else if (u.agent_id === "claude") {
            body += '<div class="small-muted">No current 5h/7d reading. Press Refresh to ask Claude Code for one, or send a message in a terminal claude session.' +
              (stats.length > 0 ? ' Until then, these are token counts from recent local logs:' : '') + '</div>';
          }
          if (stats.length > 0) {
            body += '<div class="small-muted mono">' + esc(stats.join("  |  ")) + '</div>';
          }
        }
        return '<div class="usage-card ' + lane(u.agent_id) + '">' +
          '<div class="agent-head">' +
            '<span class="agent-badge ' + agentClass(u.agent_id) + '">' + esc(u.label || u.agent_id) + '</span>' +
            renderLink(u.agent_id) +
          '</div>' +
          '<div class="small-muted mono">' + esc(modelLabel) + '</div>' +
          body +
        '</div>';
      }).join(""));
    }

    function render(state) {
      clockShift = state && Number.isFinite(state.timezone_offset)
        ? (new Date().getTimezoneOffset() - state.timezone_offset) * 60000
        : 0;
      lastState = state;
      if (!state) {
        lastUsage = null;
        for (const id of Object.keys(drawn)) delete drawn[id];
        document.getElementById("overtimeBar").style.display = "none";
        document.getElementById("workersRow").innerHTML = "";
        document.getElementById("sessionPill").className = "status-pill inactive";
        document.getElementById("sessionLabel").textContent = "Dormant";
        document.getElementById("sessionMeta").textContent = "No bridge activity yet. Invoke /bridge (Claude), $bridge (Codex), or ask Gemini to bridge.";
        document.getElementById("alertsStrip").style.display = "none";
        document.getElementById("policyBar").style.display = "none";
        document.getElementById("usageRow").innerHTML = '<div class="empty">No usage telemetry loaded yet. Click Refresh to sync.</div>';
        document.getElementById("agentsRow").innerHTML = '<div class="empty">No active sessions reported yet.</div>';
        document.getElementById("tasksList").innerHTML = '<div class="empty">No tasks yet.</div>';
        document.getElementById("msgsList").innerHTML = '<div class="empty">No messages yet.</div>';
        document.getElementById("locksList").innerHTML = '<div class="empty">No active file locks.</div>';
        document.getElementById("memList").innerHTML = '<div class="empty">Shared memory is empty.</div>';
        return;
      }

      const sess = state.session || {};
      const active = Boolean(sess.active);
      document.getElementById("sessionPill").className = "status-pill " + (active ? "active" : "inactive");
      document.getElementById("sessionLabel").textContent = active ? "Live Session" : "Session Ended";
      document.getElementById("updatedAt").textContent = state.exported_at ? ("Updated " + fmtTime(state.exported_at)) : "";

      const metaParts = [];
      if (sess.goal) metaParts.push("Goal: " + sess.goal);
      if (sess.project && sess.project.name) metaParts.push("Project: " + sess.project.name);
      if (sess.workspace) metaParts.push("Folder: " + sess.workspace);
      if (sess.started_by) metaParts.push("Started by: " + nameOf(sess.started_by));
      if (active && sess.started_at) metaParts.push("Running for " + fmtSpan(Date.now() - Date.parse(sess.started_at)));
      document.getElementById("sessionMeta").textContent = metaParts.join("  |  ") || (active ? "Bridge active" : "Dormant until requested");

      // Alerts strip
      const alerts = state.alerts || [];
      const alertsStrip = document.getElementById("alertsStrip");
      if (alerts.length === 0) {
        alertsStrip.style.display = "none";
        alertsStrip.innerHTML = "";
      } else {
        alertsStrip.style.display = "flex";
        alertsStrip.innerHTML = alerts.map((al) => {
          if (al.kind === "review_waiting") {
            return '<div class="alert-bar review">' +
              '<span><strong>Review waiting:</strong> Task #' + al.task_id + ' (' + esc(al.title) + ') submitted by ' + esc(al.claimed_by) + '</span>' +
              '<button class="approve" data-approve="' + al.task_id + '">Approve &amp; Unlock</button>' +
            '</div>';
          }
          if (al.text) {
            const label = { low_usage: "Limit nearly used up", stalled_task: "Quiet task", idle_agent: "Free agent" }[al.kind] || "Note";
            return '<div class="alert-bar"><span><strong>' + label + ':</strong> ' + esc(al.text) + '</span></div>';
          }
          return '<div class="alert-bar">' +
            '<span><strong>Unclaimed ready task:</strong> #' + al.task_id + ' (' + esc(al.title) + ') waiting ' + al.waiting_seconds + 's — <strong>' + esc(al.assigned_to) + '</strong> is ' + esc(al.assignee_status) + ' (not listening)</span>' +
          '</div>';
        }).join("");
      }

      // Session Policy bar
      const policy = sess.policy && typeof sess.policy === "object" ? sess.policy : {};
      const policyKeys = Object.keys(policy);
      const policyBar = document.getElementById("policyBar");
      if (policyKeys.length === 0) {
        policyBar.style.display = "none";
        policyBar.innerHTML = "";
      } else {
        policyBar.style.display = "flex";
        policyBar.innerHTML = '<strong style="color:var(--muted);text-transform:uppercase;font-size:10.5px;letter-spacing:0.6px;margin-right:4px;">Policy</strong>' +
          policyKeys.map((k) => {
            const val = typeof policy[k] === "object" ? JSON.stringify(policy[k]) : String(policy[k]);
            return '<span class="pill">' + esc(k) + ': ' + esc(val) + '</span>';
          }).join("");
      }

      renderUsage(state.usage);

      renderOvertime(sess.overtime);
      renderAgents(state.agents || []);
      renderWorkers(state.workers || []);
      renderTasks(state.tasks || []);

      // Messages
      const msgs = (state.messages || []).slice().reverse();
      document.getElementById("msgCount").textContent = String(msgs.length);
      if (msgs.length === 0) {
        put("msgsList", '<div class="empty">No messages yet.</div>');
      } else {
        put("msgsList", msgs.map((m) => {
          const subj = m.subject ? ('<strong>' + esc(m.subject) + '</strong>') : '';
          const taskRef = m.task_id ? ('<span class="pill">task #' + m.task_id + '</span>') : '';
          return '<div class="msg-card">' +
            '<div class="msg-top">' +
              '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">' +
                '<span class="agent-badge ' + agentClass(m.from) + '" style="padding:0 6px;font-size:11px;">' + esc(m.from) + '</span>' +
                '<span class="small-muted">→</span>' +
                '<span class="agent-badge ' + agentClass(m.to) + '" style="padding:0 6px;font-size:11px;">' + esc(m.to) + '</span>' +
                taskRef +
              '</div>' +
              '<span class="small-muted mono">' + fmtTime(m.created_at) + '</span>' +
            '</div>' +
            (subj ? '<div style="margin-bottom:2px;">' + subj + '</div>' : '') +
            '<div class="body-text">' + esc(m.body) + '</div>' +
          '</div>';
        }).join(""));
      }

      // File Locks
      const locks = state.locks || [];
      document.getElementById("lockCount").textContent = String(locks.length);
      const locksList = document.getElementById("locksList");
      if (locks.length === 0) {
        locksList.innerHTML = '<div class="empty">No active file locks.</div>';
      } else {
        locksList.innerHTML = locks.map((l) =>
          '<div class="kv-card">' +
            '<span class="agent-badge ' + agentClass(l.agent_id) + '" style="padding:0 6px;font-size:11px;margin-right:6px;">' + esc(l.agent_id) + '</span>' +
            '<span class="mono">' + esc(l.path) + '</span>' +
            (l.reason ? '<div class="small-muted" style="margin-top:2px;">' + esc(l.reason) + '</div>' : '') +
          '</div>'
        ).join("");
      }

      // Shared Memory
      const mem = state.memory || [];
      document.getElementById("memCount").textContent = String(mem.length);
      if (mem.length === 0) {
        put("memList", '<div class="empty">Shared memory is empty.</div>');
      } else {
        put("memList", mem.map((m) =>
          '<div class="kv-card">' +
            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">' +
              '<span class="mono"><strong>' + esc(m.namespace) + '/' + esc(m.key) + '</strong></span>' +
              '<span class="small-muted">by ' + esc(m.updated_by) + '</span>' +
            '</div>' +
            '<details data-key="m' + esc(m.namespace + "/" + m.key) + '"><summary>Show value (' + String(m.value || "").length + ' chars)</summary><div class="body-text mono">' + esc(m.value) + '</div></details>' +
          '</div>'
        ).join(""));
      }
    }

    document.getElementById("btnRefresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    document.getElementById("btnTerminal").addEventListener("click", () => vscode.postMessage({ type: "openTerminal" }));
    document.getElementById("btnClear").addEventListener("click", () => vscode.postMessage({ type: "clear" }));
    document.getElementById("btnStop").addEventListener("click", () => vscode.postMessage({ type: "stop" }));

    document.addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("button[data-approve]") : null;
      if (btn) {
        const taskId = Number(btn.getAttribute("data-approve"));
        if (Number.isInteger(taskId) && taskId > 0) {
          vscode.postMessage({ type: "approveTask", taskId });
        }
      }
      const own = e.target && e.target.closest ? e.target.closest("button[data-take-back], button[data-stop-worker]") : null;
      if (own) {
        const taskId = Number(own.getAttribute("data-take-back"));
        const workerId = Number(own.getAttribute("data-stop-worker"));
        own.disabled = true;
        if (taskId > 0) vscode.postMessage({ type: "takeBackTask", taskId });
        else if (workerId > 0) vscode.postMessage({ type: "stopWorker", workerId });
      }
    });

    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "state") {
        render(event.data.state);
      }
    });

    // Keep "updated 2m ago", passed resets and running times correct between syncs
    setInterval(() => {
      if (lastUsage) renderUsage(lastUsage);
      if (lastState) {
        renderAgents(lastState.agents || []);
        renderWorkers(lastState.workers || []);
      }
    }, 5000);

    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}

function activate(context) {
  let panel = null;
  let editorTerminal = null;
  let lastTriggerSeq = 0;
  let lastSeq = -1;
  let lastMtimeMs = 0;
  let dismissedStartedAt = null;
  let fsWatcher = null;

  const statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 95);
  statusBarItem.command = "agentBridge.openDashboard";
  statusBarItem.tooltip = "Open Agent Bridge Live Dashboard";
  context.subscriptions.push(statusBarItem);

  // Initialize baseline so dormant / old sessions do not auto-pop on fresh IDE startup
  const initialState = readLiveState();
  if (initialState && initialState.session) {
    lastTriggerSeq = Number(initialState.session.trigger_seq || 0);
    lastSeq = Number(initialState.session.seq || 0);
    updateStatusBar(initialState);
  }

  function updateStatusBar(state) {
    if (state && state.session && state.session.active) {
      const taskCount = (state.tasks || []).filter((t) =>
        ["pending", "in_progress", "blocked", "review"].includes(t.status)
      ).length;
      statusBarItem.text = `$(broadcast) Bridge: Live${taskCount ? ` (${taskCount})` : ""}`;
      statusBarItem.show();
    } else {
      statusBarItem.hide();
    }
  }

  function pushStateToPanel(state) {
    if (panel) {
      panel.webview.postMessage({ type: "state", state });
    }
  }

  function openDashboard({ preserveFocus = false } = {}) {
    if (panel) {
      panel.reveal(vscode.ViewColumn.Active, preserveFocus);
      pushStateToPanel(readLiveState());
      return;
    }

    panel = vscode.window.createWebviewPanel(
      "agentBridgeDashboard",
      "Agent Bridge",
      { viewColumn: vscode.ViewColumn.Active, preserveFocus },
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    panel.webview.html = buildWebviewHtml(panel.webview);

    panel.webview.onDidReceiveMessage(
      async (msg) => {
        if (!msg || !msg.type) return;
        if (msg.type === "ready") {
          await runBridgeCtl(["sync"]);
          pushStateToPanel(readLiveState());
        } else if (msg.type === "refresh") {
          await runBridgeCtl(["sync", "--refresh"]);
          pushStateToPanel(readLiveState());
        } else if (msg.type === "openTerminal") {
          openTerminalInEditorTab({ preserveFocus: false });
        } else if (msg.type === "stop") {
          await runBridgeCtl(["stop"]);
          const st = readLiveState();
          updateStatusBar(st);
          pushStateToPanel(st);
        } else if (msg.type === "clear") {
          await runBridgeCtl(["clear"]);
          const st = readLiveState();
          pushStateToPanel(st);
        } else if (msg.type === "approveTask" && Number.isInteger(msg.taskId)) {
          await runBridgeCtl(["approve", String(msg.taskId)]);
          const st = readLiveState();
          updateStatusBar(st);
          pushStateToPanel(st);
        } else if (msg.type === "takeBackTask" && Number.isInteger(msg.taskId)) {
          await runBridgeCtl(["handover", String(msg.taskId)]);
          pushStateToPanel(readLiveState());
        } else if (msg.type === "stopWorker" && Number.isInteger(msg.workerId)) {
          await runBridgeCtl(["worker-stop", String(msg.workerId)]);
          pushStateToPanel(readLiveState());
        }
      },
      undefined,
      context.subscriptions
    );

    panel.onDidDispose(
      () => {
        const cur = readLiveState();
        if (cur && cur.session && cur.session.started_at) {
          dismissedStartedAt = cur.session.started_at;
        }
        panel = null;
      },
      undefined,
      context.subscriptions
    );
  }

  function openTerminalInEditorTab({ preserveFocus = false } = {}) {
    if (editorTerminal) {
      editorTerminal.show(preserveFocus);
      return;
    }
    const { bridgeDir, nodePath } = getConfig();
    const watchPath = path.join(bridgeDir, "watch.mjs");
    editorTerminal = vscode.window.createTerminal({
      name: "Agent Bridge",
      location: vscode.TerminalLocation.Editor,
      shellPath: nodePath,
      shellArgs: ["--no-warnings", watchPath],
    });
    editorTerminal.show(preserveFocus);
  }

  context.subscriptions.push(
    vscode.window.onDidCloseTerminal((term) => {
      if (term === editorTerminal) {
        editorTerminal = null;
      }
    })
  );

  function checkLiveState() {
    const filePath = getLiveStatePath();
    let stat;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }
    if (stat.mtimeMs === lastMtimeMs) return;
    lastMtimeMs = stat.mtimeMs;

    const state = readLiveState();
    if (!state || !state.session) return;

    updateStatusBar(state);

    const seq = Number(state.session.seq || 0);
    const triggerSeq = Number(state.session.trigger_seq || 0);
    const isActive = Boolean(state.session.active);
    const startedAt = state.session.started_at || null;

    lastSeq = seq;
    pushStateToPanel(state);

    // Auto-open ONLY when an active bridge session fires a new trigger and the tab is not already open!
    if (isActive && triggerSeq > lastTriggerSeq) {
      lastTriggerSeq = triggerSeq;
      const autoMode = getConfig().autoOpenMode;
      const wasDismissedForThisSession = dismissedStartedAt && dismissedStartedAt === startedAt;
      if (autoMode !== "off" && !wasDismissedForThisSession) {
        if (autoMode === "terminal") {
          if (!editorTerminal) {
            openTerminalInEditorTab({ preserveFocus: true });
          }
        } else {
          if (!panel) {
            openDashboard({ preserveFocus: true });
          }
        }
      }
    } else if (triggerSeq > lastTriggerSeq) {
      lastTriggerSeq = triggerSeq;
    }
  }

  let usageSyncTimer = null;
  function scheduleUsageSync() {
    if (usageSyncTimer) return;
    usageSyncTimer = setTimeout(async () => {
      usageSyncTimer = null;
      await runBridgeCtl(["sync"]);
      const st = readLiveState();
      if (st) {
        updateStatusBar(st);
        pushStateToPanel(st);
      }
    }, 600);
  }

  function setupWatcher() {
    const dataDir = path.join(getConfig().bridgeDir, "data");
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fsWatcher = fs.watch(dataDir, (_eventType, filename) => {
        if (!filename || filename === "live-state.json") {
          setTimeout(checkLiveState, 80);
        } else if (["claude-usage.json", "codex-usage.json", "gemini-usage.json"].includes(filename)) {
          scheduleUsageSync();
        }
      });
      fsWatcher.on("error", () => {
        // Fallback polling timer keeps running cleanly
      });
    } catch {
      // Fallback polling timer keeps running cleanly
    }
  }

  setupWatcher();

  // Reliable lightweight fallback poller (handles Windows atomic rename edge cases)
  const pollTimer = setInterval(checkLiveState, 750);
  // Refresh live AI quota bars every 60s only while the dashboard panel is open and visible
  const usageRefreshTimer = setInterval(async () => {
    if (panel && panel.visible) {
      await runBridgeCtl(["sync"]);
      const st = readLiveState();
      if (st) pushStateToPanel(st);
    }
  }, 60_000);
  context.subscriptions.push({
    dispose: () => {
      clearInterval(pollTimer);
      clearInterval(usageRefreshTimer);
      if (usageSyncTimer) clearTimeout(usageSyncTimer);
      try {
        fsWatcher?.close();
      } catch {
        // ignore
      }
    },
  });

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand("agentBridge.openDashboard", async () => {
      dismissedStartedAt = null;
      await runBridgeCtl(["sync"]);
      openDashboard({ preserveFocus: false });
    }),
    vscode.commands.registerCommand("agentBridge.openTerminalTab", () => {
      openTerminalInEditorTab({ preserveFocus: false });
    }),
    vscode.commands.registerCommand("agentBridge.stopSession", async () => {
      await runBridgeCtl(["stop"]);
      const st = readLiveState();
      updateStatusBar(st);
      pushStateToPanel(st);
      vscode.window.showInformationMessage("Agent Bridge session stopped.");
    }),
    vscode.commands.registerCommand("agentBridge.clearChannel", async () => {
      await runBridgeCtl(["clear"]);
      pushStateToPanel(readLiveState());
      vscode.window.showInformationMessage("Agent Bridge: this project was cleared.");
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
