import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { collectAllUsage } from "./usage.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DB_PATH = path.join(__dirname, "data", "bridge.db");

const AGENT_ALIASES = new Map([
  ["claude", "claude"],
  ["claude-code", "claude"],
  ["claude_code", "claude"],
  ["claudecode", "claude"],
  ["claude code", "claude"],
  ["anthropic", "claude"],
  ["opus", "claude"],
  ["sonnet", "claude"],
  ["gemini", "gemini"],
  ["antigravity", "gemini"],
  ["agy", "gemini"],
  ["google", "gemini"],
  ["codex", "codex"],
  ["openai", "codex"],
  ["gpt", "codex"],
  ["all", "all"],
  ["broadcast", "all"],
  ["everyone", "all"],
  ["any", "any"],
  ["unassigned", "any"],
  ["open", "any"],
]);

export function normalizeAgentId(raw, { allowWildcard = false, fallback = "agent" } = {}) {
  if (!raw || typeof raw !== "string") return fallback;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return fallback;
  if (cleaned === "*") return allowWildcard ? "all" : fallback;
  const aliased = AGENT_ALIASES.get(cleaned);
  if (aliased) {
    if (!allowWildcard && (aliased === "all" || aliased === "any")) return fallback;
    return aliased;
  }
  return cleaned.replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || fallback;
}

export function normalizeRecipient(raw) {
  if (!raw || typeof raw !== "string") return "all";
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "*" || cleaned === "all" || cleaned === "broadcast" || cleaned === "everyone") {
    return "all";
  }
  return normalizeAgentId(cleaned, { allowWildcard: false, fallback: "all" });
}

export function normalizeAssignee(raw) {
  if (!raw || typeof raw !== "string") return "any";
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === "*" || cleaned === "any" || cleaned === "unassigned" || cleaned === "open") {
    return "any";
  }
  return normalizeAgentId(cleaned, { allowWildcard: false, fallback: "any" });
}

export function normalizeChannel(raw) {
  if (!raw || typeof raw !== "string") return "default";
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9._/-]+/g, "-");
  return cleaned || "default";
}

export function normalizeFilePathKey(filePath) {
  const trimmed = String(filePath || "").trim();
  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+/g, "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function nowMs() {
  return Date.now();
}

export class BridgeStore {
  constructor(dbPath = process.env.BRIDGE_DB_PATH || DEFAULT_DB_PATH) {
    this.dbPath = dbPath;
    this.liveStatePath =
      dbPath === ":memory:" ? null : path.join(path.dirname(dbPath), "live-state.json");
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  initSchema() {
    const schemaSql = `
      PRAGMA busy_timeout = 10000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS agent_sessions (
        session_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        display_name TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT '',
        capabilities TEXT NOT NULL DEFAULT '[]',
        workspace TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'default',
        status TEXT NOT NULL DEFAULT 'online',
        current_task_id INTEGER,
        pid INTEGER,
        started_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent ON agent_sessions(agent_id, status);

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL DEFAULT 'default',
        thread_id TEXT,
        reply_to INTEGER,
        task_id INTEGER,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        subject TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'normal',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_channel_recipient ON messages(channel, recipient, id);
      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, id);
      CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, id);

      CREATE TABLE IF NOT EXISTS message_reads (
        message_id INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        read_at INTEGER NOT NULL,
        PRIMARY KEY (message_id, agent_id),
        FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel TEXT NOT NULL DEFAULT 'default',
        parent_task_id INTEGER,
        title TEXT NOT NULL,
        instructions TEXT NOT NULL,
        created_by TEXT NOT NULL,
        assigned_to TEXT NOT NULL DEFAULT 'any',
        claimed_by TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        priority TEXT NOT NULL DEFAULT 'normal',
        workspace TEXT NOT NULL DEFAULT '',
        files TEXT NOT NULL DEFAULT '[]',
        depends_on TEXT NOT NULL DEFAULT '[]',
        result TEXT NOT NULL DEFAULT '',
        artifacts TEXT NOT NULL DEFAULT '[]',
        metadata TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_channel_status ON tasks(channel, status, assigned_to);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_task_events_task ON task_events(task_id, id);

      CREATE TABLE IF NOT EXISTS shared_memory (
        channel TEXT NOT NULL DEFAULT 'default',
        namespace TEXT NOT NULL DEFAULT 'general',
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (channel, namespace, key)
      );

      CREATE TABLE IF NOT EXISTS file_locks (
        path_key TEXT PRIMARY KEY,
        display_path TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        task_id INTEGER,
        reason TEXT NOT NULL DEFAULT '',
        acquired_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_file_locks_expires ON file_locks(expires_at);

      CREATE TABLE IF NOT EXISTS bridge_session (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0,
        goal TEXT NOT NULL DEFAULT '',
        started_by TEXT NOT NULL DEFAULT '',
        workspace TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'default',
        started_at INTEGER,
        updated_at INTEGER NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0,
        trigger_seq INTEGER NOT NULL DEFAULT 0
      );

      INSERT OR IGNORE INTO bridge_session
        (id, active, goal, started_by, workspace, channel, started_at, updated_at, seq, trigger_seq)
      VALUES (1, 0, '', '', '', 'default', NULL, 0, 0, 0);
    `;

    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        this.db.exec("PRAGMA busy_timeout = 10000;");
        this.db.exec(schemaSql);
        this.migrateSchema();
        return;
      } catch (err) {
        const msg = String(err?.message || "");
        const busy = msg.includes("database is locked") || msg.includes("SQLITE_BUSY");
        if (busy && attempt < 24) {
          const waitUntil = Date.now() + 25 + Math.floor(Math.random() * 60);
          while (Date.now() < waitUntil) {
            // brief jittered retry when multiple agents initialize a brand-new DB simultaneously
          }
          continue;
        }
        throw err;
      }
    }
  }

  safeAddColumn(table, columnDef) {
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`);
    } catch (err) {
      const msg = String(err?.message || "");
      if (!msg.includes("duplicate column name")) {
        throw err;
      }
    }
  }

  migrateSchema() {
    this.safeAddColumn("bridge_session", "policy TEXT NOT NULL DEFAULT '{}'");
    this.safeAddColumn("agent_sessions", "progress_note TEXT NOT NULL DEFAULT ''");
    this.safeAddColumn("agent_sessions", "progress_updated_at INTEGER");
    this.safeAddColumn("agent_sessions", "usage_json TEXT NOT NULL DEFAULT '{}'");
    this.safeAddColumn("file_locks", "session_id TEXT NOT NULL DEFAULT ''");
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore close errors
    }
  }

  withWriteTx(fn) {
    const maxAttempts = 20;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn();
          this.db.exec("COMMIT");
          return result;
        } catch (innerErr) {
          try {
            this.db.exec("ROLLBACK");
          } catch {
            // ignore rollback errors
          }
          throw innerErr;
        }
      } catch (err) {
        const msg = String(err?.message || "");
        const busy = msg.includes("database is locked") || msg.includes("SQLITE_BUSY");
        if (busy && attempt < maxAttempts - 1) {
          const waitUntil = Date.now() + 15 + Math.floor(Math.random() * 45);
          while (Date.now() < waitUntil) {
            // short synchronous backoff for rare concurrent write contention
          }
          continue;
        }
        throw err;
      }
    }
  }

  // -------------------- Presence & Sessions --------------------

  upsertSession({
    sessionId,
    agentId,
    displayName,
    role,
    capabilities,
    workspace,
    channel,
    status,
    currentTaskId,
    progressNote,
    usage,
    pid = process.pid,
  }) {
    const ts = nowMs();
    const normAgent = normalizeAgentId(agentId);
    const normChannel = channel ? normalizeChannel(channel) : null;

    return this.withWriteTx(() => {
      const existing = this.db
        .prepare("SELECT * FROM agent_sessions WHERE session_id = ?")
        .get(sessionId);

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO agent_sessions
            (session_id, agent_id, display_name, role, capabilities, workspace, channel, status, current_task_id, progress_note, progress_updated_at, usage_json, pid, started_at, last_seen_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            sessionId,
            normAgent,
            displayName || normAgent,
            role || "",
            JSON.stringify(Array.isArray(capabilities) ? capabilities : []),
            workspace || "",
            normChannel || "default",
            status || "online",
            currentTaskId ?? null,
            progressNote || "",
            progressNote ? ts : null,
            JSON.stringify(usage && typeof usage === "object" ? usage : {}),
            pid ?? null,
            ts,
            ts
          );
      } else {
        const nextProgressNote =
          progressNote !== undefined ? String(progressNote || "") : existing.progress_note || "";
        const nextProgressAt =
          progressNote !== undefined && progressNote !== ""
            ? ts
            : existing.progress_updated_at ?? null;
        const nextUsageJson =
          usage !== undefined
            ? JSON.stringify(usage && typeof usage === "object" ? usage : {})
            : existing.usage_json || "{}";

        this.db
          .prepare(
            `UPDATE agent_sessions SET
              agent_id = ?,
              display_name = ?,
              role = ?,
              capabilities = ?,
              workspace = ?,
              channel = ?,
              status = ?,
              current_task_id = ?,
              progress_note = ?,
              progress_updated_at = ?,
              usage_json = ?,
              pid = ?,
              last_seen_at = ?
            WHERE session_id = ?`
          )
          .run(
            normAgent,
            displayName !== undefined ? displayName : existing.display_name,
            role !== undefined ? role : existing.role,
            capabilities !== undefined
              ? JSON.stringify(Array.isArray(capabilities) ? capabilities : [])
              : existing.capabilities,
            workspace !== undefined ? workspace : existing.workspace,
            normChannel !== null ? normChannel : existing.channel,
            status !== undefined ? status : existing.status,
            currentTaskId !== undefined ? currentTaskId : existing.current_task_id,
            nextProgressNote,
            nextProgressAt,
            nextUsageJson,
            pid ?? existing.pid,
            ts,
            sessionId
          );
      }

      return this.formatSession(
        this.db.prepare("SELECT * FROM agent_sessions WHERE session_id = ?").get(sessionId)
      );
    });
  }

  touchSession(sessionId, agentId, defaults = {}) {
    const ts = nowMs();
    const existing = this.db
      .prepare("SELECT session_id FROM agent_sessions WHERE session_id = ?")
      .get(sessionId);
    if (!existing) {
      return this.upsertSession({
        sessionId,
        agentId,
        displayName: defaults.displayName || agentId,
        workspace: defaults.workspace || "",
        channel: defaults.channel || "default",
        status: defaults.status || "online",
        pid: defaults.pid ?? process.pid,
      });
    }
    this.withWriteTx(() => {
      this.db
        .prepare("UPDATE agent_sessions SET last_seen_at = ? WHERE session_id = ?")
        .run(ts, sessionId);
    });
  }

  markSessionOffline(sessionId) {
    this.withWriteTx(() => {
      this.db
        .prepare("UPDATE agent_sessions SET status = 'offline', last_seen_at = ? WHERE session_id = ?")
        .run(nowMs(), sessionId);
    });
  }

  pruneDeadSessions() {
    const rows = this.db
      .prepare(
        "SELECT session_id, agent_id, workspace, pid, status, current_task_id, role, started_at, last_seen_at FROM agent_sessions WHERE status != 'offline'"
      )
      .all();
    const dead = new Set();
    const aliveByAgent = new Map();

    for (const row of rows) {
      if (row.pid && !isPidAlive(row.pid)) {
        dead.add(row.session_id);
      } else {
        const list = aliveByAgent.get(row.agent_id) || [];
        list.push(row);
        aliveByAgent.set(row.agent_id, list);
      }
    }

    const ts = nowMs();
    for (const [, list] of aliveByAgent.entries()) {
      if (list.length <= 1) continue;
      list.sort((a, b) => Number(b.last_seen_at || 0) - Number(a.last_seen_at || 0));
      const hasPrimary = list.some(
        (s) => s.status === "busy" || s.status === "listening" || s.current_task_id || s.role
      );
      if (!hasPrimary) continue;
      for (let i = 1; i < list.length; i++) {
        const dup = list[i];
        const ageMs = ts - Number(dup.started_at || 0);
        if (
          !dup.current_task_id &&
          !dup.role &&
          dup.status === "online" &&
          ageMs > 120_000
        ) {
          dead.add(dup.session_id);
        }
      }
    }

    if (dead.size > 0) {
      this.withWriteTx(() => {
        const stmt = this.db.prepare("UPDATE agent_sessions SET status = 'offline' WHERE session_id = ?");
        for (const sid of dead) stmt.run(sid);
      });
    }
  }

  listAgents({ includeOffline = false, channel } = {}) {
    this.pruneDeadSessions();
    const clauses = [];
    const params = [];
    if (!includeOffline) {
      clauses.push("status != 'offline'");
    }
    if (channel) {
      clauses.push("channel = ?");
      params.push(normalizeChannel(channel));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM agent_sessions ${where} ORDER BY last_seen_at DESC`)
      .all(...params);
    return rows.map((r) => this.formatSession(r));
  }

  formatSession(row) {
    if (!row) return null;
    return {
      session_id: row.session_id,
      agent_id: row.agent_id,
      display_name: row.display_name,
      role: row.role,
      capabilities: safeJsonParse(row.capabilities, []),
      workspace: row.workspace,
      channel: row.channel,
      status: row.status,
      current_task_id: row.current_task_id,
      progress_note: row.progress_note || "",
      progress_updated_at: row.progress_updated_at
        ? new Date(row.progress_updated_at).toISOString()
        : null,
      usage: safeJsonParse(row.usage_json, {}),
      pid: row.pid,
      started_at: new Date(row.started_at).toISOString(),
      last_seen_at: new Date(row.last_seen_at).toISOString(),
    };
  }

  // -------------------- Messages --------------------

  sendMessage({
    sender,
    recipient,
    body,
    subject = "",
    channel = "default",
    threadId = null,
    replyTo = null,
    taskId = null,
    priority = "normal",
    metadata = {},
  }) {
    const ts = nowMs();
    const normSender = normalizeAgentId(sender);
    const normRecipient = normalizeRecipient(recipient);
    const normChannel = normalizeChannel(channel);

    return this.withWriteTx(() => {
      let resolvedThreadId = threadId || null;
      if (!resolvedThreadId && replyTo) {
        const parent = this.db
          .prepare("SELECT id, thread_id FROM messages WHERE id = ?")
          .get(replyTo);
        if (parent) {
          resolvedThreadId = parent.thread_id || `msg-${parent.id}`;
        }
      }

      const info = this.db
        .prepare(
          `INSERT INTO messages
          (channel, thread_id, reply_to, task_id, sender, recipient, subject, body, priority, metadata, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          normChannel,
          resolvedThreadId,
          replyTo ?? null,
          taskId ?? null,
          normSender,
          normRecipient,
          subject || "",
          body,
          priority || "normal",
          JSON.stringify(metadata || {}),
          ts
        );

      const messageId = Number(info.lastInsertRowid);

      // Sender has inherently read their own message (important for broadcasts to 'all')
      this.db
        .prepare("INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at) VALUES (?, ?, ?)")
        .run(messageId, normSender, ts);

      const row = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(messageId);
      this._bumpSessionTx({
        autoActivate: true,
        triggerDashboard: true,
        actor: normSender,
        channel: normChannel,
        ts,
      });
      return this.formatMessage(row, true);
    });
  }

  readMessages({
    agentId,
    channel = "default",
    unreadOnly = true,
    from = null,
    threadId = null,
    taskId = null,
    includeSent = false,
    includeAllAgents = false,
    order = null,
    limit = 30,
    markRead = true,
    allChannels = false,
  }) {
    const normAgent = normalizeAgentId(agentId);
    const clauses = [];
    const params = [];

    if (!allChannels && channel) {
      clauses.push("m.channel = ?");
      params.push(normalizeChannel(channel));
    }

    if (!includeAllAgents) {
      if (includeSent) {
        clauses.push("(m.recipient = ? OR m.recipient = 'all' OR m.sender = ?)");
        params.push(normAgent, normAgent);
      } else {
        clauses.push("(m.recipient = ? OR (m.recipient = 'all' AND m.sender != ?))");
        params.push(normAgent, normAgent);
      }
    }

    if (from) {
      clauses.push("m.sender = ?");
      params.push(normalizeAgentId(from));
    }
    if (threadId) {
      clauses.push("m.thread_id = ?");
      params.push(threadId);
    }
    if (taskId !== null && taskId !== undefined) {
      clauses.push("m.task_id = ?");
      params.push(taskId);
    }
    if (unreadOnly) {
      clauses.push("mr.message_id IS NULL");
    }

    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
    const sortDir = (order === "asc" || order === "desc")
      ? order.toUpperCase()
      : unreadOnly
        ? "ASC"
        : "DESC";
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

    const rows = this.db
      .prepare(
        `SELECT m.*, (mr.message_id IS NOT NULL) AS is_read
         FROM messages m
         LEFT JOIN message_reads mr ON mr.message_id = m.id AND mr.agent_id = ?
         ${where}
         ORDER BY m.id ${sortDir}
         LIMIT ?`
      )
      .all(normAgent, ...params, safeLimit);

    if (markRead && rows.length > 0) {
      const ts = nowMs();
      this.withWriteTx(() => {
        const stmt = this.db.prepare(
          "INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at) VALUES (?, ?, ?)"
        );
        for (const r of rows) {
          stmt.run(r.id, normAgent, ts);
        }
      });
    }

    return rows.map((r) => this.formatMessage(r, Boolean(r.is_read)));
  }

  countUnreadMessages(agentId, channel = "default", allChannels = false) {
    const normAgent = normalizeAgentId(agentId);
    const channelClause = allChannels ? "" : "AND m.channel = ?";
    const params = allChannels ? [normAgent, normAgent, normAgent] : [normAgent, normAgent, normAgent, normalizeChannel(channel)];
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM messages m
         LEFT JOIN message_reads mr ON mr.message_id = m.id AND mr.agent_id = ?
         WHERE (m.recipient = ? OR (m.recipient = 'all' AND m.sender != ?))
           ${channelClause}
           AND mr.message_id IS NULL`
      )
      .get(...params);
    return Number(row?.cnt || 0);
  }

  formatMessage(row, isRead = false) {
    if (!row) return null;
    return {
      id: row.id,
      channel: row.channel,
      thread_id: row.thread_id,
      reply_to: row.reply_to,
      task_id: row.task_id,
      from: row.sender,
      to: row.recipient,
      subject: row.subject,
      body: row.body,
      priority: row.priority,
      metadata: safeJsonParse(row.metadata, {}),
      read: isRead,
      created_at: new Date(row.created_at).toISOString(),
    };
  }

  // -------------------- Tasks & Orchestration --------------------

  delegateTask({
    createdBy,
    to = "any",
    title,
    instructions,
    channel = "default",
    parentTaskId = null,
    priority = "normal",
    workspace = "",
    files = [],
    dependsOn = [],
    metadata = {},
  }) {
    const ts = nowMs();
    const normCreator = normalizeAgentId(createdBy);
    const normAssignee = normalizeAssignee(to);
    const normChannel = normalizeChannel(channel);
    const cleanDeps = Array.isArray(dependsOn)
      ? dependsOn.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
      : [];
    const cleanFiles = Array.isArray(files) ? files.map(String) : [];

    return this.withWriteTx(() => {
      const info = this.db
        .prepare(
          `INSERT INTO tasks
          (channel, parent_task_id, title, instructions, created_by, assigned_to, claimed_by, status, priority, workspace, files, depends_on, result, artifacts, metadata, created_at, updated_at, completed_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?, ?, ?, '', '[]', ?, ?, ?, NULL)`
        )
        .run(
          normChannel,
          parentTaskId ?? null,
          title,
          instructions,
          normCreator,
          normAssignee,
          priority || "normal",
          workspace || "",
          JSON.stringify(cleanFiles),
          JSON.stringify(cleanDeps),
          JSON.stringify(metadata || {}),
          ts,
          ts
        );

      const taskId = Number(info.lastInsertRowid);
      this.db
        .prepare(
          `INSERT INTO task_events (task_id, agent_id, event_type, note, created_at)
           VALUES (?, ?, 'created', ?, ?)`
        )
        .run(taskId, normCreator, `Delegated to ${normAssignee}: ${title}`, ts);

      this._bumpSessionTx({
        autoActivate: true,
        triggerDashboard: true,
        actor: normCreator,
        workspace: workspace || "",
        channel: normChannel,
        goal: title,
        ts,
      });

      return this.getTask(taskId, { includeEvents: false, includeMessages: false });
    });
  }

  areDependenciesSatisfied(dependsOn) {
    if (!Array.isArray(dependsOn) || dependsOn.length === 0) {
      return { ready: true, pending_dependencies: [] };
    }
    const placeholders = dependsOn.map(() => "?").join(",");
    const rows = this.db
      .prepare(`SELECT id, status, title FROM tasks WHERE id IN (${placeholders})`)
      .all(...dependsOn);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const pending = [];
    for (const depId of dependsOn) {
      const dep = byId.get(depId);
      if (!dep) {
        pending.push({ id: depId, status: "missing" });
      } else if (dep.status !== "completed") {
        pending.push({ id: dep.id, status: dep.status, title: dep.title });
      }
    }
    return { ready: pending.length === 0, pending_dependencies: pending };
  }

  formatTask(row) {
    if (!row) return null;
    const dependsOn = safeJsonParse(row.depends_on, []);
    const depState = this.areDependenciesSatisfied(dependsOn);
    return {
      id: row.id,
      channel: row.channel,
      parent_task_id: row.parent_task_id,
      title: row.title,
      instructions: row.instructions,
      created_by: row.created_by,
      assigned_to: row.assigned_to,
      claimed_by: row.claimed_by,
      status: row.status,
      priority: row.priority,
      workspace: row.workspace,
      files: safeJsonParse(row.files, []),
      depends_on: dependsOn,
      ready: row.status === "pending" && depState.ready,
      pending_dependencies: depState.pending_dependencies,
      result: row.result,
      artifacts: safeJsonParse(row.artifacts, []),
      metadata: safeJsonParse(row.metadata, {}),
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
      completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    };
  }

  formatTaskSummary(row) {
    if (!row) return null;
    const dependsOn = safeJsonParse(row.depends_on, []);
    const depState = this.areDependenciesSatisfied(dependsOn);
    const files = safeJsonParse(row.files, []);
    const res = String(row.result || "");
    return {
      id: row.id,
      channel: row.channel,
      parent_task_id: row.parent_task_id,
      title: row.title,
      created_by: row.created_by,
      assigned_to: row.assigned_to,
      claimed_by: row.claimed_by,
      status: row.status,
      priority: row.priority,
      ready: row.status === "pending" && depState.ready,
      depends_on: dependsOn,
      pending_dependencies: depState.pending_dependencies,
      files_count: files.length,
      result_preview: res.length > 200 ? `${res.slice(0, 200)}...` : res,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
      completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    };
  }

  getTask(taskId, { includeEvents = true, includeMessages = true, includeSubtasks = true } = {}) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
    if (!row) return null;
    const task = this.formatTask(row);
    if (includeSubtasks) {
      const subs = this.db
        .prepare("SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY id ASC")
        .all(taskId);
      task.subtasks = subs.map((s) => this.formatTask(s));
    }
    if (includeEvents) {
      const events = this.db
        .prepare("SELECT * FROM task_events WHERE task_id = ? ORDER BY id ASC")
        .all(taskId);
      task.events = events.map((e) => ({
        id: e.id,
        agent_id: e.agent_id,
        event_type: e.event_type,
        note: e.note,
        created_at: new Date(e.created_at).toISOString(),
      }));
    }
    if (includeMessages) {
      const msgs = this.db
        .prepare("SELECT * FROM messages WHERE task_id = ? ORDER BY id ASC")
        .all(taskId);
      task.messages = msgs.map((m) => this.formatMessage(m, true));
    }
    return task;
  }

  listTasks({
    agentId = null,
    channel = "default",
    allChannels = false,
    assignee = "all",
    createdBy = null,
    status = null,
    parentTaskId = null,
    readyOnly = false,
    compact = true,
    limit = 50,
  } = {}) {
    const clauses = [];
    const params = [];

    if (!allChannels && channel) {
      clauses.push("channel = ?");
      params.push(normalizeChannel(channel));
    }

    if (assignee && assignee !== "all") {
      if (assignee === "me" && agentId) {
        const norm = normalizeAgentId(agentId);
        clauses.push("(assigned_to = ? OR claimed_by = ? OR (assigned_to = 'any' AND status = 'pending'))");
        params.push(norm, norm);
      } else if (assignee === "mine_only" && agentId) {
        const norm = normalizeAgentId(agentId);
        clauses.push("(assigned_to = ? OR claimed_by = ?)");
        params.push(norm, norm);
      } else {
        clauses.push("assigned_to = ?");
        params.push(normalizeAssignee(assignee));
      }
    }

    if (createdBy) {
      clauses.push("created_by = ?");
      params.push(normalizeAgentId(createdBy));
    }

    if (status) {
      if (Array.isArray(status)) {
        const ph = status.map(() => "?").join(",");
        clauses.push(`status IN (${ph})`);
        params.push(...status);
      } else if (status === "active") {
        clauses.push("status IN ('pending', 'in_progress', 'blocked', 'review')");
      } else {
        clauses.push("status = ?");
        params.push(status);
      }
    }

    if (parentTaskId !== null && parentTaskId !== undefined) {
      clauses.push("parent_task_id = ?");
      params.push(parentTaskId);
    }

    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks ${where}
         ORDER BY
           CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END ASC,
           id DESC
         LIMIT ?`
      )
      .all(...params, safeLimit);

    let formatted = rows.map((r) => (compact ? this.formatTaskSummary(r) : this.formatTask(r)));
    if (readyOnly) {
      formatted = formatted.filter((t) => t.ready);
    }
    return formatted;
  }

  claimTask({ taskId, agentId, sessionId = null, force = false }) {
    const normAgent = normalizeAgentId(agentId);
    const ts = nowMs();

    return this.withWriteTx(() => {
      const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
      if (!row) {
        return { ok: false, error: `Task #${taskId} not found.` };
      }

      if (row.status !== "pending" && !force) {
        return {
          ok: false,
          error: `Task #${taskId} is currently '${row.status}' (claimed_by: ${row.claimed_by || "none"}). Pass force=true only if intentionally taking over.`,
          task: this.formatTask(row),
        };
      }

      if (row.assigned_to !== "any" && row.assigned_to !== normAgent && !force) {
        return {
          ok: false,
          error: `Task #${taskId} is assigned to '${row.assigned_to}', not '${normAgent}'. Pass force=true to override.`,
          task: this.formatTask(row),
        };
      }

      const dependsOn = safeJsonParse(row.depends_on, []);
      const depState = this.areDependenciesSatisfied(dependsOn);
      if (!depState.ready && !force) {
        return {
          ok: false,
          error: `Task #${taskId} is waiting on unfinished dependencies: ${JSON.stringify(depState.pending_dependencies)}`,
          task: this.formatTask(row),
        };
      }

      this.db
        .prepare(
          `UPDATE tasks
           SET status = 'in_progress', claimed_by = ?, assigned_to = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(normAgent, normAgent, ts, taskId);

      this.db
        .prepare(
          `INSERT INTO task_events (task_id, agent_id, event_type, note, created_at)
           VALUES (?, ?, 'claimed', ?, ?)`
        )
        .run(taskId, normAgent, `Claimed by ${normAgent}`, ts);

      if (sessionId) {
        this.db
          .prepare(
            "UPDATE agent_sessions SET status = 'busy', current_task_id = ?, progress_note = ?, progress_updated_at = ?, last_seen_at = ? WHERE session_id = ?"
          )
          .run(taskId, `Working on #${taskId}: ${row.title}`, ts, ts, sessionId);
      }

      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
      const sess = this.getBridgeSession();
      const response = { ok: true, task: this.getTask(taskId) };
      if (sess.policy && Object.keys(sess.policy).length > 0) {
        response.session_policy = sess.policy;
      }
      return response;
    });
  }

  updateTask({
    taskId,
    agentId,
    sessionId = null,
    status = null,
    note = "",
    result = null,
    artifacts = null,
    reassignTo = null,
    notifyCreator = true,
    usage = null,
  }) {
    const normAgent = normalizeAgentId(agentId);
    const ts = nowMs();

    return this.withWriteTx(() => {
      const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
      if (!row) {
        return { ok: false, error: `Task #${taskId} not found.` };
      }

      const nextStatus = status || row.status;
      const nextAssignee = reassignTo ? normalizeAssignee(reassignTo) : row.assigned_to;
      const nextClaimedBy = reassignTo
        ? (nextStatus === "pending" ? null : row.claimed_by)
        : row.claimed_by || (nextStatus === "in_progress" ? normAgent : null);
      const nextResult = result !== null && result !== undefined ? result : row.result;
      const nextArtifacts =
        artifacts !== null && artifacts !== undefined
          ? JSON.stringify(Array.isArray(artifacts) ? artifacts.map(String) : [])
          : row.artifacts;
      const completedAt =
        nextStatus === "completed" || nextStatus === "failed" || nextStatus === "cancelled"
          ? ts
          : row.completed_at;

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, assigned_to = ?, claimed_by = ?, result = ?, artifacts = ?, updated_at = ?, completed_at = ?
           WHERE id = ?`
        )
        .run(nextStatus, nextAssignee, nextClaimedBy, nextResult, nextArtifacts, ts, completedAt, taskId);

      const eventParts = [];
      if (status && status !== row.status) eventParts.push(`status: ${row.status} -> ${nextStatus}`);
      if (reassignTo && nextAssignee !== row.assigned_to) eventParts.push(`reassigned: ${row.assigned_to} -> ${nextAssignee}`);
      if (note) eventParts.push(note);
      const eventType =
        nextStatus !== row.status
          ? nextStatus
          : reassignTo
            ? "reassigned"
            : "progress";

      this.db
        .prepare(
          `INSERT INTO task_events (task_id, agent_id, event_type, note, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(taskId, normAgent, eventType, eventParts.join(" | ") || "Updated task", ts);

      let releasedLocks = 0;
      if (["completed", "failed", "cancelled", "review"].includes(nextStatus)) {
        releasedLocks = this.db
          .prepare("DELETE FROM file_locks WHERE task_id = ?")
          .run(taskId).changes;
      }

      if (sessionId) {
        if (["completed", "failed", "cancelled", "review"].includes(nextStatus)) {
          this.db
            .prepare(
              `UPDATE agent_sessions
               SET status = 'idle',
                   current_task_id = CASE WHEN current_task_id = ? THEN NULL ELSE current_task_id END,
                   progress_note = ?,
                   progress_updated_at = ?,
                   usage_json = CASE WHEN ? IS NOT NULL THEN ? ELSE usage_json END,
                   last_seen_at = ?
               WHERE session_id = ?`
            )
            .run(
              taskId,
              note || `Finished #${taskId} (${nextStatus})`,
              ts,
              usage ? 1 : null,
              usage ? JSON.stringify(usage) : null,
              ts,
              sessionId
            );
        } else if (note || usage) {
          this.db
            .prepare(
              `UPDATE agent_sessions
               SET progress_note = CASE WHEN ? != '' THEN ? ELSE progress_note END,
                   progress_updated_at = CASE WHEN ? != '' THEN ? ELSE progress_updated_at END,
                   usage_json = CASE WHEN ? IS NOT NULL THEN ? ELSE usage_json END,
                   last_seen_at = ?
               WHERE session_id = ?`
            )
            .run(
              note || "",
              note || "",
              note || "",
              ts,
              usage ? 1 : null,
              usage ? JSON.stringify(usage) : null,
              ts,
              sessionId
            );
        }
      }

      // Auto-notify relevant peer on handoff or completion
      if (notifyCreator) {
        const summaryLines = [];
        if (note) summaryLines.push(note);
        if (result) summaryLines.push(`Result:\n${result}`);
        const bodyText = summaryLines.join("\n\n") || `Task #${taskId} (${row.title}) is now '${nextStatus}'.`;

        if (reassignTo && nextAssignee !== "any" && nextAssignee !== normAgent) {
          this.db
            .prepare(
              `INSERT INTO messages (channel, thread_id, reply_to, task_id, sender, recipient, subject, body, priority, metadata, created_at)
               VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              row.channel,
              `task-${taskId}`,
              taskId,
              normAgent,
              nextAssignee,
              `[Task #${taskId} Handoff] ${row.title}`,
              bodyText,
              row.priority,
              JSON.stringify({ auto_notification: true, task_status: nextStatus }),
              ts
            );
        }

        if (
          ["completed", "failed", "blocked", "review"].includes(nextStatus) &&
          row.created_by !== normAgent &&
          row.created_by !== nextAssignee
        ) {
          this.db
            .prepare(
              `INSERT INTO messages (channel, thread_id, reply_to, task_id, sender, recipient, subject, body, priority, metadata, created_at)
               VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              row.channel,
              `task-${taskId}`,
              taskId,
              normAgent,
              row.created_by,
              `[Task #${taskId} ${nextStatus.toUpperCase()}] ${row.title}`,
              bodyText,
              nextStatus === "blocked" || nextStatus === "failed" ? "high" : row.priority,
              JSON.stringify({ auto_notification: true, task_status: nextStatus }),
              ts
            );
        }
      }

      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
      return { ok: true, released_locks: releasedLocks, task: this.getTask(taskId) };
    });
  }

  // -------------------- Shared Memory (Blackboard) --------------------

  setMemory({ channel = "default", namespace = "general", key, value, agentId }) {
    const ts = nowMs();
    const normChannel = normalizeChannel(channel);
    const normNs = String(namespace || "general").trim().toLowerCase() || "general";
    const normAgent = normalizeAgentId(agentId);
    const serialized = typeof value === "string" ? value : JSON.stringify(value);

    return this.withWriteTx(() => {
      this.db
        .prepare(
          `INSERT INTO shared_memory (channel, namespace, key, value, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel, namespace, key) DO UPDATE SET
             value = excluded.value,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`
        )
        .run(normChannel, normNs, key, serialized, normAgent, ts);

      const entry = {
        channel: normChannel,
        namespace: normNs,
        key,
        value: serialized,
        updated_by: normAgent,
        updated_at: new Date(ts).toISOString(),
      };
      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
      return entry;
    });
  }

  getMemory({ channel = "default", namespace = "general", key }) {
    const normChannel = normalizeChannel(channel);
    const normNs = String(namespace || "general").trim().toLowerCase() || "general";
    const row = this.db
      .prepare("SELECT * FROM shared_memory WHERE channel = ? AND namespace = ? AND key = ?")
      .get(normChannel, normNs, key);
    if (!row) return null;
    return {
      channel: row.channel,
      namespace: row.namespace,
      key: row.key,
      value: row.value,
      updated_by: row.updated_by,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  listMemory({ channel = "default", namespace = null } = {}) {
    const normChannel = normalizeChannel(channel);
    const rows = namespace
      ? this.db
          .prepare("SELECT * FROM shared_memory WHERE channel = ? AND namespace = ? ORDER BY updated_at DESC")
          .all(normChannel, String(namespace).trim().toLowerCase())
      : this.db
          .prepare("SELECT * FROM shared_memory WHERE channel = ? ORDER BY namespace ASC, key ASC")
          .all(normChannel);

    return rows.map((row) => ({
      channel: row.channel,
      namespace: row.namespace,
      key: row.key,
      preview: row.value.length > 240 ? `${row.value.slice(0, 240)}...` : row.value,
      length: row.value.length,
      updated_by: row.updated_by,
      updated_at: new Date(row.updated_at).toISOString(),
    }));
  }

  deleteMemory({ channel = "default", namespace = "general", key }) {
    const normChannel = normalizeChannel(channel);
    const normNs = String(namespace || "general").trim().toLowerCase() || "general";
    return this.withWriteTx(() => {
      const info = this.db
        .prepare("DELETE FROM shared_memory WHERE channel = ? AND namespace = ? AND key = ?")
        .run(normChannel, normNs, key);
      return { deleted: info.changes > 0 };
    });
  }

  // -------------------- Cooperative File Locks --------------------

  pruneExpiredLocks() {
    this.withWriteTx(() => {
      this.db.prepare("DELETE FROM file_locks WHERE expires_at <= ?").run(nowMs());
    });
  }

  acquireFileLock({ filePath, agentId, sessionId = "", taskId = null, reason = "", ttlSeconds = 900 }) {
    const normAgent = normalizeAgentId(agentId);
    const pathKey = normalizeFilePathKey(filePath);
    const ts = nowMs();
    const expiresAt = ts + Math.max(30, Math.min(7200, Number(ttlSeconds) || 900)) * 1000;

    return this.withWriteTx(() => {
      this.db.prepare("DELETE FROM file_locks WHERE expires_at <= ?").run(ts);
      const existing = this.db.prepare("SELECT * FROM file_locks WHERE path_key = ?").get(pathKey);
      if (existing && existing.agent_id !== normAgent) {
        return {
          ok: false,
          conflict: true,
          error: `File is currently locked by '${existing.agent_id}' until ${new Date(existing.expires_at).toISOString()}`,
          lock: this.formatLock(existing),
        };
      }

      this.db
        .prepare(
          `INSERT INTO file_locks (path_key, display_path, agent_id, session_id, task_id, reason, acquired_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(path_key) DO UPDATE SET
             display_path = excluded.display_path,
             session_id = excluded.session_id,
             task_id = excluded.task_id,
             reason = excluded.reason,
             expires_at = excluded.expires_at`
        )
        .run(pathKey, filePath, normAgent, sessionId || "", taskId ?? null, reason || "", ts, expiresAt);

      const updated = this.db.prepare("SELECT * FROM file_locks WHERE path_key = ?").get(pathKey);
      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
      return { ok: true, lock: this.formatLock(updated) };
    });
  }

  releaseFileLock({ filePath, agentId, force = false }) {
    const normAgent = normalizeAgentId(agentId);
    const pathKey = normalizeFilePathKey(filePath);

    return this.withWriteTx(() => {
      const existing = this.db.prepare("SELECT * FROM file_locks WHERE path_key = ?").get(pathKey);
      if (!existing) return { ok: true, released: false, note: "Lock was not held." };
      if (existing.agent_id !== normAgent && !force) {
        return {
          ok: false,
          error: `Lock is owned by '${existing.agent_id}', not '${normAgent}'. Pass force=true to override.`,
          lock: this.formatLock(existing),
        };
      }
      this.db.prepare("DELETE FROM file_locks WHERE path_key = ?").run(pathKey);
      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts: nowMs() });
      return { ok: true, released: true };
    });
  }

  releaseAllLocksForAgent(agentId) {
    const normAgent = normalizeAgentId(agentId);
    return this.withWriteTx(() => {
      const info = this.db.prepare("DELETE FROM file_locks WHERE agent_id = ?").run(normAgent);
      if (info.changes > 0) {
        this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts: nowMs() });
      }
      return { ok: true, released_count: info.changes };
    });
  }

  listFileLocks() {
    this.pruneExpiredLocks();
    const rows = this.db.prepare("SELECT * FROM file_locks ORDER BY acquired_at DESC").all();
    return rows.map((r) => this.formatLock(r));
  }

  formatLock(row) {
    return {
      path: row.display_path,
      agent_id: row.agent_id,
      session_id: row.session_id || "",
      task_id: row.task_id,
      reason: row.reason,
      acquired_at: new Date(row.acquired_at).toISOString(),
      expires_at: new Date(row.expires_at).toISOString(),
    };
  }

  // -------------------- Maintenance / Cleanup --------------------

  cleanup({ action, agentId, channel = "default" }) {
    const normAgent = normalizeAgentId(agentId);
    const normChannel = normalizeChannel(channel);
    const ts = nowMs();

    return this.withWriteTx(() => {
      if (action === "mark_all_read") {
        const unread = this.db
          .prepare(
            `SELECT m.id FROM messages m
             LEFT JOIN message_reads mr ON mr.message_id = m.id AND mr.agent_id = ?
             WHERE m.channel = ? AND (m.recipient = ? OR m.recipient = 'all') AND mr.message_id IS NULL`
          )
          .all(normAgent, normChannel, normAgent);
        const stmt = this.db.prepare(
          "INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at) VALUES (?, ?, ?)"
        );
        for (const row of unread) stmt.run(row.id, normAgent, ts);
        return { ok: true, action, marked_read: unread.length };
      }

      if (action === "archive_completed") {
        const info = this.db
          .prepare("DELETE FROM tasks WHERE channel = ? AND status IN ('completed', 'failed', 'cancelled')")
          .run(normChannel);
        return { ok: true, action, deleted_tasks: info.changes };
      }

      if (action === "clear_channel") {
        const msgs = this.db.prepare("DELETE FROM messages WHERE channel = ?").run(normChannel).changes;
        const tasks = this.db.prepare("DELETE FROM tasks WHERE channel = ?").run(normChannel).changes;
        const mem = this.db.prepare("DELETE FROM shared_memory WHERE channel = ?").run(normChannel).changes;
        this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
        return { ok: true, action, channel: normChannel, deleted_messages: msgs, deleted_tasks: tasks, deleted_memory: mem };
      }

      return { ok: false, error: `Unknown cleanup action: ${action}` };
    });
  }

  // -------------------- On-Demand Bridge Session & Live State Export --------------------

  _bumpSessionTx({
    autoActivate = false,
    triggerDashboard = false,
    actor = "",
    workspace = "",
    channel = "",
    goal = "",
    ts = nowMs(),
  } = {}) {
    const cur = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
    if (!cur) return;
    const wasActive = Boolean(cur.active);
    const nextActive = autoActivate ? 1 : cur.active;
    const nextStartedAt = !wasActive && nextActive ? ts : cur.started_at;
    const nextStartedBy = !wasActive && nextActive ? actor || cur.started_by : cur.started_by;
    const nextWorkspace = workspace || cur.workspace;
    const nextChannel = channel ? normalizeChannel(channel) : cur.channel;
    const nextGoal = !wasActive && nextActive && goal ? goal : cur.goal || goal || "";
    const nextSeq = Number(cur.seq || 0) + 1;
    const nextTriggerSeq = triggerDashboard ? Number(cur.trigger_seq || 0) + 1 : Number(cur.trigger_seq || 0);

    this.db
      .prepare(
        `UPDATE bridge_session
         SET active = ?, goal = ?, started_by = ?, workspace = ?, channel = ?,
             started_at = ?, updated_at = ?, seq = ?, trigger_seq = ?
         WHERE id = 1`
      )
      .run(
        nextActive,
        nextGoal,
        nextStartedBy,
        nextWorkspace,
        nextChannel,
        nextStartedAt ?? null,
        ts,
        nextSeq,
        nextTriggerSeq
      );
  }

  getBridgeSession() {
    const row = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
    if (!row) {
      return {
        active: false,
        goal: "",
        started_by: "",
        workspace: "",
        channel: "default",
        policy: {},
        started_at: null,
        updated_at: null,
        seq: 0,
        trigger_seq: 0,
      };
    }
    return {
      active: Boolean(row.active),
      goal: row.goal || "",
      started_by: row.started_by || "",
      workspace: row.workspace || "",
      channel: row.channel || "default",
      policy: safeJsonParse(row.policy, {}),
      started_at: row.started_at ? new Date(row.started_at).toISOString() : null,
      updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      seq: Number(row.seq || 0),
      trigger_seq: Number(row.trigger_seq || 0),
    };
  }

  startBridgeSession({
    agentId = "user",
    goal = "",
    workspace = "",
    channel = "default",
    policy = null,
    clearPrevious = false,
  } = {}) {
    const ts = nowMs();
    const normAgent = normalizeAgentId(agentId, { fallback: "user" });
    const normChannel = normalizeChannel(channel);

    const session = this.withWriteTx(() => {
      if (clearPrevious) {
        this.db.prepare("DELETE FROM messages WHERE channel = ?").run(normChannel);
        this.db.prepare("DELETE FROM tasks WHERE channel = ?").run(normChannel);
        this.db.prepare("DELETE FROM shared_memory WHERE channel = ?").run(normChannel);
      }
      const cur = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
      const nextSeq = Number(cur?.seq || 0) + 1;
      const nextTriggerSeq = Number(cur?.trigger_seq || 0) + 1;
      const nextPolicyJson =
        policy !== null && policy !== undefined
          ? JSON.stringify(policy && typeof policy === "object" ? policy : {})
          : cur?.policy || "{}";
      this.db
        .prepare(
          `UPDATE bridge_session
           SET active = 1, goal = ?, started_by = ?, workspace = ?, channel = ?, policy = ?,
               started_at = ?, updated_at = ?, seq = ?, trigger_seq = ?
           WHERE id = 1`
        )
        .run(goal || "", normAgent, workspace || "", normChannel, nextPolicyJson, ts, ts, nextSeq, nextTriggerSeq);
      return this.getBridgeSession();
    });

    this.writeLiveState();
    return session;
  }

  stopBridgeSession({ agentId = "user", releaseLocks = true } = {}) {
    const ts = nowMs();
    const session = this.withWriteTx(() => {
      if (releaseLocks) {
        this.db.prepare("DELETE FROM file_locks").run();
      }
      const cur = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
      const nextSeq = Number(cur?.seq || 0) + 1;
      this.db
        .prepare(
          `UPDATE bridge_session
           SET active = 0, updated_at = ?, seq = ?
           WHERE id = 1`
        )
        .run(ts, nextSeq);
      return this.getBridgeSession();
    });

    this.writeLiveState();
    return session;
  }

  computeAlerts(agents = [], tasks = [], { unclaimedAfterSec = 30 } = {}) {
    const alerts = [];
    const now = nowMs();
    const agentsById = new Map();
    for (const a of agents) {
      const list = agentsById.get(a.agent_id) || [];
      list.push(a);
      agentsById.set(a.agent_id, list);
    }

    for (const t of tasks) {
      if (t.status === "review") {
        alerts.push({
          kind: "review_waiting",
          task_id: t.id,
          title: t.title,
          claimed_by: t.claimed_by || t.assigned_to,
          created_by: t.created_by,
        });
      } else if (t.status === "pending" && t.ready && t.assigned_to && t.assigned_to !== "any") {
        const updatedMs = Date.parse(t.updated_at || t.created_at || 0);
        const waitSec = Number.isFinite(updatedMs) ? Math.max(0, Math.floor((now - updatedMs) / 1000)) : 0;
        const peers = agentsById.get(t.assigned_to) || [];
        const isListeningOrBusy = peers.some((p) => p.status === "listening" || p.status === "busy");
        if (!isListeningOrBusy && waitSec >= unclaimedAfterSec) {
          alerts.push({
            kind: "unclaimed_ready_task",
            task_id: t.id,
            title: t.title,
            assigned_to: t.assigned_to,
            waiting_seconds: waitSec,
            assignee_status: peers.length > 0 ? peers[0].status : "offline",
          });
        }
      }
    }

    return alerts;
  }

  writeLiveState({ allowSyncCli = false, forceRefresh = false } = {}) {
    if (!this.liveStatePath) return;
    try {
      const session = this.getBridgeSession();
      const agents = this.listAgents({ includeOffline: false });
      const tasks = this.listTasks({ allChannels: true, compact: false, limit: 40 });
      const locks = this.listFileLocks();
      const alerts = this.computeAlerts(agents, tasks);
      const usage = collectAllUsage(agents, { allowSyncCli, forceRefresh });
      const recentMessages = this.db
        .prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 40")
        .all()
        .reverse()
        .map((r) => this.formatMessage(r, false));
      const memoryRows = this.db
        .prepare("SELECT * FROM shared_memory ORDER BY updated_at DESC LIMIT 30")
        .all();
      const memory = memoryRows.map((row) => ({
        channel: row.channel,
        namespace: row.namespace,
        key: row.key,
        value: row.value,
        updated_by: row.updated_by,
        updated_at: new Date(row.updated_at).toISOString(),
      }));

      const payload = {
        exported_at: new Date().toISOString(),
        db_path: this.dbPath,
        session,
        agents,
        tasks,
        messages: recentMessages,
        locks,
        memory,
        alerts,
        usage,
      };

      const tmpPath = `${this.liveStatePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
      try {
        fs.renameSync(tmpPath, this.liveStatePath);
      } catch {
        // Fallback if another process momentarily holds the file on Windows
        fs.writeFileSync(this.liveStatePath, JSON.stringify(payload, null, 2), "utf8");
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore
        }
      }
    } catch {
      // Non-fatal: never break MCP tool calls if live-state export hits transient I/O contention
    }
  }

  // -------------------- Snapshot --------------------

  getSnapshot({
    agentId,
    channel = "default",
    allChannels = false,
    compact = true,
    includeUsage = false,
    allowSyncCli = false,
    forceRefresh = false,
  }) {
    const normAgent = normalizeAgentId(agentId);
    const session = this.getBridgeSession();
    const agents = this.listAgents({ includeOffline: false });
    const unreadCount = this.countUnreadMessages(normAgent, channel, allChannels);
    const activeTasks = this.listTasks({
      agentId: normAgent,
      channel,
      allChannels,
      status: "active",
      compact,
      limit: 50,
    });
    const locks = this.listFileLocks();
    const memoryKeys = this.listMemory({ channel });
    const alerts = this.computeAlerts(agents, activeTasks);

    const snapshot = {
      you: normAgent,
      bridge_session: session,
      channel: allChannels ? "*" : normalizeChannel(channel),
      online_agents: agents,
      unread_messages_for_you: unreadCount,
      active_tasks: activeTasks,
      file_locks: locks,
      shared_memory_keys: memoryKeys,
      alerts,
    };
    if (includeUsage) {
      snapshot.usage = collectAllUsage(agents, { allowSyncCli, forceRefresh });
    }
    return snapshot;
  }
}
