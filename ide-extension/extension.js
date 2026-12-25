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

function readLiveState() {
  const filePath = getLiveStatePath();
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function runBridgeCtl(args) {
  return new Promise((resolve) => {
    const { bridgeDir, nodePath } = getConfig();
    const ctlPath = path.join(bridgeDir, "ctl.mjs");
    execFile(
      nodePath,
      ["--no-warnings", ctlPath, ...args],
      { windowsHide: true, timeout: 10000 },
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
      <button id="btnRefresh" title="Sync from SQLite">Refresh</button>
      <button id="btnTerminal" title="Open live CLI monitor in an editor terminal tab">Terminal Tab</button>
      <button id="btnClear" title="Clear messages, tasks, and memory in default channel">Clear</button>
      <button id="btnStop" class="danger" title="Stop active session and halt listening peers">Stop Session</button>
    </div>
  </div>

  <div class="section-title"><span>Connected Agents</span><span id="updatedAt" class="mono"></span></div>
  <div id="agentsRow" class="agents-row"></div>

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

    function fmtTime(iso) {
      if (!iso) return "";
      try { return new Date(iso).toLocaleTimeString(); } catch { return iso; }
    }

    function render(state) {
      if (!state) {
        document.getElementById("sessionPill").className = "status-pill inactive";
        document.getElementById("sessionLabel").textContent = "Dormant";
        document.getElementById("sessionMeta").textContent = "No bridge activity yet. Invoke /bridge (Claude), $bridge (Codex), or ask Gemini to bridge.";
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
      if (sess.workspace) metaParts.push("Workspace: " + sess.workspace);
      if (sess.channel) metaParts.push("Channel: #" + sess.channel);
      if (sess.started_by) metaParts.push("Started by: " + sess.started_by);
      document.getElementById("sessionMeta").textContent = metaParts.join("  |  ") || (active ? "Bridge active" : "Dormant until requested");

      // Agents
      const agents = state.agents || [];
      const agentsRow = document.getElementById("agentsRow");
      if (agents.length === 0) {
        agentsRow.innerHTML = '<div class="empty">No agents online right now.</div>';
      } else {
        agentsRow.innerHTML = agents.map((a) => {
          const stCls = a.status === "listening" ? "listening" : a.status === "busy" ? "busy" : "online";
          const taskTag = a.current_task_id ? (" · Task #" + a.current_task_id) : "";
          const role = a.role ? ("Role: " + esc(a.role)) : "Role: general";
          const ws = a.workspace ? esc(a.workspace) : "";
          return '<div class="agent-card">' +
            '<div class="agent-head">' +
              '<span class="agent-badge ' + agentClass(a.agent_id) + '">' + esc(a.display_name || a.agent_id) + '</span>' +
              '<span class="state-tag ' + stCls + '">' + esc(a.status) + esc(taskTag) + '</span>' +
            '</div>' +
            '<div class="small-muted">' + role + '</div>' +
            (ws ? '<div class="small-muted mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + ws + '">' + ws + '</div>' : '') +
          '</div>';
        }).join("");
      }

      // Tasks
      const tasks = state.tasks || [];
      document.getElementById("taskCount").textContent = String(tasks.length);
      const tasksList = document.getElementById("tasksList");
      if (tasks.length === 0) {
        tasksList.innerHTML = '<div class="empty">No delegated tasks yet.</div>';
      } else {
        tasksList.innerHTML = tasks.map((t) => {
          const deps = (t.depends_on && t.depends_on.length) ? ('<span class="pill">deps: #' + t.depends_on.join(', #') + '</span>') : '';
          const waitDep = (t.status === "pending" && !t.ready) ? '<span class="pill st-blocked">waiting_deps</span>' : '';
          const resultHtml = t.result
            ? '<details><summary>Result & artifacts</summary><div class="body-text">' + esc(t.result) + '</div>' +
              ((t.artifacts && t.artifacts.length) ? '<div class="small-muted mono" style="margin-top:4px;">Files: ' + esc(t.artifacts.join(', ')) + '</div>' : '') +
              '</details>'
            : '';
          return '<div class="task-card">' +
            '<div class="task-top">' +
              '<span class="task-title">#' + t.id + ' ' + esc(t.title) + '</span>' +
              '<span class="pill st-' + esc(t.status) + '">' + esc(t.status) + '</span>' +
            '</div>' +
            '<div class="small-muted" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
              '<span class="agent-badge ' + agentClass(t.created_by) + '" style="padding:0 6px;font-size:11px;">' + esc(t.created_by) + '</span>' +
              '<span>→</span>' +
              '<span class="agent-badge ' + agentClass(t.assigned_to) + '" style="padding:0 6px;font-size:11px;">' + esc(t.assigned_to) + '</span>' +
              '<span class="pill">' + esc(t.priority) + '</span>' +
              deps + waitDep +
            '</div>' +
            '<div class="body-text small-muted">' + esc(t.instructions).slice(0, 260) + (String(t.instructions || "").length > 260 ? "…" : "") + '</div>' +
            resultHtml +
          '</div>';
        }).join("");
      }

      // Messages
      const msgs = (state.messages || []).slice().reverse();
      document.getElementById("msgCount").textContent = String(msgs.length);
      const msgsList = document.getElementById("msgsList");
      if (msgs.length === 0) {
        msgsList.innerHTML = '<div class="empty">No messages yet.</div>';
      } else {
        msgsList.innerHTML = msgs.map((m) => {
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
        }).join("");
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
      const memList = document.getElementById("memList");
      if (mem.length === 0) {
        memList.innerHTML = '<div class="empty">Shared memory is empty.</div>';
      } else {
        memList.innerHTML = mem.map((m) =>
          '<div class="kv-card">' +
            '<div style="display:flex;justify-content:space-between;gap:8px;align-items:center;">' +
              '<span class="mono"><strong>' + esc(m.namespace) + '/' + esc(m.key) + '</strong></span>' +
              '<span class="small-muted">by ' + esc(m.updated_by) + '</span>' +
            '</div>' +
            '<details><summary>Show value (' + String(m.value || "").length + ' chars)</summary><div class="body-text mono">' + esc(m.value) + '</div></details>' +
          '</div>'
        ).join("");
      }
    }

    document.getElementById("btnRefresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    document.getElementById("btnTerminal").addEventListener("click", () => vscode.postMessage({ type: "openTerminal" }));
    document.getElementById("btnClear").addEventListener("click", () => vscode.postMessage({ type: "clear" }));
    document.getElementById("btnStop").addEventListener("click", () => vscode.postMessage({ type: "stop" }));

    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "state") {
        render(event.data.state);
      }
    });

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
          await runBridgeCtl(["sync"]);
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

    if (seq !== lastSeq) {
      lastSeq = seq;
      pushStateToPanel(state);
    }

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

  function setupWatcher() {
    const dataDir = path.join(getConfig().bridgeDir, "data");
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fsWatcher = fs.watch(dataDir, (_eventType, filename) => {
        if (!filename || filename === "live-state.json") {
          setTimeout(checkLiveState, 80);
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
  context.subscriptions.push({
    dispose: () => {
      clearInterval(pollTimer);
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
      vscode.window.showInformationMessage("Agent Bridge channel cleared.");
    })
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
