import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  BridgeStore,
  normalizeAgentId,
  normalizeChannel,
} from "./store.mjs";

const AGENT_ID = normalizeAgentId(process.env.BRIDGE_AGENT_ID || "agent", {
  allowWildcard: false,
  fallback: "agent",
});
const SESSION_ID = `${AGENT_ID}-${process.pid}`;
const DEFAULT_CHANNEL = normalizeChannel(process.env.BRIDGE_CHANNEL || "default");
const INITIAL_WORKSPACE = process.env.BRIDGE_WORKSPACE || process.cwd();

const store = new BridgeStore();

const INSTRUCTIONS = [
  `You are connected to the global Agent Bridge MCP as '${AGENT_ID}' (session '${SESSION_ID}').`,
  "",
  "STRICT ON-DEMAND POLICY (MUST FOLLOW):",
  "- Stay completely DORMANT during normal solo coding, debugging, or Q&A sessions.",
  "- NEVER call any agent_bridge tool unless the user explicitly asks you to collaborate, bridge, delegate, orchestrate, or talk with Claude/Gemini/Codex (or invokes /bridge or $bridge).",
  "- Do NOT proactively check messages, register presence, or mention the bridge during unrelated tasks.",
  "",
  "When the user DOES invoke multi-agent collaboration:",
  "1. Call `bridge_session(action='start', goal=..., workspace=...)` if a session is not already active — this automatically opens the live Agent Bridge dashboard tab in the user's IDE editor next to their files.",
  "2. Call `register_agent` with your actual project workspace path and role ('orchestrator', 'architect', 'implementer', 'reviewer').",
  "3. Use `send_message` / `read_messages` to talk to peers ('claude', 'gemini', 'codex', or 'all').",
  "4. Use `delegate_task` with clear acceptance criteria, workspace path, files, and optional `depends_on` / `parent_task_id` for multi-step pipelines.",
  "5. When working on a task, call `claim_task` first, acquire `file_lock` before editing shared files, and release locks + call `update_task` with results when done.",
  "6. For real-time live handoffs (either listening for tasks as a worker, or waiting for delegated subtasks to finish as an orchestrator), call `wait_for_work`.",
  "7. Use `shared_memory` for shared plans, specs, and contracts. When the user asks to stop collaborating, call `bridge_session(action='stop')`.",
].join("\n");

function jsonText(payload) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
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
  } else {
    store.touchSession(SESSION_ID, AGENT_ID, {
      workspace: INITIAL_WORKSPACE,
      channel: DEFAULT_CHANNEL,
      pid: process.pid,
    });
  }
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
    version: "1.0.0",
  },
  {
    instructions: INSTRUCTIONS,
  }
);

// -------------------- Tools --------------------

server.registerTool(
  "bridge_session",
  {
    title: "Start / Stop On-Demand Bridge Session",
    description:
      "Explicitly start, stop, or inspect an on-demand multi-agent collaboration session. Starting a session automatically pops open the live Agent Bridge dashboard tab in the user's IDE editor. ONLY call this when the user explicitly requests multi-agent collaboration.",
    inputSchema: {
      action: z
        .enum(["start", "stop", "status"])
        .describe("'start' activates collaboration and opens the live IDE tab; 'stop' ends the session; 'status' checks if active."),
      goal: z
        .string()
        .optional()
        .describe("Short title/goal of the collaboration session (shown in the IDE dashboard header)."),
      workspace: z
        .string()
        .optional()
        .describe("Absolute path to the project directory being worked on."),
      channel: z
        .string()
        .optional()
        .describe("Coordination channel (default 'default')."),
      clear_previous: z
        .boolean()
        .optional()
        .describe("When starting, optionally clear old messages/tasks/memory in this channel first (default false)."),
      policy: z
        .record(z.any())
        .optional()
        .describe("Optional session-wide guardrails/policy object (e.g. git_commit_owner, forbid_coauthored_by, forbidden_terms, work_split) automatically attached when workers claim tasks."),
      release_locks: z
        .boolean()
        .optional()
        .describe("When stopping, release all active file locks (default true)."),
    },
  },
  async ({ action, goal, workspace, channel, clear_previous, policy, release_locks }) => {
    touch();
    const ch = channel || DEFAULT_CHANNEL;
    if (action === "start") {
      const session = store.startBridgeSession({
        agentId: AGENT_ID,
        goal: goal || "",
        workspace: workspace || "",
        channel: ch,
        policy: policy ?? null,
        clearPrevious: Boolean(clear_previous),
      });
      return jsonText({ ok: true, action: "start", session });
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
      "Get a live overview of the global multi-agent bridge: online peers (claude, gemini, codex), your unread message count, active tasks, active file locks, and shared memory keys.",
    inputSchema: {
      channel: z
        .string()
        .optional()
        .describe("Channel/room name (defaults to 'default')."),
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
    const ch = channel || DEFAULT_CHANNEL;
    const snapshot = store.getSnapshot({
      agentId: AGENT_ID,
      channel: ch,
      allChannels: Boolean(all_channels),
      compact: compact ?? true,
      includeUsage: Boolean(include_usage),
    });
    return jsonText({
      session_id: SESSION_ID,
      db_path: store.dbPath,
      ...snapshot,
    });
  }
);

server.registerTool(
  "register_agent",
  {
    title: "Register Agent Presence",
    description:
      "Announce or update your role, workspace folder, capabilities, channel, and current availability status so peer agents know what you are working on.",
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
      channel: z
        .string()
        .optional()
        .describe("Default coordination channel/room name."),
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
        .describe("Optional self-reported usage/context telemetry (e.g. { model, context_used, context_limit, quota_used_percent, quota_label, quota_resets_at, plan })."),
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
    const peers = store.listAgents({ includeOffline: false });
    if (store.getBridgeSession().active) store.writeLiveState();
    return jsonText({
      ok: true,
      your_session: session,
      online_agents: peers,
    });
  }
);

server.registerTool(
  "send_message",
  {
    title: "Send Message to Peer Agent",
    description:
      "Send a direct message to 'claude', 'gemini', or 'codex', or broadcast to 'all'. Use this to discuss designs, ask questions, hand off context, or coordinate turns.",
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
      channel: z
        .string()
        .optional()
        .describe("Coordination channel (default 'default')."),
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
      channel: channel || DEFAULT_CHANNEL,
      metadata: metadata || {},
    });
    store.writeLiveState();
    return jsonText({ ok: true, message });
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
      limit: z.number().int().min(1).max(200).optional().describe("Max messages to return (default 30)."),
      channel: z.string().optional().describe("Coordination channel (default 'default')."),
      all_channels: z.boolean().optional().describe("Read across all channels."),
    },
  },
  async ({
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
      channel: channel || DEFAULT_CHANNEL,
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
    return jsonText({
      agent: AGENT_ID,
      count: messages.length,
      messages,
    });
  }
);

server.registerTool(
  "delegate_task",
  {
    title: "Delegate Task to Peer Agent",
    description:
      "Create and assign a structured task to 'claude', 'gemini', 'codex', or 'any'. Supports subtasks (`parent_task_id`) and task dependencies (`depends_on`) for multi-agent orchestration pipelines.",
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
      channel: z.string().optional().describe("Coordination channel (default 'default')."),
      metadata: z.record(z.any()).optional().describe("Optional JSON metadata."),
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
      channel: channel || DEFAULT_CHANNEL,
      metadata: metadata || {},
    });
    store.writeLiveState();
    return jsonText({ ok: true, task });
  }
);

server.registerTool(
  "list_tasks",
  {
    title: "List Tasks",
    description:
      "List delegated tasks with filtering by assignee, creator, status, parent task, or readiness (all dependencies satisfied).",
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
      channel: z.string().optional().describe("Coordination channel (default 'default')."),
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
      channel: channel || DEFAULT_CHANNEL,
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
      "Fetch complete details of a task by ID, including subtasks, dependency states, timeline events, and linked messages.",
    inputSchema: {
      task_id: z.number().int().positive().describe("Task ID."),
    },
  },
  async ({ task_id }) => {
    touch();
    const task = store.getTask(task_id);
    if (!task) {
      return jsonText({ ok: false, error: `Task #${task_id} not found.` });
    }
    return jsonText({ ok: true, task });
  }
);

server.registerTool(
  "claim_task",
  {
    title: "Claim Task",
    description:
      "Atomically claim a pending task assigned to you or 'any', moving it to 'in_progress' and checking that its dependencies are complete.",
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
    });
    if (res.ok && store.getBridgeSession().active) store.writeLiveState();
    return jsonText(res);
  }
);

server.registerTool(
  "update_task",
  {
    title: "Update / Complete / Handoff Task",
    description:
      "Report progress, mark a task completed/failed/blocked/review with structured result & artifacts, or reassign it to another peer agent for the next stage. Automatically notifies the task creator or next assignee.",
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
    return jsonText(res);
  }
);

server.registerTool(
  "wait_for_work",
  {
    title: "Wait for Messages or Delegated Tasks",
    description:
      "Long-poll for real-time coordination. Wakes up immediately (~200ms) when: (1) an unread message arrives for you, (2) a ready pending task is assigned to you (or 'any' if include_open_tasks=true), or (3) any/all tasks in `watch_task_ids` reach completed/review/blocked/failed/cancelled. Defaults to a safe 45s timeout and returns cleanly if nothing arrives yet.",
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
      channel: z.string().optional().describe("Coordination channel (default 'default')."),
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
    const ch = channel || DEFAULT_CHANNEL;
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
          (watchIds.length === 0 && readyTasks.length > 0) ||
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
          return jsonText({
            woke_up: true,
            timed_out: false,
            agent: AGENT_ID,
            unread_messages: finalMessages,
            ready_tasks: readyTasks,
            watched_tasks: watchedTasks,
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
            watched_tasks: watchedTasks,
            hint: "Nothing new arrived within the wait window. Call wait_for_work again to keep listening.",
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

server.registerTool(
  "shared_memory",
  {
    title: "Shared Blackboard Memory",
    description:
      "Read, write, list, or delete shared context entries visible to Claude Code, Gemini, and Codex (plans, architecture specs, API schemas, verification results, handoff state).",
    inputSchema: {
      action: z.enum(["get", "set", "list", "delete"]).describe("Operation to perform."),
      key: z.string().optional().describe("Key name (required for get/set/delete)."),
      value: z.string().optional().describe("Value string or JSON text (required for set)."),
      namespace: z
        .string()
        .optional()
        .describe("Logical grouping, e.g. 'plan', 'contracts', 'notes' (default 'general')."),
      channel: z.string().optional().describe("Coordination channel (default 'default')."),
    },
  },
  async ({ action, key, value, namespace, channel }) => {
    touch();
    const ch = channel || DEFAULT_CHANNEL;
    const ns = namespace || "general";

    if (action === "set") {
      if (!key) return jsonText({ ok: false, error: "Parameter 'key' is required for action='set'." });
      if (value === undefined) return jsonText({ ok: false, error: "Parameter 'value' is required for action='set'." });
      const entry = store.setMemory({ channel: ch, namespace: ns, key, value, agentId: AGENT_ID });
      if (store.getBridgeSession().active) store.writeLiveState();
      return jsonText({ ok: true, entry });
    }
    if (action === "get") {
      if (!key) return jsonText({ ok: false, error: "Parameter 'key' is required for action='get'." });
      const entry = store.getMemory({ channel: ch, namespace: ns, key });
      return jsonText({ ok: Boolean(entry), entry });
    }
    if (action === "delete") {
      if (!key) return jsonText({ ok: false, error: "Parameter 'key' is required for action='delete'." });
      const del = store.deleteMemory({ channel: ch, namespace: ns, key });
      if (store.getBridgeSession().active) store.writeLiveState();
      return jsonText({ ok: true, ...del });
    }
    const entries = store.listMemory({ channel: ch, namespace: namespace || null });
    return jsonText({ ok: true, count: entries.length, entries });
  }
);

server.registerTool(
  "file_lock",
  {
    title: "Cooperative File Lock",
    description:
      "Acquire, release, or list advisory file locks so Claude Code, Gemini, and Codex don't edit the same file simultaneously. Locks auto-expire after ttl_seconds (default 900s).",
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
      "Maintenance utility to mark all messages read, remove finished tasks, or reset a channel when starting fresh on a new project.",
    inputSchema: {
      action: z
        .enum(["mark_all_read", "archive_completed", "clear_channel"])
        .describe("Cleanup operation."),
      channel: z.string().optional().describe("Channel to clean (default 'default')."),
    },
  },
  async ({ action, channel }) => {
    touch();
    const res = store.cleanup({
      action,
      agentId: AGENT_ID,
      channel: channel || DEFAULT_CHANNEL,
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
    const snapshot = store.getSnapshot({ agentId: AGENT_ID, channel: DEFAULT_CHANNEL, allChannels: true });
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
  channel: DEFAULT_CHANNEL,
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

const transport = new StdioServerTransport();
await server.connect(transport);
