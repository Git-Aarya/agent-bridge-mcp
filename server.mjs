import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  BridgeStore,
  normalizeAgentId,
  normalizeChannel,
} from "./store.mjs";
import { readLimits } from "./usage.mjs";
import { ACCESS } from "./agent-cli.mjs";
import { runApart, startWorker } from "./launch.mjs";
import { cronOf, wakePrompt, wakeTimes } from "./overtime.mjs";

const LISTEN_HINT = {
  claude: "type '/bridge listen' in Claude Code",
  codex: "type '$bridge listen' in Codex",
  gemini: "write 'Listen on the bridge' to Gemini",
};

const AGENT_ID = normalizeAgentId(process.env.BRIDGE_AGENT_ID || "agent", {
  allowWildcard: false,
  fallback: "agent",
});
const SESSION_ID = `${AGENT_ID}-${process.pid}`;
const OWN_CHANNEL = process.env.BRIDGE_CHANNEL ? normalizeChannel(process.env.BRIDGE_CHANNEL) : "";
const INITIAL_WORKSPACE = process.env.BRIDGE_WORKSPACE || process.cwd();

const store = new BridgeStore();

/** Where things go: into the project of the running session, or of the folder when none is running. */
function room(channel, workspace = "") {
  if (channel) return normalizeChannel(channel);
  if (OWN_CHANNEL) return OWN_CHANNEL;
  const session = store.getBridgeSession();
  return (!session.active && workspace && store.useProject(workspace)) || session.channel;
}

const INSTRUCTIONS = [
  `Agent Bridge: you are '${AGENT_ID}'. It connects Claude Code ('claude'), Codex ('codex') and Gemini ('gemini').`,
  "ON DEMAND ONLY: never call these tools or mention the bridge unless the user asks you to work with the other agents, or invokes /bridge or $bridge.",
  "When they do:",
  "1. bridge_session(action='start', goal, workspace), then register_agent with your role. Every project has its own tasks, messages and shared memory.",
  "2. Look at 'limits' in bridge_status before you give work away, and act on 'warnings' and 'alerts' in answers.",
  "3. delegate_task with files and a clear end; worker(action='start') runs a task in the background when that agent isn't listening. The user sees these live, unlike helpers inside your own program.",
  "4. wait_for_work wakes you for messages, tasks and results. Check results before you approve them.",
  "5. As a worker: claim_task, file_lock before editing shared files, update_task with the result. Running low: handover_task in time.",
  "6. When the user wants to stop: bridge_session(action='stop').",
].join("\n");

// Lists that stay in an answer when they are empty, because callers look at them
const KEPT_LISTS = new Set([
  "online_agents", "active_tasks", "alerts", "messages", "tasks", "entries", "locks", "workers",
  "unread_messages", "ready_tasks", "watched_tasks",
]);
// Entries of the shared memory are read in parts of this many characters
const LONG_ENTRY = 8000;
const SAYS_NOTHING = { channel: "default", priority: "normal" };

/** Every answer costs the agent that reads it, so leave out what says nothing. */
function lean(value) {
  if (Array.isArray(value)) return value.map(lean);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === null || v === undefined || v === "" || SAYS_NOTHING[key] === v) continue;
    if (Array.isArray(v) && v.length === 0 && !KEPT_LISTS.has(key)) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    out[key] = key === "metadata" ? v : lean(v);
  }
  return out;
}

function jsonText(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(lean(payload)),
      },
    ],
  };
}

const limitsMemo = new Map();
/** What an agent has left; looked up at most every few seconds, because waiting asks all the time. */
function limitsOf(agentId) {
  const known = limitsMemo.get(agentId);
  if (known && Date.now() - known.at < 5000) return known.limits;
  const limits = readLimits(agentId);
  limitsMemo.set(agentId, { at: Date.now(), limits });
  return limits;
}

/** What this agent has left, for its own answers, with a word of warning when it gets low. */
function ownLimits() {
  const limits = limitsOf(AGENT_ID);
  if (!limits) return {};
  const problem = store.usageProblem(limits);
  return {
    your_limits: limits.text,
    ...(problem
      ? {
          warnings: [
            problem.stop
              ? "Your limit is nearly used up. Stop now: pass this on with handover_task, with notes on what is done and which files are half finished."
              : "Your limit is getting low. Finish what you have, take nothing large, and pass the rest on with handover_task before it breaks off.",
          ],
        }
      : {}),
  };
}

function touch(statusOverride) {
  if (statusOverride) {
    store.upsertSession({
      sessionId: SESSION_ID,
      agentId: AGENT_ID,
      status: statusOverride,
      pid: process.pid,
    });
  }
  store.touchSession(SESSION_ID, AGENT_ID, {
    workspace: INITIAL_WORKSPACE,
    channel: OWN_CHANNEL || "default",
    pid: process.pid,
    call: true,
  });
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

const server = new McpServer(
  {
    name: "agent-bridge",
    version: "1.3.0",
  },
  {
    instructions: INSTRUCTIONS,
  }
);

// Every tool: note what it costs and how it fails, for the report that '/bridge improve' starts from
const register = server.registerTool.bind(server);
server.registerTool = (name, spec, handler) =>
  register(name, spec, async (...given) => {
    const answer = await handler(...given);
    try {
      const text = answer.content?.[0]?.text || "";
      const error = text.startsWith('{"ok":false') ? JSON.parse(text).error || "refused" : "";
      store.countCall({ agentId: AGENT_ID, tool: name, characters: text.length, error });
    } catch {
      // counting must never break an answer
    }
    return answer;
  });

// -------------------- Tools --------------------

server.registerTool(
  "bridge_session",
  {
    title: "Start / Stop On-Demand Bridge Session",
    description:
      "Start, stop or look at a session of several agents. Only when the user asks for it. Starting opens the live dashboard in the editor. A folder of another project gets a session of its own; the same project goes on with its shared memory and open tasks.",
    inputSchema: {
      action: z
        .enum(["start", "stop", "status"])
        .describe("What to do."),
      goal: z
        .string()
        .optional()
        .describe("Short title, shown in the dashboard."),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project directory being worked on."),
      channel: z.string().optional(),
      clear_previous: z
        .boolean()
        .optional()
        .describe("Forget everything about this project first: tasks, messages and shared memory (default false)."),
      policy: z
        .record(z.any())
        .optional()
        .describe("Rules for everybody, shown with every claimed task, e.g. { git_commit_owner, forbidden_terms, usage_guard: { warn_below: 15, stop_below: 5 } } (percent left of a limit)."),
      take_over: z
        .boolean()
        .optional()
        .describe("Replace goal, workspace and policy of a session that another agent started. Without it you join that session and leave it as it is."),
      release_locks: z
        .boolean()
        .optional()
        .describe("When stopping, release all active file locks (default true)."),
    },
  },
  async ({ action, goal, workspace, channel, clear_previous, policy, take_over, release_locks }) => {
    touch();
    if (action === "start") {
      const session = store.startBridgeSession({
        agentId: AGENT_ID,
        goal: goal || "",
        workspace: workspace || "",
        channel: channel || OWN_CHANNEL,
        policy: policy ?? null,
        clearPrevious: Boolean(clear_previous),
        takeOver: Boolean(take_over),
        sessionId: SESSION_ID,
      });
      if (session.refused) {
        return jsonText({ ok: false, error: `Others are at work on '${session.project?.name || session.workspace}' (${session.goal}). Ask the user; take_over=true ends that session and starts this one.` });
      }
      // Being here counts as taking part
      touch();
      const { overtime, ...shown } = session;
      const entries = store.listMemory({ channel: session.channel });
      return jsonText({
        ok: true,
        action: "start",
        session: { ...shown, project: session.project?.name },
        project_brief: store.projectBrief(session.channel),
        shared_memory_keys: entries.map((m) => `${m.namespace}/${m.key} (${m.length} characters)`),
        ...(session.joined
          ? { hint: `You joined the session of '${session.started_by}'. Its goal, workspace and policy stay as they are; pass take_over=true only if the user wants you to lead.` }
          : {}),
      });
    }
    if (action === "stop") {
      const session = store.stopBridgeSession({
        agentId: AGENT_ID,
        releaseLocks: release_locks ?? true,
      });
      return jsonText({ ok: true, action: "stop", session });
    }
    return jsonText({ ok: true, action: "status", session: store.getBridgeSession() });
  }
);

server.registerTool(
  "bridge_status",
  {
    title: "Bridge Status",
    description:
      "Who is there and listening, what is left of everybody's limits, open tasks, background workers, locks, keys of the shared memory, and alerts about what needs you.",
    inputSchema: {
      channel: z.string().optional(),
      all_channels: z
        .boolean()
        .optional()
        .describe("If true, inspect messages and tasks across all channels."),
      compact: z
        .boolean()
        .optional()
        .describe("Return compact task summaries without full instructions blobs (default true)."),
      include_usage: z
        .boolean()
        .optional()
        .describe("Include local + reported AI usage limits and context window telemetry (default false)."),
    },
  },
  async ({ channel, all_channels, compact, include_usage }) => {
    touch();
    const ch = room(channel);
    const snapshot = store.getSnapshot({
      agentId: AGENT_ID,
      channel: ch,
      allChannels: Boolean(all_channels),
      compact: compact ?? true,
      includeUsage: Boolean(include_usage),
    });
    return jsonText({
      session_id: SESSION_ID,
      ...(compact === false ? { db_path: store.dbPath } : {}),
      ...snapshot,
    });
  }
);

server.registerTool(
  "register_agent",
  {
    title: "Register Agent Presence",
    description:
      "Tell the others your role, folder and state.",
    inputSchema: {
      role: z
        .string()
        .optional()
        .describe("Your role, e.g. 'orchestrator', 'architect', 'implementer', 'reviewer', 'tester'."),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project directory you are currently working in."),
      capabilities: z
        .array(z.string())
        .optional()
        .describe("Optional list of strengths/capabilities, e.g. ['rust', 'ui-review', 'testing']."),
      status: z
        .enum(["online", "idle", "busy", "listening"])
        .optional()
        .describe("Current availability status."),
      channel: z.string().optional(),
      display_name: z
        .string()
        .optional()
        .describe("Optional friendly label, e.g. 'Claude Code (Opus)'."),
      progress_note: z
        .string()
        .optional()
        .describe("Optional live progress note shown on your agent card in the dashboard."),
      usage: z
        .record(z.any())
        .optional()
        .describe("Your own numbers, if you know them: { model, context_used, context_limit }."),
    },
  },
  async ({ role, workspace, capabilities, status, channel, display_name, progress_note, usage }) => {
    const session = store.upsertSession({
      sessionId: SESSION_ID,
      agentId: AGENT_ID,
      displayName: display_name,
      role,
      capabilities,
      workspace,
      channel,
      status: status || "online",
      progressNote: progress_note,
      usage,
      pid: process.pid,
    });
    touch();
    const peers = store.listAgents({ includeOffline: false });
    if (store.getBridgeSession().active) store.writeLiveState();
    return jsonText({
      ok: true,
      your_session: { session_id: session.session_id, agent_id: session.agent_id, role: session.role, status: session.status },
      online_agents: peers
        .filter((a) => a.session_id !== SESSION_ID)
        .map(({ agent_id, role, presence, current_task_id, workspace: folder }) => ({ agent_id, role, presence, current_task_id, workspace: folder })),
      ...ownLimits(),
    });
  }
);

server.registerTool(
  "send_message",
  {
    title: "Send Message to Peer Agent",
    description:
      "Send a message to 'claude', 'gemini', 'codex' or 'all'.",
    inputSchema: {
      to: z
        .string()
        .describe("Recipient agent: 'claude', 'gemini', 'codex', or 'all' (broadcast)."),
      body: z.string().min(1).describe("Message content."),
      subject: z.string().optional().describe("Short subject line."),
      thread_id: z
        .string()
        .optional()
        .describe("Optional thread identifier to group related messages."),
      reply_to: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional message ID you are replying to."),
      task_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional task ID this message relates to."),
      priority: z
        .enum(["low", "normal", "high", "urgent"])
        .optional()
        .describe("Message priority (default 'normal')."),
      channel: z.string().optional(),
      metadata: z
        .record(z.any())
        .optional()
        .describe("Optional structured JSON metadata."),
    },
  },
  async ({ to, body, subject, thread_id, reply_to, task_id, priority, channel, metadata }) => {
    touch();
    const message = store.sendMessage({
      sender: AGENT_ID,
      recipient: to,
      body,
      subject,
      threadId: thread_id,
      replyTo: reply_to,
      taskId: task_id,
      priority: priority || "normal",
      channel: room(channel),
      metadata: metadata || {},
    });
    store.writeLiveState();
    const presence = message.to === "all" ? "" : store.bestPresence(message.to);
    return jsonText({
      ok: true,
      message: { id: message.id, to: message.to, thread_id: message.thread_id, subject: message.subject },
      ...(["open", "offline"].includes(presence) && LISTEN_HINT[message.to]
        ? { warnings: [`${message.to} isn't listening, so it will read this only when it uses the bridge again. To change that, ${LISTEN_HINT[message.to]}.`] }
        : {}),
    });
  }
);

server.registerTool(
  "read_messages",
  {
    title: "Read Messages",
    description:
      "Read messages addressed to you or broadcast to 'all'. Defaults to unread messages only and marks them read.",
    inputSchema: {
      unread_only: z
        .boolean()
        .optional()
        .describe("Return only unread messages (default true)."),
      from: z
        .string()
        .optional()
        .describe("Filter by sender ('claude', 'gemini', 'codex')."),
      thread_id: z.string().optional().describe("Filter by thread_id."),
      task_id: z.number().int().positive().optional().describe("Filter by linked task_id."),
      include_sent: z
        .boolean()
        .optional()
        .describe("Include messages you sent (useful when viewing full thread history)."),
      include_all_agents: z
        .boolean()
        .optional()
        .describe("Include messages between all peer agents in the channel (useful for orchestrators auditing handoffs)."),
      order: z
        .enum(["asc", "desc"])
        .optional()
        .describe("Sort order by message ID. Defaults to 'asc' when unread_only=true, 'desc' (newest first) when unread_only=false."),
      mark_read: z
        .boolean()
        .optional()
        .describe("Mark returned messages as read for you (default true)."),
      full: z
        .boolean()
        .optional()
        .describe("Return whole message texts. Default true for unread messages, false (first 400 characters) when looking back with unread_only=false."),
      limit: z.number().int().min(1).max(200).optional().describe("Max messages to return (default 30)."),
      channel: z.string().optional(),
      all_channels: z.boolean().optional().describe("Read across all channels."),
    },
  },
  async ({
    full,
    unread_only,
    from,
    thread_id,
    task_id,
    include_sent,
    include_all_agents,
    order,
    mark_read,
    limit,
    channel,
    all_channels,
  }) => {
    touch();
    const messages = store.readMessages({
      agentId: AGENT_ID,
      channel: room(channel),
      allChannels: Boolean(all_channels),
      unreadOnly: unread_only ?? true,
      from: from || null,
      threadId: thread_id || null,
      taskId: task_id ?? null,
      includeSent: Boolean(include_sent),
      includeAllAgents: Boolean(include_all_agents),
      order: order || null,
      limit: limit || 30,
      markRead: mark_read ?? true,
    });
    const whole = full ?? unread_only ?? true;
    return jsonText({
      agent: AGENT_ID,
      count: messages.length,
      messages: messages.map(({ read, metadata, ...m }) => ({
        ...m,
        ...(whole || m.body.length <= 400 ? {} : { body: `${m.body.slice(0, 400)}…`, cut: true }),
        ...(metadata?.auto_notification ? {} : { metadata }),
      })),
    });
  }
);

server.registerTool(
  "delegate_task",
  {
    title: "Delegate Task to Peer Agent",
    description:
      "Give a task to 'claude', 'gemini', 'codex' or 'any', with subtasks (parent_task_id) and an order (depends_on).",
    inputSchema: {
      to: z
        .string()
        .describe("Target agent: 'claude', 'gemini', 'codex', or 'any' (open queue)."),
      title: z.string().min(1).describe("Concise task title."),
      instructions: z
        .string()
        .min(1)
        .describe("Detailed task instructions, context, and acceptance criteria."),
      workspace: z
        .string()
        .optional()
        .describe("Project directory path where the work should happen."),
      files: z
        .array(z.string())
        .optional()
        .describe("Relevant file paths for the assignee to inspect or modify."),
      priority: z
        .enum(["low", "normal", "high", "urgent"])
        .optional()
        .describe("Task priority (default 'normal')."),
      parent_task_id: z
        .number()
        .int()
        .positive()
        .optional()
        .describe("Optional parent task ID if this is a subtask."),
      depends_on: z
        .array(z.number().int().positive())
        .optional()
        .describe("Optional task IDs that must complete before this task becomes ready."),
      channel: z.string().optional(),
      metadata: z.record(z.any()).optional().describe("Free notes. { run: { access, minutes, model } } says how overtime may run it in the background."),
    },
  },
  async ({
    to,
    title,
    instructions,
    workspace,
    files,
    priority,
    parent_task_id,
    depends_on,
    channel,
    metadata,
  }) => {
    touch();
    const task = store.delegateTask({
      createdBy: AGENT_ID,
      to,
      title,
      instructions,
      workspace: workspace || "",
      files: files || [],
      priority: priority || "normal",
      parentTaskId: parent_task_id ?? null,
      dependsOn: depends_on || [],
      channel: room(channel, workspace),
      metadata: metadata || {},
    });
    store.writeLiveState();
    return jsonText({
      ok: true,
      task: {
        id: task.id,
        title: task.title,
        assigned_to: task.assigned_to,
        status: task.status,
        ready: task.ready,
        pending_dependencies: task.pending_dependencies,
      },
      warnings: delegationWarnings(task),
    });
  }
);

/** What stands in the way of a task that was just given to somebody. */
function delegationWarnings(task) {
  const who = task.assigned_to;
  const warnings = [];
  const missing = task.pending_dependencies.filter((d) => d.status === "missing").map((d) => `#${d.id}`);
  if (missing.length > 0) warnings.push(`There is no task ${missing.join(", ")}, so this one can never become ready.`);
  if (who === "any" || who === AGENT_ID) return warnings;
  const problem = store.usageProblem(readLimits(who));
  if (problem) {
    warnings.push(
      problem.stop
        ? `${problem.text}, so it can't claim this now. Wait for the reset, or give it to somebody else with handover_task.`
        : `${problem.text}. Only a small task fits into that.`
    );
  }
  const presence = store.bestPresence(who);
  if (["open", "active", "offline"].includes(presence) && !problem?.stop) {
    warnings.push(
      `${who} isn't listening (${presence}), so nobody picks this up by itself. ${LISTEN_HINT[who] ? `Ask the user to ${LISTEN_HINT[who]}, or ` : "You can "}run it in the background: worker(action='start', task_id=${task.id}, access='read'|'edit'|'auto').`
    );
  }
  return warnings;
}

server.registerTool(
  "list_tasks",
  {
    title: "List Tasks",
    description:
      "List tasks, filtered.",
    inputSchema: {
      assignee: z
        .string()
        .optional()
        .describe("'me', 'mine_only', 'all', 'claude', 'gemini', 'codex', or 'any' (default 'all')."),
      created_by: z.string().optional().describe("Filter by task creator agent ID."),
      status: z
        .enum(["active", "pending", "in_progress", "blocked", "review", "completed", "failed", "cancelled"])
        .optional()
        .describe("Filter by status ('active' returns pending/in_progress/blocked/review)."),
      parent_task_id: z.number().int().positive().optional().describe("Filter subtasks of a parent task."),
      ready_only: z
        .boolean()
        .optional()
        .describe("If true, only return pending tasks whose dependencies are all completed."),
      compact: z
        .boolean()
        .optional()
        .describe("Return compact summaries without full instructions text (default true). Use get_task(task_id) for full instructions."),
      limit: z.number().int().min(1).max(200).optional().describe("Max tasks to return (default 50)."),
      channel: z.string().optional(),
      all_channels: z.boolean().optional().describe("List tasks across all channels."),
    },
  },
  async ({
    assignee,
    created_by,
    status,
    parent_task_id,
    ready_only,
    compact,
    limit,
    channel,
    all_channels,
  }) => {
    touch();
    const tasks = store.listTasks({
      agentId: AGENT_ID,
      channel: room(channel),
      allChannels: Boolean(all_channels),
      assignee: assignee || "all",
      createdBy: created_by || null,
      status: status || null,
      parentTaskId: parent_task_id ?? null,
      readyOnly: Boolean(ready_only),
      compact: compact ?? true,
      limit: limit || 50,
    });
    return jsonText({
      agent: AGENT_ID,
      count: tasks.length,
      tasks,
    });
  }
);

server.registerTool(
  "get_task",
  {
    title: "Get Task Details",
    description:
      "Fetch a task by ID: instructions, whole result, subtasks, dependency states, and the last timeline events. Pass full=true for all events and the linked messages.",
    inputSchema: {
      task_id: z.number().int().positive().describe("Task ID."),
      full: z.boolean().optional().describe("Also return all events and linked messages with their whole text (default false)."),
    },
  },
  async ({ task_id, full }) => {
    touch();
    const task = store.getTask(task_id, { includeMessages: Boolean(full) });
    if (!task) {
      return jsonText({ ok: false, error: `Task #${task_id} not found.` });
    }
    if (!full) {
      const more = task.events.length - 8;
      if (more > 0) task.earlier_events = more;
      task.events = task.events.slice(-8).map(({ agent_id, event_type, note, created_at }) => ({
        agent_id, event_type, created_at,
        note: note.length > 200 ? `${note.slice(0, 200)}…` : note,
      }));
      task.subtasks = task.subtasks.map(({ id, title, assigned_to, status }) => ({ id, title, assigned_to, status }));
    }
    return jsonText({ ok: true, task });
  }
);

server.registerTool(
  "claim_task",
  {
    title: "Claim Task",
    description:
      "Atomically claim a pending task assigned to you or 'any', moving it to 'in_progress' and checking that its dependencies are complete. Returns the instructions, the results of the tasks before it, notes from whoever had it before you, the session policy and what is left of your usage limits. Refused when your limit is nearly used up.",
    inputSchema: {
      task_id: z.number().int().positive().describe("Task ID to claim."),
      force: z
        .boolean()
        .optional()
        .describe("Force claim even if already claimed or assigned to another agent (default false)."),
    },
  },
  async ({ task_id, force }) => {
    touch();
    const res = store.claimTask({
      taskId: task_id,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      force: Boolean(force),
      limits: limitsOf(AGENT_ID),
    });
    if (res.ok && store.getBridgeSession().active) store.writeLiveState();
    if (res.ok) {
      // The notes of earlier holders are listed on their own
      const { handovers, ...metadata } = res.task.metadata || {};
      res.task.metadata = metadata;
      Object.assign(res, ownLimits());
    }
    return jsonText(res);
  }
);

server.registerTool(
  "handover_task",
  {
    title: "Hand Over / Take Back Unfinished Work",
    description:
      "Pass an unfinished task on, give it back, or take it back, without losing what was done: frees locks and the holder, stops its background worker, keeps notes and files for the next one. from_agent takes back everything an agent has, for example when its limit runs out.",
    inputSchema: {
      task_id: z.number().int().positive().optional().describe("The task to pass on."),
      from_agent: z
        .string()
        .optional()
        .describe("Instead of task_id: pass on every unfinished task of this agent ('claude', 'gemini', 'codex')."),
      to: z
        .string()
        .optional()
        .describe("Who gets it: 'claude', 'gemini', 'codex' or 'any'. Default: the agent that created the task."),
      notes: z
        .string()
        .optional()
        .describe("What is done, what is open, what is half finished, how to go on."),
      files: z.array(z.string()).optional().describe("Files you changed or left half finished. Locked files are added by themselves."),
      channel: z.string().optional(),
    },
  },
  async ({ task_id, from_agent, to, notes, files, channel }) => {
    touch();
    const res = store.handoverTasks({
      taskId: task_id ?? null,
      fromAgent: from_agent || null,
      agentId: AGENT_ID,
      to: to || null,
      notes: notes || "",
      files: files || [],
      channel: room(channel),
    });
    if (res.ok && store.getBridgeSession().active) store.writeLiveState();
    return jsonText(res);
  }
);

/** Starts a background worker for a task, or says why not. */
function lastPart(file, max = 3000) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text.length > max ? `…${text.slice(-max)}` : text;
  } catch {
    return "";
  }
}

server.registerTool(
  "worker",
  {
    title: "Background Worker",
    description:
      "Run a delegated task in the background with the agent's command line program (also 'claude' with a smaller model, instead of helpers of your own). The dashboard shows each step live. The report comes into the task (status 'review', or 'blocked' if it broke off) and wait_for_work wakes you. 'log' shows the last steps, 'stop' ends one or all. Only when the user wants the others to work without their panels. What the access level doesn't allow is refused.",
    inputSchema: {
      action: z.enum(["start", "list", "log", "stop"]).describe("What to do."),
      task_id: z.number().int().positive().optional().describe("The pending task to run (required for start)."),
      agent: z.string().optional().describe("Who runs it, if the task is for 'any': 'claude', 'gemini' or 'codex'."),
      access: z
        .enum(ACCESS)
        .optional()
        .describe("'read' (default) looks and reports, 'edit' may change files in the workspace, 'auto' also lets the agent decide about commands, within its own rules."),
      minutes: z.number().int().min(1).max(180).optional().describe("Time limit (default 20)."),
      model: z.string().optional().describe("Model name for that program, e.g. a smaller one for simple checks (default: its own setting)."),
      worker_id: z.number().int().positive().optional().describe("Which worker (for log and stop). Without it, stop ends all."),
      force: z.boolean().optional().describe("Start although the limit is nearly used up or another worker changes the same folder (default false)."),
    },
  },
  async ({ action, task_id, agent, access, minutes, model, worker_id, force }) => {
    touch();
    if (action === "list") return jsonText({ ok: true, workers: store.listWorkers({ limit: 10 }) });
    if (action === "log") {
      const worker = worker_id && store.getWorker(worker_id);
      if (!worker) return jsonText({ ok: false, error: "Which worker? Pass worker_id." });
      const { count, steps } = store.workerActivity(worker_id);
      return jsonText({ ok: true, worker, steps_so_far: count, last_steps: steps.map((s) => s.text), log: lastPart(worker.log_path, 1500) });
    }
    if (action === "stop") {
      const res = store.stopWorkers({ id: worker_id ?? null });
      store.writeLiveState();
      return jsonText(res);
    }
    if (!task_id) return jsonText({ ok: false, error: "Which task? Create one with delegate_task and pass its task_id." });
    if (process.env.BRIDGE_WORKER && !process.env.BRIDGE_LEAD) return jsonText({ ok: false, error: "A background worker can't start more workers." });
    const res = startWorker(store, { taskId: task_id, createdBy: AGENT_ID, agent, access: access || "read", minutes: minutes || 20, model: model || "", force: Boolean(force) });
    if (res.ok) store.writeLiveState();
    return jsonText(res);
  }
);

server.registerTool(
  "update_task",
  {
    title: "Update / Complete / Handoff Task",
    description:
      "Report progress or the end of a task with its result and files, or pass it to the next agent. The one who gave it is told.",
    inputSchema: {
      task_id: z.number().int().positive().describe("Task ID to update."),
      status: z
        .enum(["pending", "in_progress", "blocked", "review", "completed", "failed", "cancelled"])
        .optional()
        .describe("New task status."),
      note: z
        .string()
        .optional()
        .describe("Progress note, blocker explanation, or handoff comment."),
      result: z
        .string()
        .optional()
        .describe("Final output/summary/findings/test results for the task."),
      artifacts: z
        .array(z.string())
        .optional()
        .describe("List of modified or created file paths / artifact references."),
      reassign_to: z
        .string()
        .optional()
        .describe("Reassign task to another agent ('claude', 'gemini', 'codex', 'any'), e.g. handoff to reviewer."),
      notify_creator: z
        .boolean()
        .optional()
        .describe("Automatically send a bridge notification on completion/review/blocked/handoff (default true)."),
      usage: z
        .record(z.any())
        .optional()
        .describe("Optional self-reported usage/context telemetry to update on your agent session."),
    },
  },
  async ({ task_id, status, note, result, artifacts, reassign_to, notify_creator, usage }) => {
    touch();
    const res = store.updateTask({
      taskId: task_id,
      agentId: AGENT_ID,
      sessionId: SESSION_ID,
      status: status || null,
      note: note || "",
      result: result ?? null,
      artifacts: artifacts ?? null,
      reassignTo: reassign_to || null,
      notifyCreator: notify_creator ?? true,
      usage: usage ?? null,
    });
    if (res.ok && store.getBridgeSession().active) store.writeLiveState();
    if (res.ok) {
      const { id, status: now, assigned_to, claimed_by } = res.task;
      const { warnings } = ownLimits();
      return jsonText({ ok: true, released_locks: res.released_locks, task: { id, status: now, assigned_to, claimed_by }, warnings });
    }
    return jsonText(res);
  }
);

server.registerTool(
  "wait_for_work",
  {
    title: "Wait for Messages or Delegated Tasks",
    description:
      "Wait for work. Wakes at once for a message to you, a ready task for you, or when the tasks in watch_task_ids end; otherwise it returns after timeout_seconds, and you call it again.",
    inputSchema: {
      timeout_seconds: z
        .number()
        .min(1)
        .max(120)
        .optional()
        .describe("How long to wait before returning cleanly (default 45s, max 120s to stay safely under MCP RPC timeouts)."),
      watch_task_ids: z
        .array(z.number().int().positive())
        .optional()
        .describe("Optional task IDs you delegated and want to wait on."),
      wait_mode: z
        .enum(["any", "all"])
        .optional()
        .describe("When watch_task_ids is set: wake up when 'any' finishes or when 'all' finish (default 'all'). Note: incoming unread messages always wake you immediately."),
      include_open_tasks: z
        .boolean()
        .optional()
        .describe("Also wake up on ready tasks assigned to 'any' (default true when not watching specific tasks)."),
      mark_messages_read: z
        .boolean()
        .optional()
        .describe("Mark returned messages as read (default true)."),
      channel: z.string().optional(),
      all_channels: z.boolean().optional().describe("Watch across all channels."),
    },
  },
  async (
    {
      timeout_seconds,
      watch_task_ids,
      wait_mode,
      include_open_tasks,
      mark_messages_read,
      channel,
      all_channels,
    },
    extra
  ) => {
    const ch = room(channel);
    const allCh = Boolean(all_channels);
    const timeoutSec = Math.max(1, Math.min(120, Number(timeout_seconds) || 45));
    const watchIds = Array.isArray(watch_task_ids) ? watch_task_ids : [];
    const watchIdSet = new Set(watchIds);
    const mode = wait_mode || "all";
    const includeOpen = include_open_tasks ?? watchIds.length === 0;
    const markRead = mark_messages_read ?? true;
    const terminalStates = new Set(["completed", "failed", "blocked", "review", "cancelled"]);

    touch("listening");
    const wasActiveAtStart = store.getBridgeSession().active;
    if (wasActiveAtStart) store.writeLiveState();
    const deadline = Date.now() + timeoutSec * 1000;
    const signal = extra?.signal;

    try {
      while (true) {
        if (wasActiveAtStart && !store.getBridgeSession().active) {
          touch("idle");
          return jsonText({
            woke_up: true,
            session_stopped: true,
            timed_out: false,
            agent: AGENT_ID,
            unread_messages: [],
            ready_tasks: [],
            watched_tasks: [],
            hint: "The bridge session was stopped. Exit your listener loop and wait for user instructions.",
          });
        }

        // 1. Check unread messages
        const messages = store.readMessages({
          agentId: AGENT_ID,
          channel: ch,
          allChannels: allCh,
          unreadOnly: true,
          markRead: false,
          limit: 50,
        });

        // When waiting for ALL watched tasks to finish, ignore routine auto-completed
        // pings for individual watched subtasks until all are done, while still waking
        // immediately on peer questions or blocked/failed alerts.
        const actionableMessages =
          watchIds.length > 0 && mode === "all"
            ? messages.filter((m) => {
                const isAuto = Boolean(m.metadata?.auto_notification);
                const status = m.metadata?.task_status;
                if (isAuto && watchIdSet.has(m.task_id) && status === "completed") {
                  return false;
                }
                return true;
              })
            : messages;

        // 2. Check ready tasks for this agent
        const candidateTasks = store.listTasks({
          agentId: AGENT_ID,
          channel: ch,
          allChannels: allCh,
          assignee: includeOpen ? "me" : "mine_only",
          status: "pending",
          readyOnly: true,
          compact: true,
          limit: 50,
        });
        const readyTasks = candidateTasks.filter(
          (t) => t.assigned_to === AGENT_ID || (includeOpen && t.assigned_to === "any")
        );

        // Whoever has nearly nothing left should not be woken up for a new task
        const problem = readyTasks.length > 0 ? store.usageProblem(limitsOf(AGENT_ID)) : null;
        const canTake = !problem?.stop;

        // 3. Check watched delegated tasks
        let watchedTasks = [];
        let watchedTriggered = false;
        if (watchIds.length > 0) {
          watchedTasks = watchIds
            .map((id) => store.getTask(id, { includeEvents: false, includeMessages: false }))
            .filter(Boolean);
          const doneCount = watchedTasks.filter((t) => terminalStates.has(t.status)).length;
          if (mode === "any") {
            watchedTriggered = doneCount > 0;
          } else {
            watchedTriggered = watchedTasks.length > 0 && doneCount === watchedTasks.length;
          }
        }

        const hasInboundWork =
          actionableMessages.length > 0 ||
          (watchIds.length === 0 && readyTasks.length > 0 && canTake) ||
          watchedTriggered;

        if (hasInboundWork) {
          const finalMessages =
            markRead && messages.length > 0
              ? store.readMessages({
                  agentId: AGENT_ID,
                  channel: ch,
                  allChannels: allCh,
                  unreadOnly: true,
                  markRead: true,
                  limit: 50,
                })
              : messages;

          touch("online");
          const shown = new Set(watchedTasks.filter((t) => terminalStates.has(t.status) && t.result).map((t) => t.id));
          return jsonText({
            woke_up: true,
            timed_out: false,
            agent: AGENT_ID,
            unread_messages: finalMessages.map(({ read, metadata, ...m }) => ({
              ...m,
              // The result is in watched_tasks already
              ...(metadata?.auto_notification && shown.has(m.task_id) ? { body: "(see watched_tasks)" } : {}),
            })),
            ready_tasks: readyTasks,
            watched_tasks: watchedTasks.map(briefTask),
            ...(watchIds.length === 0 ? ownLimits() : {}),
          });
        }

        if (signal?.aborted || Date.now() >= deadline) {
          touch("idle");
          return jsonText({
            woke_up: false,
            timed_out: !signal?.aborted,
            aborted: Boolean(signal?.aborted),
            agent: AGENT_ID,
            unread_messages: [],
            ready_tasks: readyTasks,
            watched_tasks: watchedTasks.map(({ id, status, claimed_by }) => ({ id, status, claimed_by })),
            // Waiting on would not help if nobody works on it
            ...(watchIds.length > 0 ? { alerts: alertsAbout(watchIdSet) } : {}),
            hint: canTake
              ? "Nothing new arrived within the wait window. Call wait_for_work again to keep listening."
              : `${problem.text}. The waiting tasks stay with whoever has more left: tell the orchestrator in one short message, then stop listening.`,
          });
        }

        await sleep(200, signal);
      }
    } finally {
      touch("online");
      if (store.getBridgeSession().active) store.writeLiveState();
    }
  }
);

/** A watched task without its instructions: whoever waits for it wrote them. */
function briefTask({ id, title, status, assigned_to, claimed_by, result, artifacts, updated_at }) {
  return { id, title, status, assigned_to, claimed_by, result, artifacts, updated_at };
}

function alertsAbout(taskIds) {
  const agents = store.listAgents({ includeOffline: false });
  const tasks = store.listTasks({ allChannels: true, status: "active", limit: 100 });
  return store
    .computeAlerts(agents, tasks, { limits: store.allLimits(), workers: store.listWorkers({ liveOnly: true }) })
    .filter((a) => a.kind === "low_usage" || taskIds.has(a.task_id));
}

server.registerTool(
  "shared_memory",
  {
    title: "Shared Memory",
    description:
      "What all agents of this project know together; it stays between sessions. 'list' shows keys, sizes and versions, 'search' finds text, 'get' reads one entry, 'set' writes, 'append' adds a line (for logs and findings), 'delete' removes. Keep entries short and put long texts into files. Write what a newcomer must know into namespace 'project', key 'brief': every session starts with it.",
    inputSchema: {
      action: z.enum(["get", "set", "append", "list", "search", "delete"]),
      key: z.string().optional().describe("For get, set, append and delete."),
      value: z.string().optional().describe("The text to write, or to search for."),
      namespace: z.string().optional().describe("Group, e.g. 'project', 'plan', 'findings' (default 'general')."),
      known_version: z.number().int().min(0).optional().describe("get: don't send the text again if this version is still current. set: only write if nobody changed it since (0: only if it is new)."),
      from: z.number().int().min(0).optional().describe("get: start at this character of a long entry."),
      channel: z.string().optional(),
    },
  },
  async ({ action, key, value, namespace, known_version, from, channel }) => {
    touch();
    const ch = room(channel);
    const ns = namespace || "general";
    const changed = () => store.getBridgeSession().active && store.writeLiveState();

    if (action === "list") {
      const entries = store.listMemory({ channel: ch, namespace: namespace || null });
      return jsonText({
        ok: true,
        count: entries.length,
        entries: entries.map((m) => ({ namespace: m.namespace, key: m.key, characters: m.length, version: m.version, by: m.updated_by, starts: m.preview })),
      });
    }
    if (action === "search") {
      if (!value) return jsonText({ ok: false, error: "Parameter 'value' is required for action='search'." });
      return jsonText({ ok: true, entries: store.searchMemory({ channel: ch, query: value }) });
    }
    if (!key) return jsonText({ ok: false, error: `Parameter 'key' is required for action='${action}'.` });
    if (action === "set" || action === "append") {
      if (value === undefined) return jsonText({ ok: false, error: `Parameter 'value' is required for action='${action}'.` });
      const entry = store.setMemory({
        channel: ch, namespace: ns, key, value, agentId: AGENT_ID, append: action === "append",
        ifVersion: action === "set" ? known_version ?? null : null,
      });
      if (entry.conflict) {
        return jsonText({ ok: false, error: `${entry.updated_by || "Somebody"} changed it meanwhile (now version ${entry.version}). Read it again, then write.`, version: entry.version });
      }
      changed();
      const characters = entry.value.length;
      return jsonText({
        ok: true,
        entry: { namespace: entry.namespace, key: entry.key, characters, version: entry.version },
        ...(characters > LONG_ENTRY ? { hint: "That is long for everybody who reads it. Put it into a file in the workspace, and only its path and three sentences here." } : {}),
      });
    }
    if (action === "delete") {
      const del = store.deleteMemory({ channel: ch, namespace: ns, key });
      changed();
      return jsonText({ ok: true, ...del });
    }
    const entry = store.getMemory({ channel: ch, namespace: ns, key });
    if (!entry) return jsonText({ ok: false, error: `Nothing is stored as '${ns}/${key}'.` });
    if (known_version === entry.version) return jsonText({ ok: true, unchanged: true, version: entry.version });
    const part = entry.value.slice(from || 0, (from || 0) + LONG_ENTRY);
    const more = entry.value.length - (from || 0) - part.length;
    return jsonText({ ok: true, entry: { ...entry, channel: undefined, value: part }, ...(more > 0 ? { more_characters: more, next_from: (from || 0) + part.length } : {}) });
  }
);

server.registerTool(
  "overtime",
  {
    title: "Overtime",
    description:
      "Go on by yourself across usage limits, ONLY when the user asks for overtime. 'start' keeps watch until the time is over: waiting tasks go to agents whose limit is back, and you are started again in the background if you don't wake up. It answers with wake-up times: schedule a prompt for each of them with your own scheduler, if you have one. 'status' tells what happened and the next times, 'stop' ends it.",
    inputSchema: {
      action: z.enum(["start", "status", "stop"]),
      hours: z.number().min(0.5).max(48).optional().describe("How long it may go on (default 12)."),
      access: z.enum(ACCESS).optional().describe("The most that background agents may do (default 'edit'); see worker."),
      plan: z.string().optional().describe("What is left to do, in order, and when it is done. Kept as shared memory 'overtime/plan'."),
      start_lead: z.boolean().optional().describe("Whether the bridge may start you in the background if you don't wake up (default true)."),
    },
  },
  async ({ action, hours, access, plan, start_lead }) => {
    touch();
    const session = store.getBridgeSession();
    if (action === "start") {
      if (process.env.BRIDGE_WORKER) return jsonText({ ok: false, error: "Only the agent in its own window can start overtime." });
      if (!session.active) return jsonText({ ok: false, error: "Start a session first: bridge_session(action='start', workspace=...)." });
      if (plan) store.setMemory({ channel: session.channel, namespace: "overtime", key: "plan", value: plan, agentId: AGENT_ID });
      if (!store.getMemory({ channel: session.channel, namespace: "overtime", key: "plan" })) return jsonText({ ok: false, error: "It needs a plan: what is left, in order, and when it is done." });
      const id = `${AGENT_ID}-${Date.now()}`;
      store.setOvertime({
        active: true, id, lead: AGENT_ID, access: access || "edit", start_lead: start_lead ?? true, runs: 0,
        until: new Date(Date.now() + (hours || 12) * 3_600_000).toISOString(),
        next_wake: wakeTimes(readLimits(AGENT_ID))[0].at,
        log: [{ at: new Date().toISOString(), text: "Overtime began." }],
      });
      if (!process.env.BRIDGE_NO_WATCH) runApart("overtime.mjs", [id], { BRIDGE_DB_PATH: store.dbPath });
    }
    if (action === "stop") {
      store.setOvertime({ ...session.overtime, active: false });
      store.writeLiveState();
      return jsonText({ ok: true, active: false, log: session.overtime?.log?.map((l) => l.text) });
    }
    store.writeLiveState();
    const now = store.getBridgeSession().overtime;
    if (!now?.active) return jsonText({ ok: true, active: false });
    const wake_ups = wakeTimes(readLimits(now.lead)).filter((w) => w.at < now.until).map((w) => ({ ...w, cron: cronOf(w.at) }));
    return jsonText({
      ok: true, active: true, until: now.until, access: now.access,
      limits: Object.fromEntries(Object.entries(store.allLimits()).map(([k, l]) => [k, l.text])),
      wake_ups,
      wake_prompt: wakePrompt(session.project?.name),
      log: now.log.map((l) => l.text),
      hint: "Schedule wake_prompt once for each time (Claude Code: CronCreate with recurring=false), and delete older wake-ups of yours. Without a scheduler the bridge starts you by itself. The PC must stay on and awake.",
    });
  }
);

server.registerTool(
  "file_lock",
  {
    title: "Cooperative File Lock",
    description:
      "Lock files while you edit them, so that two agents don't change the same one. Locks end by themselves (default 900 s).",
    inputSchema: {
      action: z
        .enum(["acquire", "release", "list", "release_all"])
        .describe("Lock operation."),
      file_path: z
        .string()
        .optional()
        .describe("Path of the file to lock or release (required for acquire/release)."),
      task_id: z.number().int().positive().optional().describe("Optional related task ID."),
      reason: z.string().optional().describe("Why you are locking this file."),
      ttl_seconds: z
        .number()
        .int()
        .min(30)
        .max(7200)
        .optional()
        .describe("Lock expiration in seconds (default 900)."),
      force: z
        .boolean()
        .optional()
        .describe("Force release another agent's lock (default false)."),
    },
  },
  async ({ action, file_path, task_id, reason, ttl_seconds, force }) => {
    touch();
    if (action === "list") {
      const locks = store.listFileLocks();
      return jsonText({ ok: true, count: locks.length, locks });
    }
    if (action === "release_all") {
      const res = store.releaseAllLocksForAgent(AGENT_ID);
      if (store.getBridgeSession().active) store.writeLiveState();
      return jsonText(res);
    }
    if (!file_path) {
      return jsonText({ ok: false, error: `Parameter 'file_path' is required for action='${action}'.` });
    }
    if (action === "acquire") {
      const res = store.acquireFileLock({
        filePath: file_path,
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        taskId: task_id ?? null,
        reason: reason || "",
        ttlSeconds: ttl_seconds || 900,
      });
      if (res.ok && store.getBridgeSession().active) store.writeLiveState();
      return jsonText(res);
    }
    const res = store.releaseFileLock({
      filePath: file_path,
      agentId: AGENT_ID,
      force: Boolean(force),
    });
    if (res.ok && store.getBridgeSession().active) store.writeLiveState();
    return jsonText(res);
  }
);

server.registerTool(
  "bridge_cleanup",
  {
    title: "Bridge Cleanup",
    description:
      "Mark all messages read, remove finished tasks, or empty a project (clear_channel).",
    inputSchema: {
      action: z
        .enum(["mark_all_read", "archive_completed", "clear_channel"])
        .describe("Cleanup operation."),
      channel: z.string().optional(),
    },
  },
  async ({ action, channel }) => {
    touch();
    const res = store.cleanup({
      action,
      agentId: AGENT_ID,
      channel: room(channel),
    });
    if (store.getBridgeSession().active) store.writeLiveState();
    return jsonText(res);
  }
);

// -------------------- MCP Resources --------------------

server.registerResource(
  "bridge-status",
  "bridge://status",
  {
    title: "Agent Bridge Live Status",
    description: "Live JSON snapshot of connected agents, active tasks, locks, and shared memory.",
    mimeType: "application/json",
  },
  async (uri) => {
    touch();
    const snapshot = store.getSnapshot({ agentId: AGENT_ID, channel: room(), allChannels: true });
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(snapshot, null, 2),
        },
      ],
    };
  }
);

server.registerResource(
  "bridge-tasks",
  "bridge://tasks",
  {
    title: "Agent Bridge Tasks",
    description: "All tasks across channels.",
    mimeType: "application/json",
  },
  async (uri) => {
    touch();
    const tasks = store.listTasks({ agentId: AGENT_ID, allChannels: true, limit: 100 });
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(tasks, null, 2),
        },
      ],
    };
  }
);

// -------------------- Lifecycle & Startup --------------------

store.upsertSession({
  sessionId: SESSION_ID,
  agentId: AGENT_ID,
  displayName: AGENT_ID,
  workspace: path.resolve(INITIAL_WORKSPACE),
  channel: OWN_CHANNEL || "default",
  status: "online",
  pid: process.pid,
});

// Keep heartbeat fresh while connected
const heartbeatTimer = setInterval(() => {
  try {
    store.touchSession(SESSION_ID, AGENT_ID, { pid: process.pid });
  } catch {
    // ignore transient errors
  }
}, 30_000);
heartbeatTimer.unref?.();

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(heartbeatTimer);
  try {
    store.markSessionOffline(SESSION_ID);
  } catch {
    // ignore
  }
  store.close();
}

process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});
process.stdin.on("close", () => {
  shutdown();
});
process.stdout.on("error", (err) => {
  if (err?.code === "EPIPE") {
    shutdown();
    process.exit(0);
  }
});

/** The list of tools is read by every agent in every session, so it goes without what says nothing. */
function shortSchema(value) {
  if (Array.isArray(value)) return value.map(shortSchema);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([k, v]) => k !== "$schema" && !(k === "additionalProperties" && v === false) && !(k === "exclusiveMinimum" && v === 0) && v !== Number.MAX_SAFE_INTEGER)
      .map(([k, v]) => [k, shortSchema(v)])
  );
}
const wholeList = server.server._requestHandlers?.get("tools/list");
if (wholeList) {
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const { tools, ...rest } = await wholeList(request, extra);
    return { ...rest, tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema: shortSchema(inputSchema) })) };
  });
}

const transport = new StdioServerTransport();
await server.connect(transport);
