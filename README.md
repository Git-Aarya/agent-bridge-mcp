<div align="center">

# Agent Bridge

**Claude Code, Codex and Gemini work on your project together, and you watch them do it.**

[![License: MIT](https://img.shields.io/badge/license-MIT-a78bfa)](./LICENSE)
[![Node 22.5 or newer](https://img.shields.io/badge/node-%E2%89%A5%2022.5-34d399)](https://nodejs.org)
[![Windows, macOS, Linux](https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-60a5fa)](#get-started)
[![MCP](https://img.shields.io/badge/Model%20Context%20Protocol-e07a5f)](https://modelcontextprotocol.io)

[Get started](#get-started) · [Commands](#commands) · [Background agents](#background-agents) · [Overtime](#overtime) · [Reference](#reference)

<img src="./docs/live-session.png" width="900" alt="The Agent Bridge dashboard in an editor tab, hours into a session. Claude, Codex and Gemini each have a column with their limits and what they are working on. Below, four background agents show their steps as they happen; one finishes and the next one starts. Then come the tasks, messages, file locks and shared memory.">

<sub>Almost seven hours into a session: Claude leads, Codex builds, Gemini tests, and four more agents work in the background. The project is an example.</sub>

</div>

You already have more than one AI coding tool open. Each one is good at something else, each one has its own limit, and none of them knows what the others do. So you copy text from one chat into the next.

Agent Bridge is an [MCP](https://modelcontextprotocol.io) server that connects them. One agent leads: it splits up the work, hands it out, checks what comes back, and passes tasks on before somebody's limit runs out. Everything they do shows up in one tab of your editor.

- **See everything live.** One column for each AI: what it has left, what it is doing now, and every step of its background work.
- **Built for usage limits.** The bridge knows what everybody has left, warns in time, and hands unfinished work over with notes instead of losing it.
- **Works in the background.** Tasks can run with each agent's own command line program, with a time limit and a Stop button.
- **Goes on overnight.** [Overtime](#overtime) wakes the leading agent when its limit is back.
- **Every project on its own.** Tasks, messages and shared memory belong to the project. A new one starts empty, an old one goes on where it was.
- **Asleep until you ask.** In normal sessions no agent touches it. There is no server to keep running, and the data stays in one file on your computer.

## Get started

You need [Node.js](https://nodejs.org) 22.5 or newer, and at least two of Claude Code, Codex, and Gemini / Antigravity.

```bash
git clone https://github.com/Git-Aarya/agent-bridge-mcp.git
cd agent-bridge-mcp
npm install
npm run setup
```

Then reload your editor: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (<kbd>Cmd</kbd> on macOS) → **Developer: Reload Window**. This works in VS Code, Antigravity and Cursor. The setup covers all your projects, so you only do it once.

Now try it. Open any project and write in Claude Code:

```text
/bridge orchestrate find and fix the slowest page, Codex does the work and Gemini tests it.
They may work in the background.
```

The dashboard opens by itself beside your code.

<details>
<summary><b>What the setup changes, and how to undo it</b></summary>

<br>

It finds the agents you have, and backs up every file into `backups/` before it changes it.

| Where | What |
| --- | --- |
| Claude Code | The server in `~/.claude.json`, the `/bridge` command, and a `statusLine` in `~/.claude/settings.json` that reads the limits in terminal sessions |
| Codex | The server in `~/.codex/config.toml` and the `$bridge` skill |
| Gemini / Antigravity | The server in `~/.gemini/config/mcp_config.json` (and `~/.gemini/settings.json` if you have one) and the `bridge` skill |
| `CLAUDE.md`, `AGENTS.md`, `GEMINI.md` | A marked block that tells the agent to leave the bridge alone until you ask. Your own text stays |
| Your editor | The dashboard, as an extension without dependencies |

```bash
npm run setup -- --dry-run                  # only show what would change
npm run setup -- --agents claude,gemini     # only some of the agents
npm run setup -- --all                      # also agents that weren't found
npm run setup -- --skip-extension           # without the dashboard
npm run uninstall                           # take all of it out again
```

After a `git pull`, run `npm run setup` again and reload the editor. Programs that are already open keep the old version until they are restarted.

</details>

## How it works

```mermaid
flowchart LR
    you([You]) -->|a goal| lead[Claude Code<br/>leads]
    lead <--> bridge[(Agent Bridge<br/>tasks, messages,<br/>memory, limits)]
    bridge <--> codex[Codex<br/>implements]
    bridge <--> gemini[Gemini<br/>tests]
    bridge -->|live| tab[Dashboard<br/>in your editor]
    tab -->|approve, stop,<br/>take back| bridge
```

Any of the three can lead. The others take part in one of two ways:

| | In their own window | In the background |
| --- | --- | --- |
| **How** | You tell them to listen once: `/bridge listen`, `$bridge listen` | The leading agent starts them for a task |
| **You see** | Their normal chat | Every step in the dashboard |
| **Good for** | Longer work that you want to talk about | Tests, reviews, and clearly defined tasks |

An MCP server can't wake up a chat that waits for you. That is why somebody who works in their own window has to be told to listen first. After that you only talk to the one who leads.

## Commands

Plain words work as well, for example "use the bridge to let Codex review this".

| | Claude Code | Codex |
| --- | --- | --- |
| Lead the others towards a goal | `/bridge orchestrate <goal>` | `$bridge orchestrate <goal>` |
| Go on across usage limits | `/bridge overtime [hours] <goal>` | `$bridge overtime [hours] <goal>` |
| Take work from whoever leads | `/bridge listen [role]` | `$bridge listen [role]` |
| Send a message | `/bridge ask <codex\|gemini\|all> <text>` | `$bridge ask <claude\|gemini\|all> <text>` |
| Who is there, what is open | `/bridge status` | `$bridge status` |
| Pass work on, or take it back | `/bridge handover [to]` | `$bridge handover [to]` |
| Let the bridge learn from the session | `/bridge improve` | `$bridge improve` |
| Stop everything | `/bridge stop` | `$bridge stop` |

In Gemini / Antigravity, say it in words: "Listen on the bridge as tester", "Stop the bridge".

## Background agents

The leading agent gives a task to Codex, Gemini, or another Claude with a smaller model, and the bridge runs it with that agent's command line program. The dashboard shows each step as it happens. When it is done, the report and the changed files are in the task, and the leading agent is told.

Each run gets one of three levels. None of them skips permission questions: what a level doesn't allow is refused.

| Level | Codex | Claude Code | Gemini / Antigravity |
| --- | --- | --- | --- |
| `read`: look and report *(default)* | `--sandbox read-only` | `--permission-mode plan` | `--mode plan` |
| `edit`: change files in the project | `--sandbox workspace-write` | `--permission-mode acceptEdits` | `--mode accept-edits` |
| `auto`: also decide about commands, within its own rules | `--sandbox workspace-write` | `--permission-mode auto` | `--mode auto` |

At most four run at once, for 20 minutes each unless the task says otherwise. They stop when the time is up, when you press **Stop**, or when the session ends. Two agents that may change files don't get the same folder at the same time: give each one its own `git worktree`.

## Usage limits

Agents run out in the middle of things. The bridge is built around that:

| What happens | What the bridge does |
| --- | --- |
| Somebody has little left, or isn't listening | It says so when you give them a task, and what to do instead |
| Below 15 % | It warns that agent and whoever leads |
| Below 5 % | It gives out no new task, so nothing breaks off half way |
| Work has to move | It passes on notes and files, frees the locks, and tells the old holder to stop |

The numbers come from the programs themselves, without spending a request on them: Codex's app server, Claude Code's `/usage`, and `agy usage`. The dashboard shows how old each reading is. You can change both percentages with the session's rules: `usage_guard: { warn_below: 15, stop_below: 5 }`.

## Overtime

```text
/bridge overtime 10 finish the export page
```

The leading agent goes on for ten hours, also when its limit runs out in between:

1. It writes a plan into the shared memory, and schedules prompts for itself: one shortly after its limit is back, and three backups.
2. A small watcher reads everybody's limits every few minutes, and gives waiting tasks to agents whose limit is back.
3. If the leading agent hasn't come back 20 minutes after it could have, the bridge starts it in the background, at most six times. `start_lead: false` switches that off.

Nobody gets more rights than you started overtime with. It ends with the time, with the plan, or with **Stop Session**. The computer has to stay on and awake.

## Shared memory

The agents keep a common memory for each project: the plan, findings, decisions. It stays between sessions. They read only what they need, and nothing twice, so it costs little context. Nobody can overwrite a change they haven't seen.

One entry is special: whatever is in `project/brief` greets every new session. It is a good place for how the project is tested and what nobody may touch.

A project is a Git repository with all its worktrees, or a plain folder. The session of one project is never ended by another while somebody still works in it.

## Reference

<details>
<summary><b>Dashboard and editor settings</b></summary>

<br>

Commands in the palette (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>):

- **Agent Bridge: Open Live Dashboard**
- **Agent Bridge: Open Terminal Monitor in Editor Tab**
- **Agent Bridge: Stop Active Session** ends the session, frees all locks and stops everybody who listens
- **Agent Bridge: Clear Project** forgets the tasks, messages and shared memory of the current project

Settings:

- `agentBridge.autoOpenMode`: `"dashboard"` *(default)*, `"terminal"`, or `"off"`
- `agentBridge.bridgeDir`: where the bridge is, if it isn't found by itself

</details>

<details>
<summary><b>All three agents side by side: the cockpit layout</b></summary>

<br>

```text
┌───────────────────┬───────────────────────────────────────┬───────────────────┐
│  Explorer +       │  Code files  │  Agent Bridge          │  Gemini /         │
│  Claude Code      ├───────────────────────────────────────┤  Antigravity      │
│                   │  Problems  │  Terminal  │  Codex      │                   │
└───────────────────┴───────────────────────────────────────┴───────────────────┘
```

Run **Profiles: Import Profile...** from the palette and pick [`ide-setup/agent-bridge-cockpit.code-profile`](./ide-setup/agent-bridge-cockpit.code-profile). To keep the profile you have, follow [`ide-setup/LAYOUT.md`](./ide-setup/LAYOUT.md).

</details>

<details>
<summary><b>Command line</b></summary>

<br>

```bash
node --no-warnings watch.mjs                   # live view in the terminal (--once for a single look)
node --no-warnings ctl.mjs status              # everything as JSON
node --no-warnings ctl.mjs report              # what failed, was handed over, and what each tool cost
node --no-warnings ctl.mjs start "My goal"     # start a session
node --no-warnings ctl.mjs stop                # stop it
node --no-warnings ctl.mjs handover 12 codex   # take task 12 back and give it to Codex
node --no-warnings ctl.mjs workers             # list background agents
node --no-warnings ctl.mjs worker-stop 3       # stop one of them (without a number: all)
node --no-warnings ctl.mjs clear               # forget the current project
```

</details>

<details>
<summary><b>The 17 MCP tools</b></summary>

<br>

| | |
| --- | --- |
| Session | `bridge_session`, `bridge_status`, `register_agent`, `overtime` |
| Messages | `send_message`, `read_messages` |
| Tasks | `delegate_task`, `list_tasks`, `get_task`, `claim_task`, `update_task`, `handover_task`, `wait_for_work`, `worker` |
| Shared | `shared_memory`, `file_lock`, `bridge_cleanup` |

There are two resources as well: `bridge://status` and `bridge://tasks`. Every agent reads this list in every session, so a test keeps it short.

</details>

## Development

```bash
npm test                       # real MCP servers side by side, background agents, the dashboard
node docs/make-picture.mjs     # draw the picture above again
```

Tests use their own database, never `data/bridge.db`. Everything is plain JavaScript on Node's built-in SQLite, so nothing has to be compiled. The server is in `server.mjs`, its data in `store.mjs`, background agents in `worker.mjs`, and the dashboard in `ide-extension/`.

## License

[MIT](./LICENSE)
