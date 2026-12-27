# Agent Bridge MCP

A lightweight, global, **on-demand** [Model Context Protocol (MCP)](https://modelcontextprotocol.io) bridge and auto-opening IDE dashboard that connects **Claude Code**, **Gemini / Antigravity**, and **Codex** side by side across **any project** on your machine — with zero per-project setup and no background daemon to run.

```text
  Claude Code (claude) ──┐
  Gemini / AGY (gemini) ─┼──▶ stdio MCP (server.mjs) ──▶ SQLite WAL (data/bridge.db)
  Codex (codex) ─────────┘                                      │
                                                                ▼ (on-demand trigger)
                                                   IDE Editor Tab Dashboard
                                                (opens automatically next to code)
```

---

## Features

- **100% On-Demand (Dormant by Default)**: Normal solo sessions stay completely untouched — no background chatter, no unexpected tool calls, no open tabs.
- **Auto-Opening IDE Editor Tab**: The moment you trigger collaboration on any project, a live native-themed **Agent Bridge** tab automatically opens right next to your open code files (without stealing typing focus), showing:
  - **Live AI Usage & Context Windows** separately for **Claude Code**, **Codex**, and **Gemini / Antigravity** (context window progress bars plus exact 5h/7d rate-limit meters & reset times via official sources: **Codex** local session JSONL, **Antigravity** `agy usage --json` cached every 60s, and **Claude Code** documented `/usage` report, asked for at most every 5 minutes without a model request, plus `statusLine` telemetry from terminal sessions). Every reading shows its age and source, and limits whose reset time has passed are hidden.
  - **Live Alerts & One-Click Review Approval**: highlights unclaimed ready tasks waiting on non-listening peers and adds a one-click **Approve & Unlock** button on `review` tasks
  - **Session Policy Bar**: displays active session-wide guardrails (`bridge_session(action="start", policy={...})`) automatically attached when workers claim tasks
  - Connected agents with live `progress_note` updates, delegated tasks, live messages, active file locks, and shared memory — plus one-click **Refresh**, **Terminal Tab**, **Clear**, and **Stop Session** buttons.
- **True Multi-Agent Orchestration**:
  - Direct & broadcast messaging with per-agent read receipts (`send_message`, `read_messages` with newest-first history ordering and `include_all_agents` orchestrator audit mode)
  - Compact-by-default `bridge_status` and `list_tasks` responses (omitting giant instruction blobs; use `get_task` or `compact: false` for full details)
  - Structured task delegation with subtasks (`parent_task_id`) and DAG dependencies (`depends_on`)
  - Atomic task claiming (`claim_task`) via SQLite `BEGIN IMMEDIATE`, automatically delivering active `session_policy` rules
  - Real-time blocking long-poll (`wait_for_work`, safely capped at `120s` to stay below MCP RPC timeouts) with ~200 ms wakeup, fan-in waiting (`wait_mode: "any" | "all"`), and instant wakeup when a session is stopped
  - Pull-on-demand shared blackboard (`shared_memory`) with zero passive token bloat
  - Cooperative TTL file locks (`file_lock`) with cross-platform path normalization and automatic lock release when bound tasks complete, enter review, fail, or cancel
  - Automatic pruning of dead-PID and stale duplicate idle agent sessions
- **Zero-Daemon, Cross-Platform Architecture**: Uses Node 22's built-in `node:sqlite` in WAL mode. Works on **Windows, macOS, and Linux** with no native C++ compilation.

---

## Quick Start (3 Commands)

**Requirements:** Node.js `>= 22.5.0` and one or more of Antigravity/Gemini, Claude Code, or Codex.

```bash
git clone https://github.com/Git-Aarya/agent-bridge-mcp.git
cd agent-bridge-mcp
npm install
npm run setup
```

Then **reload your IDE window** (`Ctrl+Shift+P` / `Cmd+Shift+P` → **Developer: Reload Window**).

### What `npm run setup` Does Safely
- Auto-detects installed clients (or pass `--agents claude,gemini,codex` / `--all`, `--dry-run`, `--skip-extension`).
- Backs up every touched config file locally into `backups/` (gitignored) before editing.
- Registers `agent_bridge` in each agent's **global** MCP config with its own `BRIDGE_AGENT_ID`:
  - **Antigravity / Gemini**: `~/.gemini/config/mcp_config.json` (+ `~/.gemini/settings.json` if present)
  - **Claude Code**: `~/.claude.json` (+ official `statusLine` telemetry in `~/.claude/settings.json` for live 5h/7d rate-limit percentages from terminal sessions; the `/usage` report needs no setup, only Claude Code 2.1.273 or later in an IDE extension or `~/.local/bin`, or `CLAUDE_BIN` pointing at one)
  - **Codex**: `~/.codex/config.toml` (`tool_timeout_sec = 360`)
- Appends a fenced (`<!-- agent-bridge:start -->`) dormant-by-default rule without overwriting your existing `GEMINI.md`, `CLAUDE.md`, or `AGENTS.md`.
- Installs global on-demand skills/commands: `/bridge` (Claude Code), `$bridge` (Codex), and `bridge` (Antigravity).
- Installs the zero-dependency `agent-bridge-dashboard` extension into `~/.antigravity-ide/extensions`, `~/.antigravity/extensions`, `~/.vscode/extensions`, and/or `~/.cursor/extensions` (whichever exist) and writes `~/.agent-bridge.json`.

To cleanly remove everything later:
```bash
npm run uninstall
```

---

## Optional: 3-Agent Cockpit IDE Layout

Want the exact side-by-side layout (**Claude Code** in the left Explorer sidebar, **Code + auto-opening Agent Bridge tab** in the center, **Codex** in the centered bottom panel, and **Gemini / Antigravity** in the right sidebar)?

```text
┌───────────────────┬───────────────────────────────────────┬───────────────────┐
│  Explorer +       │  Code Files  │  Agent Bridge (auto)   │  Gemini / AGY     │
│  Claude Code      ├───────────────────────────────────────┤  (Right Sidebar)  │
│  (Left Sidebar)   │  Problems │ Terminal │ Codex (Bottom) │                   │
└───────────────────┴───────────────────────────────────────┴───────────────────┘
```

- **1-Click Profile Import**: Press `Ctrl+Shift+P` (`Cmd+Shift+P` on macOS) → **`Profiles: Import Profile...`** → pick [`ide-setup/agent-bridge-cockpit.code-profile`](./ide-setup/agent-bridge-cockpit.code-profile) (or paste `https://raw.githubusercontent.com/Git-Aarya/agent-bridge-mcp/main/ide-setup/agent-bridge-cockpit.code-profile`).
- **Keep Your Existing Profile**: See [`ide-setup/LAYOUT.md`](./ide-setup/LAYOUT.md) and [`ide-setup/settings.cockpit.json`](./ide-setup/settings.cockpit.json) for the 30-second manual setup.

---

## Commands Reference (Works in Any Project)

### Chat Commands (Shortcuts — Plain English Also Works)

| Action | **Claude Code** | **Codex** | **Gemini / Antigravity** |
| --- | --- | --- | --- |
| **Enter live worker loop** | `/bridge listen` *(or `/bridge listen implementer`)* | `$bridge listen` *(or `$bridge listen reviewer`)* | *"Listen on the bridge as `<role>`"* |
| **Lead & orchestrate peers** | `/bridge orchestrate <goal>` | `$bridge orchestrate <goal>` | *"Use the bridge to orchestrate `<goal>` with Claude and Codex"* |
| **Send a direct / broadcast message** | `/bridge ask <gemini\|codex\|all> <message>` | `$bridge ask <claude\|gemini\|all> <message>` | *"Ask Claude/Codex via the bridge to `<message>`"* |
| **Check online peers, inbox & tasks** | `/bridge status` | `$bridge status` | *"Check bridge status"* |
| **Stop session & halt all listeners** | `/bridge stop` | `$bridge stop` | *"Stop the bridge"* *(or click **Stop Session** in the tab)* |

> **How live multi-agent sessions work:** Everything runs visibly inside your actual open Claude Code, Codex, and Gemini chat panels (no hidden background sessions). Because an MCP server cannot wake an idle chat box on its own, put the worker panel(s) into `listen` mode **once** at the start of a team session (e.g. `/bridge listen` in Claude and `$bridge listen` in Codex). After that, only talk to your orchestrator panel — the workers automatically pick up tasks, edit files, and bounce replies back and forth until you click **Stop Session** in the **Agent Bridge** editor tab.

### Example: Live 3-Agent Orchestration Loop
1. **In Claude Code**: `/bridge listen implementer`
2. **In Codex**: `$bridge listen reviewer`
3. **In Gemini**: *"Use the bridge to plan `<feature>`, save the architecture to `shared_memory`, delegate implementation to `claude`, delegate tests & review (with `depends_on`) to `codex`, wait for both via `wait_for_work`, and summarize the results."*

The **Agent Bridge** tab pops open right beside your files automatically. Click **Stop Session** (or run `/bridge stop` / `$bridge stop`) when finished to immediately halt any listening agents and release locks.

### IDE Command Palette Commands (`Ctrl+Shift+P` / `Cmd+Shift+P`)
- `Agent Bridge: Open Live Dashboard` — Open or focus the live **Agent Bridge** editor tab manually.
- `Agent Bridge: Open Terminal Monitor in Editor Tab` — Open `watch.mjs` directly inside an editor-area terminal tab.
- `Agent Bridge: Stop Active Session` — End the active session, release file locks, and wake/halt listening peers.
- `Agent Bridge: Clear Channel` — Clear messages, tasks, and shared memory in the default channel.

### CLI & Setup Commands
```bash
npm run setup                                       # Auto-detect & configure all installed agents + IDE extension
node --no-warnings setup.mjs --agents claude,gemini # Configure specific agents only
node --no-warnings setup.mjs --all                  # Configure all 3 agents even if config dirs don't exist yet
node --no-warnings setup.mjs --skip-extension       # Configure MCP/rules/skills only (skip IDE extension)
node --no-warnings setup.mjs --dry-run              # Preview changes without modifying any files
npm run uninstall                                   # Cleanly remove all global configs, skills, rules, and extension
node --no-warnings watch.mjs                        # Standalone live terminal dashboard (add --once for snapshot)
node --no-warnings ctl.mjs start "My goal"          # Start a bridge session from CLI
node --no-warnings ctl.mjs status                   # Print current bridge snapshot JSON
node --no-warnings ctl.mjs stop                     # Stop active bridge session & halt listeners
node --no-warnings ctl.mjs clear                    # Clear default channel messages, tasks, and memory
```

---

## Editor Tab Settings

In Antigravity / VS Code settings:
- `agentBridge.autoOpenMode`:
  - `"dashboard"` *(default)* — auto-opens the interactive live Webview tab right next to your open files
  - `"terminal"` — auto-opens `watch.mjs` directly inside an editor-area terminal tab
  - `"off"` — manual only (`Ctrl+Shift+P` → **Agent Bridge: Open Live Dashboard**)
- `agentBridge.bridgeDir`: optional override path (auto-detected from `~/.agent-bridge.json` by default).

---

## Exposed MCP Tools (`14`)

| Category | Tools |
| --- | --- |
| **Session & Presence** | `bridge_session`, `bridge_status`, `register_agent` |
| **Messaging** | `send_message`, `read_messages` |
| **Tasks & Orchestration** | `delegate_task`, `list_tasks`, `get_task`, `claim_task`, `update_task`, `wait_for_work` |
| **Shared State & Safety** | `shared_memory`, `file_lock`, `bridge_cleanup` |

Also exposes MCP resources `bridge://status` and `bridge://tasks`.

---

## Development & Tests

```bash
npm test                                  # Spawns 3 concurrent stdio MCP servers + tests IDE extension
node --no-warnings watch.mjs              # Standalone live terminal monitor
node --no-warnings ctl.mjs status|stop    # CLI session control
```

## License

MIT
