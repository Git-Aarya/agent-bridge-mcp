import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import Module from "node:module";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseWindowsOffset, timezoneOffset } from "../clock.mjs";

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

  // 6. Limits: a passed reset is hidden, an older cache fills the gap, and each reading shows its age and source
  const isoIn = (ms) => new Date(Date.now() + ms).toISOString();
  const tool = (agent_id, extra = {}) => ({ agent_id, label: agent_id, available: true, model: "m", quotas: [], ...extra });
  const usageState = (tools, seq) => ({
    exported_at: new Date().toISOString(),
    session: { active: true, seq, trigger_seq: 5, started_at: sess2Start },
    agents: [], tasks: [], messages: [], locks: [], memory: [],
    usage: { collected_at: new Date().toISOString(), tools },
  });
  const fiveMinAgo = isoIn(-5 * 60_000 - 1000);
  fs.writeFileSync(path.join(dataDir, "claude-usage.json"), JSON.stringify({
    quotas: [
      { label: "5h limit", used_percent: 91, remaining_percent: 9, resets_at: isoIn(-1000) },
      { label: "7d limit", used_percent: 11, remaining_percent: 89, resets_at: isoIn(3_600_000) },
    ],
    quotas_updated_at: fiveMinAgo,
    quotas_source: "claude_usage_command",
  }), "utf8");
  writeState(usageState([tool("claude"), tool("codex")], 7));
  await new Promise((r) => setTimeout(r, 950));
  const pushed = createdPanels[1].posted.filter((m) => m.type === "state").at(-1).state;
  const pushedClaude = pushed.usage.tools[0];
  assert.deepEqual(pushedClaude.quotas.map((q) => q.label), ["7d limit"], "Expired cached limits must not be restored");
  assert.equal(pushedClaude.quotas_updated_at, fiveMinAgo);

  // Run the real dashboard script against a minimal page
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { id, innerHTML: "", textContent: "", className: "", style: {}, addEventListener() {} });
    return elements.get(id);
  };
  let onMessage = null;
  let onTick = null;
  const html = createdPanels[1].webview.html;
  const script = html.slice(html.indexOf(">", html.indexOf("<script nonce=")) + 1, html.lastIndexOf("</script>"));
  let clock = Date.now();
  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: { getElementById: element, addEventListener() {}, querySelectorAll: () => [] },
    window: { addEventListener(type, cb) { if (type === "message") onMessage = cb; } },
    setInterval(cb) { onTick = cb; },
    confirm: () => true,
    Date: FakeDate,
  });
  const show = (state) => {
    onMessage({ data: { type: "state", state } });
    return element("usageRow").innerHTML;
  };
  const shown = show(pushed);
  assert.match(shown, /7d limit/);
  assert.match(shown, /Limits updated 5m ago · .+ · from Claude Code \/usage</);
  assert.doesNotMatch(shown, /5h limit|out of date/);

  // The panel stays open: the age grows, then the limit resets and the hint takes over
  clock += 40 * 60_000;
  onTick();
  assert.match(element("usageRow").innerHTML, /Limits updated 45m ago · .+ · may be out of date/);
  clock += 60 * 60_000;
  onTick();
  assert.doesNotMatch(element("usageRow").innerHTML, /7d limit|Limits updated/);
  assert.match(element("usageRow").innerHTML, /No current 5h\/7d reading\. Press Refresh/);
  clock = Date.now();

  const cliReading = { quotas: [{ label: "5h limit", used_percent: 40, resets_at: isoIn(3_600_000) }], quotas_updated_at: isoIn(-10_000), quotas_source: "claude_statusline" };
  assert.match(show(usageState([tool("claude", cliReading)], 8)), /Limits updated just now · .+ · from CLI statusLine</);
  assert.match(show(usageState([tool("codex", { ...cliReading, quotas_updated_at: null, quotas_source: "agent_reported" })], 9)), /Limits read at an unknown time · reported by agent</);
  assert.match(show(usageState([tool("claude", { window_5h_tokens: 12_000 })], 10)), /these are token counts from recent local logs:.*5h: 12\.0k tok/);

  // Workers, handovers, presence and hints; nothing that an agent wrote may become markup
  const evil = '<img src=x onerror=alert(1)>"';
  show({
    session: { active: true, overtime: { active: true, lead: "claude", until: isoIn(3_600_000), next_wake: isoIn(600_000), log: [{ at: isoIn(0), text: "Gave #9 to codex " + evil }] } },
    connections: { claude: { connected: 1, callable: true }, codex: { connected: 0, callable: true }, gemini: { connected: 0, callable: false } },
    usage: { tools: ["gemini", "claude", "codex"].map((id) => tool(id)) },
    agents: [
      { agent_id: "codex", status: "online", presence: "open", last_call_at: isoIn(-3.5 * 3_600_000), runs: { all: 2, live: 1 } },
      { agent_id: "gemini", presence: "offline", last_call_at: isoIn(-600_000) },
    ],
    workers: [
      { id: 4, agent_id: "codex", task_id: 9, status: "running", access: "edit", minutes: 20, started_at: isoIn(-61_000), title: "T" + evil, model: "small",
        activity: { count: 23, steps: [{ at: isoIn(-5000), text: "Reads a.js" }, { at: isoIn(-1000), text: "Runs " + evil }] } },
      { id: 3, agent_id: "gemini", task_id: 8, status: "timed_out", access: "read", took: "20 min", note: evil, minutes: 20 },
    ],
    alerts: [{ kind: "low_usage", text: "codex has 3 % left " + evil }],
    tasks: [
      { id: 9, title: "T", status: "in_progress", created_by: "claude", assigned_to: "codex", claimed_by: "codex", metadata: { handovers: [{ from: "gemini", to: "codex", notes: evil }] } },
      { id: 8, title: "Old", status: "completed", created_by: "claude", assigned_to: "gemini", run: { status: "timed_out", took: "20 min", note: evil } },
      { id: 10, title: "Own", status: "in_progress", created_by: "claude", assigned_to: "claude", claimed_by: "claude" },
    ],
  });
  const at = (id) => element(id).innerHTML;
  assert.match(at("agentsRow"), /not listening/);
  assert.match(at("agentsRow"), /last used the bridge 3h ago · 2 background runs, 1 now/);
  assert.match(at("agentsRow"), /lane-gemini[\s\S]*offline</, "Who left stays in the list");
  assert.match(at("usageRow"), /lane-claude[\s\S]*Connected[\s\S]*lane-codex[\s\S]*Can be called[\s\S]*lane-gemini[\s\S]*Not available/);
  assert.match(at("workersRow"), /Reads a\.js[\s\S]*worker-now[\s\S]*Runs [\s\S]*1 min of 20 min/);
  assert.doesNotMatch(at("workersRow"), /timed out/, "Only what runs is shown as working");
  assert.match(at("tasksList"), /Open[\s\S]*#9 T[\s\S]*Finished[\s\S]*timed out after 20 min/);
  assert.match(at("overtimeBar"), /Claude leads[\s\S]*Gave #9/);
  assert.equal(element("workerCount").textContent, "1 running");
  assert.match(at("workersRow"), /data-stop-worker="4"/);
  assert.doesNotMatch(at("workersRow"), /data-stop-worker="3"/, "Only what runs can be stopped");
  assert.match(at("alertsStrip"), /Limit nearly used up/);
  assert.match(at("tasksList"), /data-take-back="9"/);
  assert.doesNotMatch(at("tasksList"), /data-take-back="10"/);
  assert.match(at("tasksList"), /handed over 1×/);
  for (const id of ["workersRow", "alertsStrip", "tasksList", "overtimeBar"]) assert.doesNotMatch(at(id), /<img/, id);
  show({ session: { active: true }, workers: [] });
  assert.match(at("workersRow"), /Nobody works in the background/);

  // The PC's clock can be ahead of the one built into the editor: times follow the PC
  const noon = new Date(2026, 5, 15, 12, 0, 0);
  const oneHourLater = new Date(2026, 5, 15, 13, 0, 0);
  const builtIn = new Date().getTimezoneOffset();
  for (const [offset, expected] of [[undefined, noon], [builtIn, noon], [builtIn - 60, oneHourLater]]) {
    show({ session: { active: true }, exported_at: noon.toISOString(), timezone_offset: offset });
    assert.equal(element("updatedAt").textContent, "Updated " + expected.toLocaleTimeString());
  }
  assert.equal(parseWindowsOffset("    ActiveTimeBias    REG_DWORD    0x1a4"), 420);
  assert.equal(parseWindowsOffset("    ActiveTimeBias    REG_DWORD    0xffffffc4"), -60);
  assert.equal(parseWindowsOffset("ERROR: The system was unable to find the key"), null);
  assert.ok(Number.isInteger(timezoneOffset()));

  console.log("PASS: IDE extension on-demand auto-open, live refresh, and dismiss tests passed!");
} finally {
  for (const d of disposables) {
    try { d.dispose(); } catch {}
  }
  Module._load = origLoad;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
