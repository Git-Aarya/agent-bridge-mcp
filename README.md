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
  - **Live AI Usage & Context Windows** separately for **Claude Code**, **Codex**, and **Gemini / Antigravity** (context window progress bars plus exact 5h/7d rate-limit meters & reset times, asked from each program itself without a model request: **Codex** through its app server every 2 minutes, with its session logs as a fallback, **Antigravity** `agy usage --json` every 60s, and **Claude Code** documented `/usage` report at most every 5 minutes, plus `statusLine` telemetry from terminal sessions). Every reading shows its age and source, and limits whose reset time has passed are hidden.
  - **Live Alerts & One-Click Review Approval**: highlights unclaimed ready tasks waiting on non-listening peers, agents whose limit runs out in the middle of a task, tasks that went quiet, and agents that are free; adds a one-click **Approve & Unlock** button on `review` tasks and **Take back** on running ones
  - **One Column per AI**: Claude on the left, Codex in the middle, Gemini on the right, in every row: limits and whether it is connected, what it does in this session, and what works for it in the background
  - **Working in the Background, live**: every step of each background agent as it happens ("Reads store.mjs", "Runs npm test"), the time it has used, and a **Stop** button. When it is done, it moves to the tasks with its result
  - **Session Policy Bar**: displays active session-wide guardrails (`bridge_session(action="start", policy={...})`) automatically attached when workers claim tasks
  - Who took part in this session and who is really listening, live `progress_note` updates, open and finished tasks, messages, file locks, and shared memory — plus one-click **Refresh**, **Terminal Tab**, **Clear Project**, and **Stop Session**
- **Every Project on Its Own**: tasks, messages and shared memory belong to the project (a Git repository with all its worktrees, or a folder). A new project starts empty, an old one goes on where it was, and nothing has to be cleared by hand. The session of another project is never ended while somebody works in it.
- **True Multi-Agent Orchestration**:
  - Direct & broadcast messaging with per-agent read receipts (`send_message`, `read_messages` with newest-first history ordering and `include_all_agents` orchestrator audit mode)
  - Short answers from every tool: nothing you just sent comes back, a result is delivered once, and empty fields are left out (use `get_task` or `compact: false` for full details)
  - Structured task delegation with subtasks (`parent_task_id`) and DAG dependencies (`depends_on`)
  - Atomic task claiming (`claim_task`) via SQLite `BEGIN IMMEDIATE`, automatically delivering active `session_policy` rules
  - Real-time blocking long-poll (`wait_for_work`, safely capped at `120s` to stay below MCP RPC timeouts) with ~200 ms wakeup, fan-in waiting (`wait_mode: "any" | "all"`), and instant wakeup when a session is stopped
  - Pull-on-demand shared memory: `append`, `search`, long entries in parts, nothing sent twice (`known_version`), and nobody overwrites a change they haven't seen. `project/brief` greets every new session
  - Cooperative TTL file locks (`file_lock`) with cross-platform path normalization and automatic lock release when bound tasks complete, enter review, fail, or cancel
  - Automatic pruning of dead-PID and stale duplicate idle agent sessions
- **Made for Real Limits**: `bridge_status` says what everybody has left. Below 15% the bridge warns, below 5% it gives out no new task (`policy.usage_guard` changes both), and workers see their own limit in every answer that matters. See [Limits, handovers and workers](#limits-handovers-and-workers).
- **Clean Handovers**: `handover_task` passes one task, or everything an agent has, on with notes and touched files, frees the locks, and tells the old holder to stop.
- **Background Workers on Request**: `worker` runs a delegated task with the command line program of Codex, Gemini or Claude Code when nobody is listening, with a time limit, a log and a report. Never with a mode that skips permission questions.
- **Overtime**: goes on by itself across usage limits, with wake-ups and backups. See [below](#overtime).
- **Learns from Use**: `/bridge improve` lets the leading agent improve the bridge with what went wrong in the session.
- **Sessions That Stay Yours**: whoever starts later joins. The goal, the folder and the rules of a running session only change when its starter, or `take_over`, says so, and rules of earlier work don't carry over unseen.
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
| **Go on by itself, also overnight** | `/bridge overtime [hours] <goal>` | `$bridge overtime [hours] <goal>` | *"Use the bridge to work overtime on `<goal>`"* |
| **Improve the bridge after a session** | `/bridge improve` | `$bridge improve` | *"Improve the bridge with what happened"* |
| **Send a direct / broadcast message** | `/bridge ask <gemini\|codex\|all> <message>` | `$bridge ask <claude\|gemini\|all> <message>` | *"Ask Claude/Codex via the bridge to `<message>`"* |
| **Check online peers, inbox & tasks** | `/bridge status` | `$bridge status` | *"Check bridge status"* |
| **Stop session & halt all listeners** | `/bridge stop` | `$bridge stop` | *"Stop the bridge"* *(or click **Stop Session** in the tab)* |

> **How live multi-agent sessions work:** Everything runs visibly inside your actual open Claude Code, Codex, and Gemini chat panels, unless you ask for [background workers](#limits-handovers-and-workers), which the dashboard shows. Because an MCP server cannot wake an idle chat box on its own, put the worker panel(s) into `listen` mode **once** at the start of a team session (e.g. `/bridge listen` in Claude and `$bridge listen` in Codex). After that, only talk to your orchestrator panel — the workers automatically pick up tasks, edit files, and bounce replies back and forth until you click **Stop Session** in the **Agent Bridge** editor tab.

### Limits, handovers and workers

Agents run out of usage in the middle of things. The bridge is built around that:

| What happens | What the bridge does |
| --- | --- |
| You delegate to somebody who has little left, or isn't listening | The answer carries `warnings` that say so, and what to do instead |
| An agent with less than 5% left wants to claim a task | It is refused, so nothing breaks off half way (`force: true` for something tiny) |
| An agent gets low while it works | Its own answers tell it to finish and hand over; the orchestrator sees an alert |
| You want work back, or somebody else should go on | `handover_task(task_id=..., to="codex", notes="...")`, or `from_agent="gemini"` for everything it has. Whoever claims it next gets the notes and the files. The old holder is told to stop, and its late updates are refused |
| Nobody is listening, but the work should go on | `worker(action="start", task_id=..., access="edit", minutes=30)` |

**Background workers** need a delegated task with a `workspace`. They run as a process of their own, at most four at a time, and end when the time is up, when you press **Stop**, or when the session is stopped. The report comes into the task (`review`, or `blocked` if it broke off, with the reason and the files it changed).

| `access` | Codex | Claude Code | Gemini / Antigravity |
| --- | --- | --- | --- |
| `read` *(default)* | `--sandbox read-only` | `--permission-mode plan` | `--mode plan` |
| `edit` | `--sandbox workspace-write` | `--permission-mode acceptEdits` | `--mode accept-edits` |
| `auto` | `--sandbox workspace-write` | `--permission-mode auto` | `--mode auto` |

Logs are in `data/workers/`. Two workers that may change files don't get the same folder: give each one a `git worktree` of its own.

### Overtime

`/bridge overtime 10 finish the export page` lets the leading agent go on for ten hours, also when its limit runs out in between:

1. It writes a plan into the shared memory and schedules prompts for itself: one shortly after its limit is back, and three backups.
2. A small process of the bridge keeps watch. It reads everybody's limits every few minutes, and gives waiting tasks to agents whose limit is back.
3. If the leading agent ran out and hasn't come back 20 minutes after it could have, the bridge starts it in the background, at most six times. `start_lead: false` switches this off.

Background agents never get more than the `access` that overtime was started with. It ends when the time is over, when the plan is done, or with **Stop Session**. The PC has to stay on and awake.

### Example: Live 3-Agent Orchestration Loop
1. **In Claude Code**: `/bridge listen implementer`
2. **In Codex**: `$bridge listen reviewer`
3. **In Gemini**: *"Use the bridge to plan `<feature>`, save the architecture to `shared_memory`, delegate implementation to `claude`, delegate tests & review (with `depends_on`) to `codex`, wait for both via `wait_for_work`, and summarize the results."*

The **Agent Bridge** tab pops open right beside your files automatically. Click **Stop Session** (or run `/bridge stop` / `$bridge stop`) when finished to immediately halt any listening agents and release locks.

### IDE Command Palette Commands (`Ctrl+Shift+P` / `Cmd+Shift+P`)
- `Agent Bridge: Open Live Dashboard` — Open or focus the live **Agent Bridge** editor tab manually.
- `Agent Bridge: Open Terminal Monitor in Editor Tab` — Open `watch.mjs` directly inside an editor-area terminal tab.
- `Agent Bridge: Stop Active Session` — End the active session, release file locks, and wake/halt listening peers.
- `Agent Bridge: Clear Project` — Forget the messages, tasks, and shared memory of the current project.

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
node --no-warnings ctl.mjs clear                    # Clear the current project's messages, tasks, and memory
node --no-warnings ctl.mjs handover 12 codex        # Take task 12 back and give it to Codex (default: to whoever created it)
node --no-warnings ctl.mjs report                   # What happened in the session: failures, handovers, cost of each tool
node --no-warnings ctl.mjs workers                  # List background workers
node --no-warnings ctl.mjs worker-stop 3            # Stop one background worker (without a number: all)
```

After an update (`git pull`), run `npm run setup` again and reload the IDE window. Programs that were already open keep the old version until they are restarted.

---

## Editor Tab Settings

In Antigravity / VS Code settings:
- `agentBridge.autoOpenMode`:
  - `"dashboard"` *(default)* — auto-opens the interactive live Webview tab right next to your open files
  - `"terminal"` — auto-opens `watch.mjs` directly inside an editor-area terminal tab
  - `"off"` — manual only (`Ctrl+Shift+P` → **Agent Bridge: Open Live Dashboard**)
- `agentBridge.bridgeDir`: optional override path (auto-detected from `~/.agent-bridge.json` by default).

---

## Exposed MCP Tools (`17`)

| Category | Tools |
| --- | --- |
| **Session & Presence** | `bridge_session`, `bridge_status`, `register_agent`, `overtime` |
| **Messaging** | `send_message`, `read_messages` |
| **Tasks & Orchestration** | `delegate_task`, `list_tasks`, `get_task`, `claim_task`, `update_task`, `handover_task`, `wait_for_work`, `worker` |
| **Shared State & Safety** | `shared_memory`, `file_lock`, `bridge_cleanup` |

Also exposes MCP resources `bridge://status` and `bridge://tasks`.

---

## Development & Tests

```bash
npm test                                  # Concurrent MCP servers, teamwork (limits, handovers, workers), IDE extension
node --no-warnings watch.mjs              # Standalone live terminal monitor
node --no-warnings ctl.mjs status|stop    # CLI session control
```

## License

MIT
