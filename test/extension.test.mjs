import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module from "node:module";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionPath = path.resolve(__dirname, "..", "ide-extension", "extension.js");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bridge-ext-test-"));
const dataDir = path.join(tmpDir, "data");
fs.mkdirSync(dataDir, { recursive: true });
const liveStatePath = path.join(dataDir, "live-state.json");

function writeState(state) {
  fs.writeFileSync(liveStatePath, JSON.stringify(state, null, 2), "utf8");
}

// Start with dormant baseline
writeState({
  exported_at: new Date().toISOString(),
  session: { active: false, seq: 1, trigger_seq: 1, started_at: null },
  agents: [],
  tasks: [],
  messages: [],
  locks: [],
  memory: [],
});

const createdPanels = [];
const registeredCommands = new Map();
let statusBarVisible = false;
let statusBarText = "";

const mockVscode = {
  ViewColumn: { Active: -1, Beside: -2 },
  StatusBarAlignment: { Right: 2 },
  TerminalLocation: { Editor: 2 },
  workspace: {
    getConfiguration() {
      return {
        get(key, def) {
          if (key === "bridgeDir") return tmpDir;
          if (key === "autoOpenMode") return "dashboard";
          return def;
        },
      };
    },
  },
  window: {
    createStatusBarItem() {
      return {
        get text() { return statusBarText; },
        set text(v) { statusBarText = v; },
        show() { statusBarVisible = true; },
        hide() { statusBarVisible = false; },
        dispose() {},
      };
    },
    createWebviewPanel(viewType, title, showOptions, options) {
      let disposeCb = null;
      let msgCb = null;
      const posted = [];
      let revealCount = 0;
      const p = {
        viewType,
        title,
        showOptions,
        options,
        posted,
        get revealCount() { return revealCount; },
        webview: {
          html: "",
          postMessage(m) { posted.push(m); },
          onDidReceiveMessage(cb) { msgCb = cb; return { dispose() {} }; },
        },
        reveal() { revealCount++; },
        onDidDispose(cb) { disposeCb = cb; return { dispose() {} }; },
        _simulateClose() { disposeCb && disposeCb(); },
        _simulateWebviewMsg(m) { msgCb && msgCb(m); },
      };
      createdPanels.push(p);
      return p;
    },
    createTerminal() {
      return { show() {}, dispose() {} };
    },
    onDidCloseTerminal() { return { dispose() {} }; },
    showInformationMessage() {},
  },
  commands: {
    registerCommand(id, fn) {
      registeredCommands.set(id, fn);
      return { dispose() {} };
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return mockVscode;
  return origLoad.apply(this, arguments);
};

const ext = require(extensionPath);
const disposables = [];

try {
  ext.activate({ subscriptions: disposables });

  // 1. Dormant startup must NOT open panel or show status bar
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(createdPanels.length, 0, "Panel must stay closed while dormant");
  assert.equal(statusBarVisible, false, "Status bar must stay hidden while dormant");
  assert.ok(registeredCommands.has("agentBridge.openDashboard"));
  assert.ok(registeredCommands.has("agentBridge.openTerminalTab"));
  assert.ok(registeredCommands.has("agentBridge.stopSession"));

  // 2. Starting an on-demand session auto-opens Editor Tab right next to code files (ViewColumn.Active, preserveFocus: true)
  const sess1Start = "2026-12-25T20:00:00.000Z";
  writeState({
    exported_at: new Date().toISOString(),
    session: { active: true, seq: 2, trigger_seq: 2, started_at: sess1Start, goal: "Refactor auth" },
    agents: [{ agent_id: "gemini", status: "online", role: "orchestrator" }],
    tasks: [],
    messages: [],
    locks: [],
    memory: [],
  });

  await new Promise((r) => setTimeout(r, 950));
  assert.equal(createdPanels.length, 1, "Panel should auto-open once on active trigger");
  assert.equal(createdPanels[0].title, "Agent Bridge");
  assert.equal(createdPanels[0].showOptions.viewColumn, mockVscode.ViewColumn.Active);
  assert.equal(createdPanels[0].showOptions.preserveFocus, true);
  assert.equal(statusBarVisible, true, "Status bar pill should show while session is live");

  // 3. Another message updates state without creating duplicate panels or calling reveal()
  writeState({
    exported_at: new Date().toISOString(),
    session: { active: true, seq: 3, trigger_seq: 3, started_at: sess1Start, goal: "Refactor auth" },
    agents: [{ agent_id: "gemini", status: "online" }, { agent_id: "claude", status: "busy" }],
    tasks: [{ id: 1, title: "Edit auth.ts", status: "in_progress", created_by: "gemini", assigned_to: "claude", priority: "high" }],
    messages: [{ id: 1, from: "gemini", to: "claude", body: "Please update auth.ts" }],
    locks: [],
    memory: [],
  });

  await new Promise((r) => setTimeout(r, 950));
  assert.equal(createdPanels.length, 1, "Must NOT duplicate panel");
  assert.equal(createdPanels[0].revealCount, 0, "Must NOT steal focus/active tab when already open");
  assert.ok(createdPanels[0].posted.some((m) => m.type === "state" && m.state.session.seq === 3));

  // 4. Closing the tab manually during the same session suppresses auto-reopen until a new session starts
  createdPanels[0]._simulateClose();
  writeState({
    exported_at: new Date().toISOString(),
    session: { active: true, seq: 4, trigger_seq: 4, started_at: sess1Start, goal: "Refactor auth" },
    agents: [],
    tasks: [],
    messages: [],
    locks: [],
    memory: [],
  });
  await new Promise((r) => setTimeout(r, 950));
  assert.equal(createdPanels.length, 1, "Must respect manual tab close for current session");

  // 5. Stopping session hides status bar; starting a brand new session auto-opens the tab again
  writeState({
    exported_at: new Date().toISOString(),
    session: { active: false, seq: 5, trigger_seq: 4, started_at: sess1Start },
    agents: [],
    tasks: [],
    messages: [],
    locks: [],
    memory: [],
  });
  await new Promise((r) => setTimeout(r, 950));
  assert.equal(statusBarVisible, false, "Status bar hides after stop");

  const sess2Start = "2026-12-25T20:05:00.000Z";
  writeState({
    exported_at: new Date().toISOString(),
    session: { active: true, seq: 6, trigger_seq: 5, started_at: sess2Start, goal: "New task" },
    agents: [],
    tasks: [],
    messages: [],
    locks: [],
    memory: [],
  });
  await new Promise((r) => setTimeout(r, 950));
  assert.equal(createdPanels.length, 2, "Brand new session should auto-open dashboard tab again");

  console.log("PASS: IDE extension on-demand auto-open, live refresh, and dismiss tests passed!");
} finally {
  for (const d of disposables) {
    try { d.dispose(); } catch {}
  }
  Module._load = origLoad;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
