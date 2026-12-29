import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeStore } from "./store.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOME = os.homedir();
const REPO_DIR = __dirname;
const SERVER_PATH = path.join(REPO_DIR, "server.mjs");
const NODE_EXE = process.execPath;
const BACKUP_DIR = process.env.BRIDGE_BACKUP_DIR || path.join(REPO_DIR, "backups");
const POINTER_FILE = path.join(HOME, ".agent-bridge.json");

const RULE_START = "<!-- agent-bridge:start -->";
const RULE_END = "<!-- agent-bridge:end -->";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const UNINSTALL = args.includes("--uninstall");
const SKIP_EXT = args.includes("--skip-extension");
const FORCE_ALL = args.includes("--all");

function getArgValue(flag) {
  const idx = args.indexOf(flag);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) {
    return args[idx + 1];
  }
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : null;
}

const requestedAgentsRaw = getArgValue("--agents");
const requestedAgents = requestedAgentsRaw
  ? new Set(requestedAgentsRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
  : null;

function log(msg) {
  console.log(DRY_RUN ? `[dry-run] ${msg}` : msg);
}

function ensureDir(dirPath) {
  if (!DRY_RUN) fs.mkdirSync(dirPath, { recursive: true });
}

function backupFile(filePath) {
  if (DRY_RUN || !fs.existsSync(filePath)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeName = `${path.basename(path.dirname(filePath))}_${path.basename(filePath)}.${stamp}.bak`;
  fs.copyFileSync(filePath, path.join(BACKUP_DIR, safeName));
}

function writeAtomic(filePath, content) {
  if (DRY_RUN) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return fallback;
  return JSON.parse(raw);
}

/** Whether two JSON values are the same, so that files which other programs also write are left alone. */
function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function upsertFencedBlock(filePath, blockBody) {
  const block = `${RULE_START}\n${blockBody.trim()}\n${RULE_END}\n`;
  let existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";

  const startIdx = existing.indexOf(RULE_START);
  const endIdx = existing.indexOf(RULE_END);
  let next;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + RULE_END.length).trimStart();
    next = [before, block.trimEnd(), after].filter(Boolean).join("\n\n") + "\n";
  } else if (existing.includes("# Global Agent Bridge Policy (On-Demand Only)")) {
    // Replace earlier unfenced policy file cleanly with fenced block
    next = block;
  } else {
    const trimmed = existing.trimEnd();
    next = trimmed ? `${trimmed}\n\n${block}` : block;
  }
  if (next === existing) return;

  backupFile(filePath);
  writeAtomic(filePath, next);
}

function removeFencedBlock(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const existing = fs.readFileSync(filePath, "utf8");
  const startIdx = existing.indexOf(RULE_START);
  const endIdx = existing.indexOf(RULE_END);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) return false;
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + RULE_END.length).trimStart();
  const next = [before, after].filter(Boolean).join("\n\n");
  backupFile(filePath);
  writeAtomic(filePath, next ? `${next}\n` : "");
  return true;
}

function tomlString(val) {
  if (!val.includes("'") && !val.includes("\n") && !val.includes("\r")) {
    return `'${val}'`;
  }
  return JSON.stringify(val);
}

/** Takes the bridge out of Codex' settings. What the user allowed for single tools stays with keepTools. */
function removeCodexTomlSection(raw, { keepTools = false } = {}) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const header = trimmed.slice(1, -1).trim();
      skipping =
        header === "mcp_servers.agent_bridge" ||
        header.startsWith("mcp_servers.agent_bridge.");
      if (keepTools && header.startsWith("mcp_servers.agent_bridge.tools.")) skipping = false;
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

function buildCodexTomlBlock() {
  return [
    "[mcp_servers.agent_bridge]",
    `command = ${tomlString(NODE_EXE)}`,
    `args = ['--no-warnings', ${tomlString(SERVER_PATH)}]`,
    "startup_timeout_sec = 30",
    "tool_timeout_sec = 360",
    "",
    "[mcp_servers.agent_bridge.env]",
    'BRIDGE_AGENT_ID = "codex"',
    "",
  ].join("\n");
}

// -------------------- Templates --------------------

function makeGlobalRule(triggerHint) {
  return `# Global Agent Bridge Policy (On-Demand Only)

You have access to the global \`agent_bridge\` MCP server connecting Claude Code (\`claude\`), Gemini/Antigravity (\`gemini\`), and Codex (\`codex\`).

**STRICT ON-DEMAND RULE:**
- Remain **100% dormant** during normal solo sessions. NEVER call any \`agent_bridge\` tool, check messages, register presence, or mention the bridge unless the user explicitly asks you to collaborate, talk, delegate, or orchestrate with Claude/Gemini/Codex (or invokes ${triggerHint}).
- When explicitly invoked, start/join with \`bridge_session(action="start", goal=..., workspace=...)\` (which opens the live IDE dashboard tab), coordinate via \`register_agent\`, \`send_message\`, \`delegate_task\`, \`claim_task\`, \`update_task\`, \`file_lock\`, \`shared_memory\`, and \`wait_for_work\`, and stop immediately if \`session_stopped: true\` or when asked to stop (\`bridge_session(action="stop")\`).`;
}

// What good and bad days with three agents taught us; the same for whoever leads.
const LEADING = `
## Leading well

- **Look at the limits first.** \`bridge_status\` says what everybody has left (\`limits\`) and who is really listening (\`presence\`). Give nobody more than fits into what is left. Your own limit counts too: hand over in time.
- **Small tasks with an end.** One outcome per task, with the files, how to check it, and what not to touch. Two short tasks beat one long one that breaks off half way.
- **One folder per writer.** Two agents that change the same folder get in each other's way. Use a \`git worktree\` for each, or give one of them only reading and testing.
- **Hand over early.** \`handover_task\` as soon as somebody runs low, with notes on what is done, what is open and which files are half finished. \`from_agent\` takes back everything at once. Go on only when the old holder has stopped.
- **Nobody listening?** \`worker(action="start", task_id=..., access="read"|"edit"|"auto", minutes=...)\` runs a task with that agent's command line program and reports back. Only when the user wants the others to work by themselves. Take a smaller \`model\` for simple checks.
- **Let the user see it.** The dashboard shows every step of a \`worker\`. Prefer it to helpers inside your own program, which nobody sees: \`agent="claude"\` with a smaller model works too.
- **Shared memory is for short facts.** \`append\` findings instead of writing everything again, pass \`known_version\` when you read something again, and \`search\` before you ask. Keep \`project/brief\` true: what this project is, how it is tested, what nobody may touch. Every session starts with it.
- **Check what comes back.** A report is a claim. Look at the changes and run the tests before you approve a task in \`review\`.
- **Long reports belong into a file** in the workspace. Send the path and three sentences.
- **Act on \`warnings\` and \`alerts\`** in the answers, and tell the user in one line what you did about them.

## Overtime (\`overtime [hours] <goal>\`)

The user wants the work to go on by itself, also when limits run out. You stay the one who leads.

1. Start a session if none is running. Write the plan: what is left, in order, how each part is checked, when everything is done, and what nobody may do without the user (publishing, deleting, spending). Then \`overtime(action="start", hours=..., access=..., plan=...)\`.
2. Schedule \`wake_prompt\` once for each time in \`wake_ups\` with your own scheduler (Claude Code: CronCreate with \`recurring=false\`). Without one, the bridge starts you in the background. Tell the user once: the PC has to stay on and awake, and this window open.
3. Give work to whoever has the most left: large parts to strong models, checks to small ones. Put \`metadata: { run: { access, minutes, model } }\` on tasks, so that they can start by themselves when a limit is back.
4. Keep the plan true with \`append\` after every finished part. When your own limit gets low, note exactly where you are, hand over what is open, and end your turn. A wake-up brings you back.
5. On a wake-up: \`overtime(action="status")\` first, then check reports, go on with the plan, and schedule the next wake-ups.
6. Don't wait for answers. Put questions into shared memory \`overtime/questions\`, take the safe way, and go on with something else.
7. Everything done, or nothing left that is allowed: \`overtime(action="stop")\`, delete your wake-ups, and tell the user what was done, what wasn't, and the open questions.

## Improve (\`improve\`)

The user wants the bridge itself to learn from this session. Its code is in \`${REPO_DIR.replaceAll("\\", "/")}\`.

1. Run \`node --no-warnings ctl.mjs report\` there: tasks, runs that broke off and why, handovers, and what each tool cost and how often it failed. Add what you saw yourself.
2. Pick at most five changes. Each needs something that really happened as its reason. Taking something away that got in the way counts as much as adding.
3. Look at \`git status\` first and leave changes alone that aren't yours. One commit for each change, written the way the user wants their commits. Test with \`npm test\`, never with \`data/bridge.db\`. Changes to the database only add. Take back what makes a test fail.
4. Never loosen what background agents may do, the limits, or the rule that the bridge sleeps until it is asked for. If that seems needed, propose it instead.
5. Keep it light: the list of tools and these texts are read by every agent (a test watches the size).
6. \`npm run setup\` installs it. Push only if the user has said so. What only concerns the current project belongs into its \`project/brief\`, not into the bridge.
7. Tell the user in a few lines what changed and why, and that open programs need a restart to get it.
`;

const GEMINI_SKILL = `---
name: bridge
description: >-
  On-demand multi-agent collaboration across Claude Code ('claude'), Gemini/Antigravity ('gemini'),
  and Codex ('codex') via the global agent_bridge MCP server. ONLY activate when the user explicitly
  asks to connect, collaborate, delegate, orchestrate, or talk with Claude or Codex (or says "bridge").
---

# Agent Bridge (On-Demand Multi-Agent Orchestration)

Only follow this workflow when the user explicitly requests cross-agent collaboration. Never touch \`agent_bridge\` during normal solo tasks.

## Modes

### 1. Orchestrate (Lead & Delegate)
1. Call \`bridge_session(action="start", goal="<concise goal>", workspace="<current project path>")\` — this automatically opens the live **Agent Bridge** tab in the IDE editor area.
2. Call \`register_agent(role="orchestrator", workspace="<current project path>")\` and \`bridge_status\` to check which peers are online.
3. Put the shared plan/contracts in \`shared_memory\` (\`namespace="plan"\`).
4. Break work into tasks with \`delegate_task\` (\`to="claude"\`, \`to="codex"\`, or \`to="any"\`), using \`depends_on\` for sequential stages and always passing \`workspace\` and relevant \`files\`.
5. Call \`wait_for_work(watch_task_ids=[...], wait_mode="all", timeout_seconds=45)\` (re-calling if \`timed_out: true\`, answering peer questions immediately, and stopping if \`session_stopped: true\`).
6. Synthesize results and call \`bridge_session(action="stop")\` when asked to wrap up.

### 2. Listen (Worker Loop)
1. Call \`bridge_session(action="status")\`; if inactive and the user asked you to start listening, call \`bridge_session(action="start", workspace="<current project path>")\`.
2. Call \`register_agent(role="<implementer|reviewer|worker>", workspace="<current project path>", status="listening")\`.
3. Loop calling \`wait_for_work(timeout_seconds=45)\`. Exit immediately if \`session_stopped: true\`. Claim ready tasks with \`claim_task\`, acquire \`file_lock\` before editing shared files, release locks after editing, and report results with \`update_task\`. When \`your_limits\` gets low, pass the rest on with \`handover_task\` before it breaks off.

### 3. Quick Message or Stop
- Message: \`send_message(to="claude"|"codex"|"all", subject=..., body=...)\`.
- Stop: \`bridge_session(action="stop")\` and \`file_lock(action="release_all")\`.
${LEADING}`;

const CLAUDE_COMMAND = `---
description: On-demand multi-agent collaboration with Gemini and Codex via the global agent_bridge MCP (usage: /bridge [orchestrate <goal> | overtime [hours] <goal> | improve | listen [role] | ask <gemini|codex|all> <msg> | status | stop])
---

Activate the global \`agent_bridge\` MCP for this request: \`$ARGUMENTS\`

Follow these steps based on the user's arguments:

1. **If \`stop\` / \`end\` / \`off\`**:
   - Call \`bridge_session(action="stop")\` and \`file_lock(action="release_all")\`. Confirm the bridge session is stopped.
2. **If \`status\` / \`check\`**:
   - Call \`bridge_status\` and \`read_messages\`, then summarize online peers, unread messages, and active tasks.
3. **If \`listen\` / \`worker\` / \`wait\`**:
   - Call \`bridge_session(action="start", goal="Claude Code listening", workspace="<current workspace>")\` if no session is active yet.
   - Call \`register_agent(role="<requested role or implementer>", workspace="<current workspace>", status="listening")\`.
   - Call \`wait_for_work(timeout_seconds=45)\` in a loop. Exit immediately if \`session_stopped: true\`. Claim ready tasks with \`claim_task\`, acquire \`file_lock\` before editing files, release locks after editing, and report results with \`update_task\`. When \`your_limits\` gets low, pass the rest on with \`handover_task\` before it breaks off.
4. **If \`ask <target> <message>\` or general message**:
   - Ensure session is active and send via \`send_message\`.
5. **If \`orchestrate <goal>\` or any collaborative task**:
   - Call \`bridge_session(action="start", goal="<goal>", workspace="<current workspace>")\`.
   - Register as \`orchestrator\` with \`register_agent\`, save the plan to \`shared_memory\`, delegate subtasks to \`gemini\` and/or \`codex\` with \`delegate_task\` (passing \`workspace\`, \`files\`, and \`depends_on\`), wait with \`wait_for_work(watch_task_ids=..., wait_mode="all")\`, and synthesize final results.
6. **If \`handover [to]\` / \`take back <agent>\`**:
   - Pass on what you have, or take back what that agent has, with \`handover_task\` and notes on the state of the work.
7. **If \`overtime\` or \`improve\`**: follow the part with that name below.
${LEADING}`;

const CODEX_SKILL = `---
name: bridge
description: >-
  On-demand multi-agent collaboration with Claude Code ('claude') and Gemini/Antigravity ('gemini')
  via the global agent_bridge MCP server. ONLY use when the user explicitly asks to collaborate,
  delegate, orchestrate, talk with Claude/Gemini, or invokes $bridge.
---

# Agent Bridge (On-Demand Multi-Agent Orchestration)

Only use \`agent_bridge\` tools when explicitly requested by the user. Stay completely dormant during normal solo sessions.

## Modes

### 1. Listen (Worker / Reviewer Loop)
1. Call \`bridge_session(action="status")\`; if inactive, call \`bridge_session(action="start", goal="Codex listening", workspace="<current project path>")\`.
2. Call \`register_agent(role="<reviewer|tester|implementer>", workspace="<current project path>", status="listening")\`.
3. Loop calling \`wait_for_work(timeout_seconds=45)\`.
   - Stop immediately if \`session_stopped: true\`.
   - For \`unread_messages\`, read and respond via \`send_message\`.
   - For \`ready_tasks\`, call \`claim_task\`, acquire \`file_lock\` before editing shared files, complete the work/tests/review, release locks, and call \`update_task(status="completed"|"review"|"blocked", result=..., artifacts=...)\`. When \`your_limits\` gets low, pass the rest on with \`handover_task\` before it breaks off.

### 2. Orchestrate (Lead & Delegate)
1. Call \`bridge_session(action="start", goal="<concise goal>", workspace="<current project path>")\`.
2. Call \`register_agent(role="orchestrator", workspace="<current project path>")\` and \`bridge_status\`.
3. Write shared plans/specs to \`shared_memory\` (\`namespace="plan"\`).
4. Delegate tasks to \`claude\` and/or \`gemini\` via \`delegate_task\` (always include \`workspace\`, \`files\`, and \`depends_on\` where needed).
5. Wait with \`wait_for_work(watch_task_ids=[...], wait_mode="all", timeout_seconds=45)\` and synthesize the final output.

### 3. Quick Message or Stop
- Message: \`send_message(to="claude"|"gemini"|"all", subject=..., body=...)\`.
- Stop: \`bridge_session(action="stop")\` and \`file_lock(action="release_all")\`.
${LEADING}`;

// -------------------- Client Installers --------------------

function shouldConfigure(agent) {
  if (requestedAgents) return requestedAgents.has(agent);
  if (FORCE_ALL) return true;
  if (agent === "gemini") {
    return (
      fs.existsSync(path.join(HOME, ".gemini")) ||
      fs.existsSync(path.join(HOME, ".antigravity"))
    );
  }
  if (agent === "claude") {
    return (
      fs.existsSync(path.join(HOME, ".claude")) ||
      fs.existsSync(path.join(HOME, ".claude.json"))
    );
  }
  if (agent === "codex") {
    return fs.existsSync(path.join(HOME, ".codex"));
  }
  return false;
}

function configureGemini() {
  const mcpPaths = [
    path.join(HOME, ".gemini", "config", "mcp_config.json"),
    path.join(HOME, ".gemini", "settings.json"),
  ];

  for (const cfgPath of mcpPaths) {
    const isSettings = cfgPath.endsWith("settings.json");
    if (isSettings && !fs.existsSync(cfgPath) && !FORCE_ALL) continue;

    if (UNINSTALL) {
      if (!fs.existsSync(cfgPath)) continue;
      const d = readJsonSafe(cfgPath, {});
      if (d.mcpServers?.agent_bridge) {
        delete d.mcpServers.agent_bridge;
        backupFile(cfgPath);
        writeAtomic(cfgPath, JSON.stringify(d, null, 2) + "\n");
        log(`Removed agent_bridge from ${cfgPath}`);
      }
    } else {
      const d = readJsonSafe(cfgPath, {});
      if (!d.mcpServers || typeof d.mcpServers !== "object") d.mcpServers = {};
      const entry = {
        command: NODE_EXE,
        args: ["--no-warnings", SERVER_PATH],
        env: { BRIDGE_AGENT_ID: "gemini" },
      };
      if (sameJson(d.mcpServers.agent_bridge, entry)) {
        log(`Gemini MCP is up to date in ${cfgPath}`);
        continue;
      }
      d.mcpServers.agent_bridge = entry;
      backupFile(cfgPath);
      writeAtomic(cfgPath, JSON.stringify(d, null, 2) + "\n");
      log(`Configured Gemini MCP in ${cfgPath}`);
    }
  }

  const ruleFiles = [
    path.join(HOME, ".gemini", "config", "GEMINI.md"),
    path.join(HOME, ".gemini", "GEMINI.md"),
  ];
  const skillFile = path.join(HOME, ".gemini", "config", "skills", "bridge", "SKILL.md");

  if (UNINSTALL) {
    for (const rf of ruleFiles) {
      if (removeFencedBlock(rf)) log(`Removed bridge policy from ${rf}`);
    }
    if (fs.existsSync(skillFile) && !DRY_RUN) {
      fs.rmSync(path.dirname(skillFile), { recursive: true, force: true });
      log(`Removed ${path.dirname(skillFile)}`);
    }
  } else {
    for (const rf of ruleFiles) {
      upsertFencedBlock(rf, makeGlobalRule("`bridge` / `/bridge`"));
      log(`Installed dormant-by-default rule in ${rf}`);
    }
    writeAtomic(skillFile, GEMINI_SKILL);
    log(`Installed Antigravity skill at ${skillFile}`);
  }
}

function configureClaude() {
  const claudeJson = path.join(HOME, ".claude.json");
  const claudeSettings = path.join(HOME, ".claude", "settings.json");
  const claudeMd = path.join(HOME, ".claude", "CLAUDE.md");
  const claudeCmd = path.join(HOME, ".claude", "commands", "bridge.md");
  const statusLineScript = path.join(REPO_DIR, "claude-statusline.mjs").replace(/\\/g, "/");
  // Plain `node` first: PowerShell would treat a leading quoted path as a string, not a command.
  const statusLineCmd = `node --no-warnings "${statusLineScript}"`;

  if (UNINSTALL) {
    if (fs.existsSync(claudeJson)) {
      const d = readJsonSafe(claudeJson, {});
      if (d.mcpServers?.agent_bridge) {
        delete d.mcpServers.agent_bridge;
        backupFile(claudeJson);
        writeAtomic(claudeJson, JSON.stringify(d, null, 2) + "\n");
        log(`Removed agent_bridge from ${claudeJson}`);
      }
    }
    if (fs.existsSync(claudeSettings)) {
      const s = readJsonSafe(claudeSettings, {});
      if (String(s?.statusLine?.command || "").includes("claude-statusline.mjs")) {
        delete s.statusLine;
        backupFile(claudeSettings);
        writeAtomic(claudeSettings, JSON.stringify(s, null, 2) + "\n");
        log(`Removed Agent Bridge statusLine from ${claudeSettings}`);
      }
    }
    if (removeFencedBlock(claudeMd)) log(`Removed bridge policy from ${claudeMd}`);
    if (fs.existsSync(claudeCmd) && !DRY_RUN) {
      fs.unlinkSync(claudeCmd);
      log(`Removed ${claudeCmd}`);
    }
    return;
  }

  const d = readJsonSafe(claudeJson, {});
  if (!d.mcpServers || typeof d.mcpServers !== "object") d.mcpServers = {};
  const entry = {
    type: "stdio",
    command: NODE_EXE,
    args: ["--no-warnings", SERVER_PATH],
    env: { BRIDGE_AGENT_ID: "claude" },
  };
  // Claude Code writes this file all the time while it runs, so touch it only when needed
  if (sameJson(d.mcpServers.agent_bridge, entry)) {
    log(`Claude Code MCP is up to date in ${claudeJson}`);
  } else {
    d.mcpServers.agent_bridge = entry;
    backupFile(claudeJson);
    writeAtomic(claudeJson, JSON.stringify(d, null, 2) + "\n");
    log(`Configured Claude Code MCP in ${claudeJson}`);
  }

  const s = readJsonSafe(claudeSettings, {});
  if (String(s?.statusLine?.command || "").includes(statusLineScript)) {
    log(`Claude Code statusLine is up to date in ${claudeSettings}`);
  } else if (!s.statusLine || String(s?.statusLine?.command || "").includes("claude-statusline.mjs")) {
    s.statusLine = { type: "command", command: statusLineCmd };
    backupFile(claudeSettings);
    writeAtomic(claudeSettings, JSON.stringify(s, null, 2) + "\n");
    log(`Configured Claude Code statusLine telemetry in ${claudeSettings}`);
  } else {
    log(`Preserved existing custom statusLine in ${claudeSettings}`);
  }

  upsertFencedBlock(claudeMd, makeGlobalRule("`/bridge`"));
  log(`Installed dormant-by-default rule in ${claudeMd}`);

  writeAtomic(claudeCmd, CLAUDE_COMMAND);
  log(`Installed Claude Code slash command at ${claudeCmd}`);
}

function configureCodex() {
  const codexToml = path.join(HOME, ".codex", "config.toml");
  const codexAgentsMd = path.join(HOME, ".codex", "AGENTS.md");
  const codexSkill = path.join(HOME, ".codex", "skills", "bridge", "SKILL.md");

  if (UNINSTALL) {
    if (fs.existsSync(codexToml)) {
      const raw = fs.readFileSync(codexToml, "utf8");
      const cleaned = removeCodexTomlSection(raw);
      if (cleaned !== raw) {
        backupFile(codexToml);
        writeAtomic(codexToml, cleaned);
        log(`Removed [mcp_servers.agent_bridge] from ${codexToml}`);
      }
    }
    if (removeFencedBlock(codexAgentsMd)) log(`Removed bridge policy from ${codexAgentsMd}`);
    if (fs.existsSync(codexSkill) && !DRY_RUN) {
      fs.rmSync(path.dirname(codexSkill), { recursive: true, force: true });
      log(`Removed ${path.dirname(codexSkill)}`);
    }
    return;
  }

  const existing = fs.existsSync(codexToml) ? fs.readFileSync(codexToml, "utf8") : "";
  const base = existing ? removeCodexTomlSection(existing, { keepTools: true }).trimEnd() : "";
  const next = (base ? `${base}\n\n` : "") + buildCodexTomlBlock();
  if (existing.replace(/\r\n/g, "\n").includes(buildCodexTomlBlock().trim())) {
    log(`Codex MCP is up to date in ${codexToml}`);
  } else {
    backupFile(codexToml);
    writeAtomic(codexToml, next);
    log(`Configured Codex MCP in ${codexToml}`);
  }

  upsertFencedBlock(codexAgentsMd, makeGlobalRule("`$bridge`"));
  log(`Installed dormant-by-default rule in ${codexAgentsMd}`);

  writeAtomic(codexSkill, CODEX_SKILL);
  log(`Installed Codex skill at ${codexSkill}`);
}

function configureIdeExtension() {
  if (SKIP_EXT) {
    log("Skipping IDE extension installation (--skip-extension).");
    return;
  }

  const srcDir = path.join(REPO_DIR, "ide-extension");
  const pkg = readJsonSafe(path.join(srcDir, "package.json"), {});
  const extId = `${pkg.publisher}.${pkg.name}`;
  const folderName = `${extId}-${pkg.version}`;

  const ideRoots = [
    { label: "Antigravity IDE", dir: path.join(HOME, ".antigravity-ide", "extensions") },
    { label: "Antigravity", dir: path.join(HOME, ".antigravity", "extensions") },
    { label: "VS Code", dir: path.join(HOME, ".vscode", "extensions") },
    { label: "Cursor", dir: path.join(HOME, ".cursor", "extensions") },
  ];

  for (const { label, dir } of ideRoots) {
    if (!fs.existsSync(dir)) continue;
    const targetDir = path.join(dir, folderName);
    const idxPath = path.join(dir, "extensions.json");

    if (UNINSTALL) {
      if (fs.existsSync(targetDir) && !DRY_RUN) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      }
      if (fs.existsSync(idxPath)) {
        const entries = readJsonSafe(idxPath, []);
        const filtered = entries.filter(
          (e) => String(e?.identifier?.id || "").toLowerCase() !== extId.toLowerCase()
        );
        if (filtered.length !== entries.length) {
          backupFile(idxPath);
          writeAtomic(idxPath, JSON.stringify(filtered, null, 2));
        }
      }
      log(`Uninstalled IDE dashboard extension from ${label}`);
      continue;
    }

    if (!DRY_RUN) {
      // This version and older ones: two at once would open two dashboards
      const mine = new RegExp(`^${extId.replace(/[.]/g, "\\.")}-\\d+\\.\\d+\\.\\d+$`, "i");
      for (const name of fs.readdirSync(dir)) {
        if (mine.test(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      }
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(path.join(srcDir, "package.json"), path.join(targetDir, "package.json"));
      fs.copyFileSync(path.join(srcDir, "extension.js"), path.join(targetDir, "extension.js"));
    }

    const entries = fs.existsSync(idxPath) ? readJsonSafe(idxPath, []) : [];
    const filtered = entries.filter(
      (e) => String(e?.identifier?.id || "").toLowerCase() !== extId.toLowerCase()
    );

    let posixPath = "/" + targetDir.replace(/\\/g, "/").replace(/^\/+/, "");
    if (/^\/[A-Z]:\//.test(posixPath)) {
      posixPath = "/" + posixPath[1].toLowerCase() + posixPath.slice(2);
    }

    const known = entries.find((e) => String(e?.identifier?.id || "").toLowerCase() === extId.toLowerCase());
    if (known?.version === pkg.version && known?.relativeLocation === folderName && filtered.length === entries.length - 1) {
      log(`Updated the IDE dashboard extension in ${label}`);
      continue;
    }

    filtered.push({
      identifier: { id: extId },
      version: pkg.version,
      location: { $mid: 1, path: posixPath, scheme: "file" },
      relativeLocation: folderName,
      metadata: {
        installedTimestamp: Date.now(),
        pinned: false,
        source: "vsix",
        isApplicationScoped: false,
        isMachineScoped: false,
        isBuiltin: false,
      },
    });

    backupFile(idxPath);
    writeAtomic(idxPath, JSON.stringify(filtered, null, 2));
    log(`Installed IDE dashboard extension into ${label} (${targetDir})`);
  }
}

function main() {
  console.log(UNINSTALL ? "=== Agent Bridge MCP Uninstall ===" : "=== Agent Bridge MCP Global Setup ===");
  console.log(`Repo dir : ${REPO_DIR}`);
  console.log(`Node bin : ${NODE_EXE}`);

  const activeTargets = [];
  for (const agent of ["gemini", "claude", "codex"]) {
    if (shouldConfigure(agent)) activeTargets.push(agent);
  }

  if (activeTargets.length === 0) {
    console.log("No supported agent configs detected. Pass --all or --agents claude,gemini,codex to create them.");
    return;
  }

  console.log(`Targets  : ${activeTargets.join(", ")}\n`);

  if (activeTargets.includes("gemini")) configureGemini();
  if (activeTargets.includes("claude")) configureClaude();
  if (activeTargets.includes("codex")) configureCodex();
  configureIdeExtension();

  if (UNINSTALL) {
    if (fs.existsSync(POINTER_FILE) && !DRY_RUN) {
      fs.unlinkSync(POINTER_FILE);
      log(`Removed ${POINTER_FILE}`);
    }
    console.log("\nUninstall complete. Reload your IDE window to apply.");
    return;
  }

  writeAtomic(
    POINTER_FILE,
    JSON.stringify({ bridgeDir: REPO_DIR, nodePath: NODE_EXE }, null, 2) + "\n"
  );
  log(`Wrote pointer file ${POINTER_FILE}`);

  if (!DRY_RUN) {
    const store = new BridgeStore();
    store.writeLiveState();
    store.close();
  }

  console.log("\nSetup complete!");
  console.log("Next step: Reload your IDE window (Ctrl+Shift+P -> Developer: Reload Window).");
  console.log("Bridge stays 100% dormant until you run /bridge (Claude), $bridge (Codex), or ask Gemini to collaborate.");
}

main();
