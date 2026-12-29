import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { timezoneOffset } from "./clock.mjs";
import { collectAllUsage, readLimits, spanText } from "./usage.mjs";
import { findAgentProgram } from "./agent-cli.mjs";
import { projectOf } from "./project.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_DB_PATH = path.join(__dirname, "data", "bridge.db");

const OPEN_STATES = ["pending", "in_progress", "blocked", "review"];
const ENDED_STATES = ["completed", "failed", "cancelled"];
const LIVE_WORKER_STATES = ["starting", "running", "stopping"];
const TOOL_AGENTS = ["claude", "codex", "gemini"];
// A task without a sign of life for this long is worth a look
const STALLED_AFTER_MS = 20 * 60_000;
// Longer results stay in the task; the message about it only carries the beginning
const RESULT_IN_MESSAGE = 1500;
// Unread messages older than this don't greet a new session
const OLD_MESSAGE_MS = 6 * 3_600_000;

function clip(text, max) {
  const s = String(text ?? "");
  return s.length > max ? `${s.slice(0, max).trimEnd()}…` : s;
}

function agoText(ms) {
  return ms ? `${spanText(nowMs() - ms)} ago` : null;
}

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

      CREATE TABLE IF NOT EXISTS workers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_id TEXT NOT NULL,
        task_id INTEGER,
        channel TEXT NOT NULL DEFAULT 'default',
        created_by TEXT NOT NULL,
        workspace TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        access TEXT NOT NULL DEFAULT 'read',
        minutes INTEGER NOT NULL DEFAULT 20,
        status TEXT NOT NULL DEFAULT 'starting',
        pid INTEGER,
        child_pid INTEGER,
        exit_code INTEGER,
        note TEXT NOT NULL DEFAULT '',
        log_path TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        ended_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS projects (
        channel TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root TEXT NOT NULL,
        last_used_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tool_stats (
        channel TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        calls INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0,
        characters INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (channel, agent_id, tool)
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
    this.safeAddColumn("agent_sessions", "last_call_at INTEGER");
    this.safeAddColumn("bridge_session", "overtime TEXT NOT NULL DEFAULT '{}'");
    this.safeAddColumn("shared_memory", "version INTEGER NOT NULL DEFAULT 1");
    this.safeAddColumn("workers", "activity TEXT NOT NULL DEFAULT '{}'");
    this.safeAddColumn("workers", "lead INTEGER NOT NULL DEFAULT 0");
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
      this.upsertSession({
        sessionId,
        agentId,
        displayName: defaults.displayName || agentId,
        workspace: defaults.workspace || "",
        channel: defaults.channel || "default",
        status: defaults.status || "online",
        pid: defaults.pid ?? process.pid,
      });
    }
    // The heartbeat only says that the program is open. A tool call says that somebody is at work.
    this.withWriteTx(() => {
      this.db
        .prepare(
          "UPDATE agent_sessions SET last_seen_at = ?, last_call_at = CASE WHEN ? THEN ? ELSE last_call_at END WHERE session_id = ?"
        )
        .run(ts, defaults.call ? 1 : 0, ts, sessionId);
    });
  }

  /**
   * What an agent is doing: 'listening' (gets messages and tasks at once), 'working', 'active'
   * (used the bridge just now), 'open' (the program runs, but nothing reaches it until somebody
   * writes to it) or 'offline'.
   */
  presenceOf(row) {
    if (row.status === "offline") return "offline";
    if (row.status === "listening") return "listening";
    const quiet = row.last_call_at ? nowMs() - Number(row.last_call_at) : Infinity;
    if (row.current_task_id && quiet < STALLED_AFTER_MS) return "working";
    return quiet < 120_000 ? "active" : "open";
  }

  /** The state of an agent over all its open programs, best one first. */
  bestPresence(agentId, agents = this.listAgents()) {
    const states = agents.filter((a) => a.agent_id === agentId).map((a) => a.presence);
    return ["listening", "working", "active", "open"].find((s) => states.includes(s)) || "offline";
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
    // A task that somebody else closed or took over is nobody's current task any more
    const holds = this.db.prepare(
      "SELECT 1 FROM tasks WHERE id = ? AND claimed_by = ? AND status IN ('in_progress', 'blocked')"
    );
    return rows.map((r) =>
      this.formatSession(
        r.current_task_id && !holds.get(r.current_task_id, r.agent_id)
          ? { ...r, current_task_id: null, progress_note: "", status: r.status === "busy" ? "idle" : r.status }
          : r
      )
    );
  }

  /**
   * Everybody who used the bridge in this session, also those who left, once per agent: the program
   * that is most at work, and how many background runs there were.
   */
  sessionAgents(session = this.getBridgeSession()) {
    const since = Date.parse(session.started_at || "");
    if (!Number.isFinite(since)) return [];
    const open = new Map(this.listAgents().map((a) => [a.session_id, a]));
    const rank = ["working", "listening", "active", "open", "offline"];
    const found = new Map();
    for (const row of this.db.prepare("SELECT * FROM agent_sessions WHERE last_call_at >= ? ORDER BY last_call_at DESC").all(since)) {
      const a = open.get(row.session_id) || { ...this.formatSession({ ...row, status: "offline" }), current_task_id: null, progress_note: "" };
      const best = found.get(a.agent_id);
      if (!best) found.set(a.agent_id, a);
      else if (rank.indexOf(a.presence) < rank.indexOf(best.presence)) found.set(a.agent_id, { ...a, role: a.role || best.role });
    }
    const runs = this.db
      .prepare("SELECT agent_id, COUNT(*) AS n, SUM(status IN ('starting', 'running', 'stopping')) AS live FROM workers WHERE channel = ? AND started_at >= ? GROUP BY agent_id")
      .all(session.channel, since);
    for (const r of runs) {
      const a = found.get(r.agent_id) || { agent_id: r.agent_id, display_name: r.agent_id, role: "", presence: "background" };
      found.set(r.agent_id, { ...a, runs: { all: Number(r.n), live: Number(r.live) } });
    }
    return [...found.values()].sort((a, b) => TOOL_AGENTS.indexOf(a.agent_id) - TOOL_AGENTS.indexOf(b.agent_id));
  }

  /** For each agent: how many of its programs are connected, and whether it can be called from the command line. */
  connections(agents = this.listAgents()) {
    if (!(nowMs() - this.programs?.at < 60_000)) {
      this.programs = { at: nowMs() };
      for (const id of TOOL_AGENTS) {
        try {
          this.programs[id] = Boolean(findAgentProgram(id));
        } catch {
          this.programs[id] = false;
        }
      }
    }
    return Object.fromEntries(
      TOOL_AGENTS.map((id) => [id, { connected: agents.filter((a) => a.agent_id === id).length, callable: this.programs[id] }])
    );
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
      presence: this.presenceOf(row),
      last_call_at: row.last_call_at ? new Date(row.last_call_at).toISOString() : null,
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

  /** Below these percentages of a limit the bridge warns, or gives no new task. */
  usageGuard() {
    const own = this.getBridgeSession().policy?.usage_guard;
    const pick = (value, env, fallback) => {
      const n = Number(value ?? process.env[env] ?? fallback);
      return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : fallback;
    };
    return {
      warn_below: pick(own?.warn_below, "BRIDGE_WARN_BELOW", 15),
      stop_below: pick(own?.stop_below, "BRIDGE_STOP_BELOW", 5),
    };
  }

  /** Why an agent should not get a new task now, or null. An old reading stops nobody. */
  usageProblem(limits, guard = this.usageGuard()) {
    if (!limits || limits.stale) return null;
    const { label, left_percent: left, resets_in: resets } = limits.lowest;
    if (left >= guard.warn_below) return null;
    return {
      stop: left < guard.stop_below,
      text: `${limits.agent_id} has ${left} % of its ${label} left${resets ? `, and it resets in ${resets}` : ""}`,
    };
  }

  claimTask({ taskId, agentId, sessionId = null, force = false, limits = null }) {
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
          task: this.formatTaskSummary(row),
        };
      }

      if (row.assigned_to !== "any" && row.assigned_to !== normAgent && !force) {
        return {
          ok: false,
          error: `Task #${taskId} is assigned to '${row.assigned_to}', not '${normAgent}'. Pass force=true to override.`,
          task: this.formatTaskSummary(row),
        };
      }

      const problem = this.usageProblem(limits);
      if (problem?.stop && !force) {
        return {
          ok: false,
          low_usage: true,
          error: `Not claimed: ${problem.text}, so task #${taskId} could break off half way. Leave it for the others, or pass force=true if it is really small.`,
          task: this.formatTaskSummary(row),
        };
      }

      const dependsOn = safeJsonParse(row.depends_on, []);
      const depState = this.areDependenciesSatisfied(dependsOn);
      if (!depState.ready && !force) {
        return {
          ok: false,
          error: `Task #${taskId} is waiting on unfinished dependencies: ${JSON.stringify(depState.pending_dependencies)}`,
          task: this.formatTaskSummary(row),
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
      const response = {
        ok: true,
        task: this.getTask(taskId, { includeEvents: false, includeMessages: false, includeSubtasks: false }),
      };
      const handovers = safeJsonParse(row.metadata, {}).handovers;
      if (handovers?.length > 0) response.handover = handovers;
      if (dependsOn.length > 0) {
        const marks = dependsOn.map(() => "?").join(",");
        response.finished_before = this.db
          .prepare(`SELECT id, title, result FROM tasks WHERE id IN (${marks}) ORDER BY id`)
          .all(...dependsOn)
          .map((d) => ({ id: d.id, title: d.title, result: clip(d.result, 600) }));
      }
      if (sess.policy && Object.keys(sess.policy).length > 0) {
        response.session_policy = sess.policy;
      }
      return response;
    });
  }

  /**
   * Passes open tasks on without losing what was done: frees the locks and the holder, keeps the
   * notes for whoever claims the task next, and tells the holder to stop. One task, or everything
   * that an agent has.
   */
  handoverTasks({ taskId = null, fromAgent = null, agentId, to = null, notes = "", files = [], channel = "default" }) {
    const normAgent = normalizeAgentId(agentId);
    const ts = nowMs();

    return this.withWriteTx(() => {
      let rows = [];
      if (taskId) {
        const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
        if (!row) return { ok: false, error: `Task #${taskId} not found.` };
        if (ENDED_STATES.includes(row.status)) {
          return { ok: false, error: `Task #${taskId} is already '${row.status}'.` };
        }
        rows = [row];
      } else if (fromAgent) {
        const holder = normalizeAgentId(fromAgent);
        rows = this.db
          .prepare(
            `SELECT * FROM tasks
             WHERE channel = ? AND status IN ('pending', 'in_progress', 'blocked')
               AND (claimed_by = ? OR (claimed_by IS NULL AND assigned_to = ?))
             ORDER BY id`
          )
          .all(normalizeChannel(channel), holder, holder);
      } else {
        return { ok: false, error: "Say which task (task_id) or whose tasks (from_agent)." };
      }

      const moved = [];
      const stopWorkers = this.db.prepare(
        "UPDATE workers SET status = 'stopping' WHERE task_id = ? AND status IN ('starting', 'running')"
      );
      for (const row of rows) {
        const holder = row.claimed_by || (row.assigned_to !== "any" ? row.assigned_to : null);
        const next = to ? normalizeAssignee(to) : row.created_by;
        // What the holder had locked for this task is what it was working on
        const locked = this.db.prepare("SELECT display_path FROM file_locks WHERE task_id = ?").all(row.id);
        const touched = [...new Set([...(files || []).map(String), ...locked.map((l) => l.display_path)])];
        const meta = safeJsonParse(row.metadata, {});
        const entry = {
          from: holder,
          by: normAgent,
          to: next,
          at: new Date(ts).toISOString(),
          was: row.status,
          notes: notes || "",
          files: touched,
        };
        meta.handovers = [...(Array.isArray(meta.handovers) ? meta.handovers : []), entry].slice(-10);

        const released = this.db.prepare("DELETE FROM file_locks WHERE task_id = ?").run(row.id).changes;
        const stopped = stopWorkers.run(row.id).changes;
        this.db
          .prepare(
            `UPDATE tasks SET status = 'pending', claimed_by = NULL, assigned_to = ?, metadata = ?, updated_at = ?, completed_at = NULL
             WHERE id = ?`
          )
          .run(next, JSON.stringify(meta), ts, row.id);
        this.db
          .prepare("INSERT INTO task_events (task_id, agent_id, event_type, note, created_at) VALUES (?, ?, 'handover', ?, ?)")
          .run(row.id, normAgent, `${holder || "nobody"} -> ${next}${notes ? ` | ${notes}` : ""}`, ts);
        this._freeHolders(row.id);

        const tell = (recipient, subject, body) =>
          this.db
            .prepare(
              `INSERT INTO messages (channel, thread_id, reply_to, task_id, sender, recipient, subject, body, priority, metadata, created_at)
               VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'high', ?, ?)`
            )
            .run(
              row.channel, `task-${row.id}`, row.id, normAgent, recipient, subject, body,
              JSON.stringify({ auto_notification: true, task_status: "handover" }), ts
            );
        if (next !== "any" && next !== normAgent) {
          tell(
            next,
            `[Task #${row.id} Handover] ${row.title}`,
            `${holder || "Nobody"} had this task before you. claim_task shows the notes and the files.${notes ? `\n\n${notes}` : ""}`
          );
        }
        if (holder && holder !== normAgent && holder !== next) {
          tell(
            holder,
            `[Task #${row.id} taken back] ${row.title}`,
            "Stop working on this task and leave its files alone from now on. If a file is half finished, say so in one short message."
          );
        }
        moved.push({ id: row.id, title: row.title, from: holder, to: next, released_locks: released, stopped_workers: stopped, files: touched });
      }

      this._bumpSessionTx({ autoActivate: false, triggerDashboard: false, ts });
      return { ok: true, moved };
    });
  }

  /** Files that turn out to be touched after a task was passed on belong into its notes. */
  addHandoverFiles(taskId, files = []) {
    if (files.length === 0) return;
    this.withWriteTx(() => {
      const row = this.db.prepare("SELECT metadata FROM tasks WHERE id = ?").get(taskId);
      const meta = safeJsonParse(row?.metadata, {});
      const last = Array.isArray(meta.handovers) ? meta.handovers.at(-1) : null;
      if (!last) return;
      last.files = [...new Set([...(last.files || []), ...files])];
      this.db.prepare("UPDATE tasks SET metadata = ? WHERE id = ?").run(JSON.stringify(meta), taskId);
    });
  }

  /** Nobody works on this task any more, so nobody may be shown as working on it. */
  _freeHolders(taskId, exceptSessionId = "") {
    this.db
      .prepare(
        `UPDATE agent_sessions
         SET current_task_id = NULL, status = CASE WHEN status = 'busy' THEN 'idle' ELSE status END
         WHERE current_task_id = ? AND session_id != ?`
      )
      .run(taskId, exceptSessionId || "");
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
    viaWorker = false,
  }) {
    const normAgent = normalizeAgentId(agentId);
    const ts = nowMs();

    return this.withWriteTx(() => {
      const row = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
      if (!row) {
        return { ok: false, error: `Task #${taskId} not found.` };
      }

      const mine = [row.claimed_by, row.assigned_to, row.created_by].includes(normAgent);
      const handovers = safeJsonParse(row.metadata, {}).handovers;
      if (!mine && Array.isArray(handovers) && handovers.some((h) => h.from === normAgent)) {
        return {
          ok: false,
          taken_over: true,
          error: `Task #${taskId} was taken over by '${row.claimed_by || row.assigned_to}'. Stop working on it and leave its files alone.`,
        };
      }

      const nextAssignee = reassignTo ? normalizeAssignee(reassignTo) : row.assigned_to;
      // Somebody else can only claim it when it is pending again
      const passedOn = nextAssignee !== row.assigned_to && ["in_progress", "blocked"].includes(row.status);
      const nextStatus = status || (passedOn ? "pending" : row.status);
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

      if ([...ENDED_STATES, "review", "pending"].includes(nextStatus)) {
        this._freeHolders(taskId, sessionId);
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
        if (result) {
          const cut = String(result).length > RESULT_IN_MESSAGE;
          summaryLines.push(`Result:\n${clip(result, RESULT_IN_MESSAGE)}${cut ? `\n(The whole result is in get_task ${taskId}.)` : ""}`);
        }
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
          (viaWorker || (row.created_by !== normAgent && row.created_by !== nextAssignee))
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
      const after = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId);
      return { ok: true, released_locks: releasedLocks, task: this.formatTaskSummary(after) };
    });
  }

  // -------------------- Background Workers --------------------

  createWorker({ agentId, taskId = null, createdBy, channel = "default", workspace = "", model = "", access = "read", minutes = 20, lead = false }) {
    return this.withWriteTx(() => {
      const info = this.db
        .prepare(
          `INSERT INTO workers (agent_id, task_id, channel, created_by, workspace, model, access, minutes, lead, status, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)`
        )
        .run(
          normalizeAgentId(agentId), taskId ?? null, normalizeChannel(channel), normalizeAgentId(createdBy),
          workspace, model || "", access, minutes, lead ? 1 : 0, nowMs()
        );
      return this.getWorker(Number(info.lastInsertRowid));
    });
  }

  updateWorker(id, fields) {
    const allowed = ["status", "pid", "child_pid", "exit_code", "note", "log_path", "ended_at", "activity"];
    const names = Object.keys(fields).filter((k) => allowed.includes(k));
    if (names.length === 0) return;
    this.withWriteTx(() => {
      this.db
        .prepare(`UPDATE workers SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?`)
        .run(...names.map((n) => fields[n] ?? null), id);
    });
  }

  getWorker(id) {
    return this.formatWorker(this.db.prepare("SELECT * FROM workers WHERE id = ?").get(id));
  }

  formatWorker(row) {
    if (!row) return null;
    const live = LIVE_WORKER_STATES.includes(row.status);
    return {
      id: row.id,
      agent_id: row.agent_id,
      task_id: row.task_id,
      status: row.status,
      channel: row.channel,
      created_by: row.created_by,
      workspace: row.workspace,
      model: row.model,
      access: row.access,
      minutes: row.minutes,
      lead: Boolean(row.lead),
      [live ? "running_for" : "took"]: spanText((row.ended_at || nowMs()) - row.started_at),
      exit_code: row.exit_code,
      note: row.note,
      log_path: row.log_path,
      started_at: new Date(row.started_at).toISOString(),
      ended_at: row.ended_at ? new Date(row.ended_at).toISOString() : null,
    };
  }

  listWorkers({ liveOnly = false, limit = 20 } = {}) {
    this.reapWorkers();
    const where = liveOnly ? "WHERE status IN ('starting', 'running', 'stopping')" : "";
    return this.db
      .prepare(`SELECT * FROM workers ${where} ORDER BY id DESC LIMIT ?`)
      .all(limit)
      .map((r) => this.formatWorker(r));
  }

  /** Whether somebody who may change files worked in the folder of a worker at the same time. */
  sharedFolder(id) {
    return Boolean(
      this.db
        .prepare(
          `SELECT 1 FROM workers me JOIN workers o ON o.id != me.id AND o.workspace = me.workspace AND o.access != 'read'
           WHERE me.id = ? AND o.started_at <= ? AND (o.ended_at IS NULL OR o.ended_at >= me.started_at)`
        )
        .get(id, nowMs())
    );
  }

  /** The last background run of a task. */
  lastRun(taskId) {
    return this.formatWorker(this.db.prepare("SELECT * FROM workers WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(taskId));
  }

  /** What a worker did last: { count, steps: [{ at, text }] }. */
  workerActivity(id) {
    const row = this.db.prepare("SELECT activity FROM workers WHERE id = ?").get(id);
    return { count: 0, steps: [], ...safeJsonParse(row?.activity, {}) };
  }

  /** A worker whose own process is gone (the PC was restarted, say) can't report any more. */
  reapWorkers() {
    const gone = this.db
      .prepare("SELECT * FROM workers WHERE status IN ('starting', 'running', 'stopping')")
      .all()
      .filter((w) => (w.pid ? !isPidAlive(w.pid) : nowMs() - w.started_at > 60_000));
    for (const w of gone) {
      this.updateWorker(w.id, { status: "lost", ended_at: nowMs(), note: "The process ended without a report." });
      const task = w.task_id && this.db.prepare("SELECT status, claimed_by FROM tasks WHERE id = ?").get(w.task_id);
      if (task?.status === "in_progress" && task.claimed_by === w.agent_id) {
        this.updateTask({
          taskId: w.task_id,
          agentId: w.agent_id,
          status: "blocked",
          note: `Background worker #${w.id} ended without a report. Check its files, then pass the task on with handover_task.`,
          viaWorker: true,
        });
      }
    }
  }

  /** Asks workers to stop; each one ends its program within about a second. */
  stopWorkers({ id = null } = {}) {
    return this.withWriteTx(() => {
      const base = "UPDATE workers SET status = 'stopping' WHERE status IN ('starting', 'running')";
      const info = id ? this.db.prepare(`${base} AND id = ?`).run(id) : this.db.prepare(base).run();
      return { ok: true, stopping: info.changes };
    });
  }

  // -------------------- Shared Memory (Blackboard) --------------------

  /**
   * `append` adds a line instead of replacing. `ifVersion` only writes when nobody else did since
   * that version was read; otherwise the answer is { conflict, version }.
   */
  setMemory({ channel = "default", namespace = "general", key, value, agentId, append = false, ifVersion = null }) {
    const ts = nowMs();
    const normChannel = normalizeChannel(channel);
    const normNs = String(namespace || "general").trim().toLowerCase() || "general";
    const normAgent = normalizeAgentId(agentId);
    const given = typeof value === "string" ? value : JSON.stringify(value);

    return this.withWriteTx(() => {
      const old = this.db
        .prepare("SELECT value, version, updated_by FROM shared_memory WHERE channel = ? AND namespace = ? AND key = ?")
        .get(normChannel, normNs, key);
      const oldVersion = Number(old?.version || 0);
      if (ifVersion !== null && ifVersion !== undefined && ifVersion !== oldVersion) {
        return { conflict: true, version: oldVersion, updated_by: old?.updated_by || "" };
      }
      const serialized = append && old?.value ? `${old.value}\n${given}` : given;
      this.db
        .prepare(
          `INSERT INTO shared_memory (channel, namespace, key, value, updated_by, updated_at, version)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(channel, namespace, key) DO UPDATE SET
             value = excluded.value,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at,
             version = excluded.version`
        )
        .run(normChannel, normNs, key, serialized, normAgent, ts, oldVersion + 1);

      const entry = {
        channel: normChannel,
        namespace: normNs,
        key,
        value: serialized,
        version: oldVersion + 1,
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
      version: Number(row.version),
      updated_by: row.updated_by,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  /** What a newcomer should know about the project, if somebody wrote it down. */
  projectBrief(channel) {
    return clip(this.getMemory({ channel, namespace: "project", key: "brief" })?.value, 1500);
  }

  /** Entries that contain a text, with the words around it. */
  searchMemory({ channel = "default", query, limit = 8 }) {
    const words = String(query || "").toLowerCase().trim();
    if (!words) return [];
    const found = [];
    for (const row of this.db.prepare("SELECT * FROM shared_memory WHERE channel = ? ORDER BY updated_at DESC").all(normalizeChannel(channel))) {
      const at = row.value.toLowerCase().indexOf(words);
      if (at < 0 && !`${row.namespace}/${row.key}`.toLowerCase().includes(words)) continue;
      const from = Math.max(0, at - 80);
      found.push({
        entry: `${row.namespace}/${row.key}`,
        characters: row.value.length,
        text: `${from > 0 ? "…" : ""}${row.value.slice(from, from + 240).replace(/\s+/g, " ")}`,
      });
      if (found.length === limit) break;
    }
    return found;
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
      preview: row.value.length > 90 ? `${row.value.slice(0, 90)}…` : row.value,
      length: row.value.length,
      version: Number(row.version),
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
        this.db.prepare("DELETE FROM workers WHERE channel = ? AND status NOT IN ('starting', 'running', 'stopping')").run(normChannel);
        this.db.prepare("DELETE FROM tool_stats WHERE channel = ?").run(normChannel);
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
    // A single task or message must not rename a session that is already running
    const opening = !wasActive && Boolean(nextActive);
    const nextWorkspace = opening ? workspace || cur.workspace : cur.workspace || workspace;
    const nextChannel = opening && channel ? normalizeChannel(channel) : cur.channel;
    const nextGoal = opening ? goal || "" : cur.goal || goal || "";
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

  /** The channel of a folder's project, which is noted so that it has a name. */
  useProject(workspace) {
    const project = projectOf(workspace);
    if (!project) return null;
    this.db
      .prepare(
        `INSERT INTO projects (channel, name, root, last_used_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(channel) DO UPDATE SET name = excluded.name, root = excluded.root, last_used_at = excluded.last_used_at`
      )
      .run(project.channel, project.name, project.root, nowMs());
    return project.channel;
  }

  setOvertime(overtime) {
    this.withWriteTx(() => {
      this.db.prepare("UPDATE bridge_session SET overtime = ?, seq = seq + 1, updated_at = ? WHERE id = 1").run(JSON.stringify(overtime || {}), nowMs());
    });
    return this.getBridgeSession().overtime;
  }

  /** Whether others still work in the session, so that another project must not end it. */
  isBusy(session, sessionId = "") {
    if (this.listWorkers({ liveOnly: true }).length > 0) return true;
    return this.listAgents().some((a) => a.session_id !== sessionId && Date.parse(a.last_call_at || "") > Math.max(Date.parse(session.started_at || "") || 0, nowMs() - STALLED_AFTER_MS));
  }

  /** Counts what each tool costs and how often it fails, for the report of a session. */
  countCall({ agentId, tool, characters, error = "" }) {
    this.db
      .prepare(
        `INSERT INTO tool_stats (channel, agent_id, tool, calls, errors, characters, last_error) VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(channel, agent_id, tool) DO UPDATE SET calls = calls + 1, errors = errors + excluded.errors,
           characters = characters + excluded.characters, last_error = CASE WHEN excluded.last_error = '' THEN last_error ELSE excluded.last_error END`
      )
      .run(this.getBridgeSession().channel, agentId, tool, error ? 1 : 0, characters, clip(error, 300));
  }

  /** What happened in the last session of a project, in few lines: the material for improvements. */
  sessionReport(channel = this.getBridgeSession().channel) {
    const session = this.getBridgeSession();
    const since = session.channel === channel ? Date.parse(session.started_at || "") || 0 : 0;
    const tasks = this.db.prepare("SELECT * FROM tasks WHERE channel = ? AND updated_at >= ? ORDER BY id").all(channel, since);
    const runs = this.db.prepare("SELECT * FROM workers WHERE channel = ? AND started_at >= ? ORDER BY id").all(channel, since);
    const stats = this.db.prepare("SELECT * FROM tool_stats WHERE channel = ? ORDER BY characters DESC").all(channel);
    const count = (list) => Object.entries(list.reduce((n, x) => ({ ...n, [x.status]: (n[x.status] || 0) + 1 }), {})).map(([k, n]) => `${n} ${k}`).join(", ") || "none";
    return [
      `Session: ${session.goal || "no goal"} (${channel}), started ${session.started_at || "never"}, ${session.active ? "still on" : "ended"}`,
      `Tasks: ${count(tasks)}`,
      ...tasks.flatMap((t) => {
        const passed = safeJsonParse(t.metadata, {}).handovers || [];
        const line = `  #${t.id} ${t.status}, ${t.claimed_by || t.assigned_to}, ${spanText((t.completed_at || t.updated_at) - t.created_at)}: ${clip(t.title, 90)}`;
        return ["failed", "blocked"].includes(t.status) || passed.length > 0 ? [line, ...passed.map((h) => `     handed over by ${h.from || "nobody"}: ${clip(h.notes, 200)}`)] : t.status === "completed" ? [] : [line];
      }),
      `Background runs: ${count(runs)}`,
      ...runs.filter((w) => w.status !== "finished").map((w) => `  run ${w.id} (${w.agent_id}, task #${w.task_id}) ${w.status} after ${spanText((w.ended_at || nowMs()) - w.started_at)}: ${clip(w.note, 300)}`),
      "Tools: agent, calls, failed, characters answered",
      ...stats.map((s) => `  ${s.tool}: ${s.agent_id}, ${s.calls}, ${s.errors}, ${s.characters}${s.last_error ? ` | last error: ${s.last_error}` : ""}`),
    ].join("\n");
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
      project: this.db.prepare("SELECT name, root FROM projects WHERE channel = ?").get(row.channel || "default") || null,
      policy: safeJsonParse(row.policy, {}),
      overtime: safeJsonParse(row.overtime, {}),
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
    channel = "",
    policy = null,
    clearPrevious = false,
    takeOver = false,
    sessionId = "",
  } = {}) {
    const ts = nowMs();
    const normAgent = normalizeAgentId(agentId, { fallback: "user" });
    const before = this.getBridgeSession();
    const normChannel = channel
      ? normalizeChannel(channel)
      : (workspace && this.useProject(workspace)) || before.channel;
    // Whoever only listens joins what is going on. Work on another project gets a session of its own.
    const elsewhere = before.active && before.channel !== normChannel;
    if (elsewhere && !takeOver && normAgent !== "user") {
      if (!String(goal || "").trim() || /\blistening\s*$/i.test(goal)) return { ...before, joined: true };
      if (this.isBusy(before, sessionId)) return { ...before, refused: true };
    }

    const session = this.withWriteTx(() => {
      const cur = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
      const nextSeq = Number(cur?.seq || 0) + 1;
      const nextTriggerSeq = Number(cur?.trigger_seq || 0) + 1;
      const running = Boolean(cur?.active) && !elsewhere;

      // Whoever comes later joins. Only the one who started it (or the user) may change it, unless it
      // was opened by somebody who only listens: then whoever brings a goal leads.
      const onlyListening = (text) => !String(text || "").trim() || /\blistening\s*$/i.test(text);
      const leads = onlyListening(cur?.goal) && !onlyListening(goal);
      if (running && cur.started_by && cur.started_by !== normAgent && normAgent !== "user" && !takeOver && !leads) {
        this.db
          .prepare("UPDATE bridge_session SET updated_at = ?, seq = ? WHERE id = 1")
          .run(ts, nextSeq);
        return { ...this.getBridgeSession(), joined: true };
      }

      if (clearPrevious) {
        this.db.prepare("DELETE FROM messages WHERE channel = ?").run(normChannel);
        this.db.prepare("DELETE FROM tasks WHERE channel = ?").run(normChannel);
        this.db.prepare("DELETE FROM shared_memory WHERE channel = ?").run(normChannel);
      }

      const extra = {};
      const oldPolicy = safeJsonParse(cur?.policy, {});
      let nextPolicy = policy && typeof policy === "object" ? policy : null;
      if (!nextPolicy) {
        nextPolicy = running ? oldPolicy : {};
        // Rules of an earlier piece of work must not steer a new one unseen
        if (!running && Object.keys(oldPolicy).length > 0) {
          this.db
            .prepare(
              `INSERT INTO shared_memory (channel, namespace, key, value, updated_by, updated_at) VALUES (?, 'session', 'previous_policy', ?, ?, ?)
               ON CONFLICT(channel, namespace, key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
            )
            .run(before.channel, JSON.stringify(oldPolicy, null, 2), normAgent, ts);
          // Those of another project stay there
          if (before.channel === normChannel) extra.previous_policy = "Not used any more. It is in shared_memory (namespace 'session', key 'previous_policy') if you want it back.";
        }
      }
      if (!running) {
        const open = this.db
          .prepare("SELECT COUNT(*) AS n FROM tasks WHERE channel = ? AND status IN ('pending', 'in_progress', 'blocked', 'review')")
          .get(normChannel).n;
        if (open > 0) extra.open_tasks_from_before = Number(open);
        const old = this.db.prepare("SELECT id FROM messages WHERE channel = ? AND created_at < ?").all(normChannel, ts - OLD_MESSAGE_MS);
        const read = this.db.prepare("INSERT OR IGNORE INTO message_reads (message_id, agent_id, read_at) VALUES (?, ?, ?)");
        for (const m of old) for (const id of TOOL_AGENTS) read.run(m.id, id, ts);
        this.db.prepare("DELETE FROM tool_stats WHERE channel = ?").run(normChannel);
        this.db.prepare("UPDATE bridge_session SET overtime = '{}' WHERE id = 1").run();
      }
      this.db
        .prepare(
          `UPDATE bridge_session
           SET active = 1, goal = ?, started_by = ?, workspace = ?, channel = ?, policy = ?,
               started_at = ?, updated_at = ?, seq = ?, trigger_seq = ?
           WHERE id = 1`
        )
        .run(
          goal || (running ? cur.goal : ""), normAgent, workspace || (running ? cur.workspace : ""), normChannel,
          JSON.stringify(nextPolicy), running ? cur.started_at : ts, ts, nextSeq, nextTriggerSeq
        );
      return { ...this.getBridgeSession(), ...extra };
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
      this.db.prepare("UPDATE workers SET status = 'stopping' WHERE status IN ('starting', 'running')").run();
      const cur = this.db.prepare("SELECT * FROM bridge_session WHERE id = 1").get();
      const nextSeq = Number(cur?.seq || 0) + 1;
      this.db
        .prepare(
          `UPDATE bridge_session
           SET active = 0, overtime = '{}', updated_at = ?, seq = ?
           WHERE id = 1`
        )
        .run(ts, nextSeq);
      return this.getBridgeSession();
    });

    this.writeLiveState();
    return session;
  }

  /** What is left of everybody's limits, as { claude, codex, gemini }. */
  allLimits() {
    return Object.fromEntries(TOOL_AGENTS.map((id) => [id, readLimits(id)]).filter(([, l]) => l));
  }

  computeAlerts(agents = [], tasks = [], { unclaimedAfterSec = 30, limits = {}, workers = [] } = {}) {
    const alerts = [];
    const now = nowMs();
    const guard = this.usageGuard();
    const workerTasks = new Set(workers.filter((w) => LIVE_WORKER_STATES.includes(w.status)).map((w) => w.task_id));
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
      } else if (t.status === "in_progress" && !workerTasks.has(t.id)) {
        const holder = t.claimed_by || t.assigned_to;
        const quiet = now - Date.parse(t.updated_at || t.created_at || 0);
        const calls = (agentsById.get(holder) || []).map((a) => Date.parse(a.last_call_at || "")).filter(Number.isFinite);
        const lastCall = calls.length > 0 ? now - Math.max(...calls) : Infinity;
        if (quiet > STALLED_AFTER_MS && lastCall > STALLED_AFTER_MS) {
          alerts.push({
            kind: "stalled_task",
            task_id: t.id,
            text: `No sign of life for ${spanText(Math.min(quiet, lastCall))}: #${t.id} (${t.title}) is with ${holder}. Ask, or take it back with handover_task.`,
          });
        }
      }
    }

    // Somebody whose limit runs out in the middle of a task leaves half finished files behind
    for (const [agentId, own] of Object.entries(limits)) {
      const problem = this.usageProblem(own, guard);
      if (!problem) continue;
      const busyWith = tasks.filter((t) => t.status === "in_progress" && (t.claimed_by || t.assigned_to) === agentId);
      if (busyWith.length === 0) continue;
      alerts.push({
        kind: "low_usage",
        agent_id: agentId,
        text: `${problem.text}, and it is working on ${busyWith.map((t) => `#${t.id}`).join(", ")}. ${problem.stop ? "Take it back now with handover_task." : "Let it finish, but give it nothing new."}`,
      });
    }

    const waiting = tasks.filter((t) => t.status === "pending" && t.ready && t.assigned_to !== "any");
    for (const [agentId, own] of Object.entries(limits)) {
      const list = agentsById.get(agentId) || [];
      const free = list.some((a) => a.presence === "listening") && !list.some((a) => a.presence === "working");
      if (!free || own.stale || own.lowest.left_percent < 30) continue;
      const others = waiting.filter((t) => t.assigned_to !== agentId);
      if (others.length === 0 || waiting.some((t) => t.assigned_to === agentId)) continue;
      alerts.push({
        kind: "idle_agent",
        agent_id: agentId,
        text: `${agentId} is listening with nothing to do and has ${own.lowest.left_percent} % of its ${own.lowest.label} left, while ${others.map((t) => `#${t.id}`).join(", ")} is waiting for ${[...new Set(others.map((t) => t.assigned_to))].join(" and ")}.`,
      });
    }

    return alerts;
  }

  writeLiveState({ allowSyncCli = false, forceRefresh = false } = {}) {
    if (!this.liveStatePath) return;
    try {
      const session = this.getBridgeSession();
      const agents = this.listAgents({ includeOffline: false });
      const since = Date.parse(session.started_at || "") || 0;
      // Only this session: what is open, and what was finished since it began
      const tasks = this.listTasks({ channel: session.channel, compact: false, limit: 80 })
        .filter((t) => OPEN_STATES.includes(t.status) || Date.parse(t.updated_at) >= since)
        .map((t) => ({ ...t, run: this.lastRun(t.id) }));
      const locks = this.listFileLocks();
      const workers = this.listWorkers({ liveOnly: true }).map((w) => ({
        ...w, title: tasks.find((t) => t.id === w.task_id)?.title || "", activity: this.workerActivity(w.id),
      }));
      const usage = collectAllUsage(agents, { allowSyncCli, forceRefresh });
      const alerts = this.computeAlerts(agents, tasks, { limits: this.allLimits(), workers });
      const recentMessages = this.db
        .prepare("SELECT * FROM messages WHERE channel = ? AND created_at >= ? ORDER BY id DESC LIMIT 40")
        .all(session.channel, since)
        .reverse()
        .map((r) => this.formatMessage(r, false));
      const memoryRows = this.db
        .prepare("SELECT * FROM shared_memory WHERE channel = ? ORDER BY updated_at DESC LIMIT 30")
        .all(session.channel);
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
        timezone_offset: timezoneOffset(),
        db_path: this.dbPath,
        session,
        connections: this.connections(agents),
        agents: this.sessionAgents(session),
        tasks,
        messages: recentMessages,
        locks,
        memory,
        workers,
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
    const workers = this.listWorkers({ liveOnly: true });
    const limits = this.allLimits();
    const alerts = this.computeAlerts(agents, activeTasks, { limits, workers });

    if (compact) {
      return this._shortSnapshot({
        agentId: normAgent, session, agents, unreadCount, activeTasks, locks, memoryKeys, workers, limits, alerts,
        channel: allChannels ? "*" : normalizeChannel(channel),
        usage: includeUsage ? collectAllUsage(agents, { allowSyncCli, forceRefresh }) : null,
      });
    }

    const snapshot = {
      you: normAgent,
      bridge_session: session,
      channel: allChannels ? "*" : normalizeChannel(channel),
      online_agents: agents,
      unread_messages_for_you: unreadCount,
      active_tasks: activeTasks,
      file_locks: locks,
      shared_memory_keys: memoryKeys,
      workers,
      limits,
      alerts,
    };
    if (includeUsage) {
      snapshot.usage = collectAllUsage(agents, { allowSyncCli, forceRefresh });
    }
    return snapshot;
  }

  /** The same picture in few words: this is asked for often, and every answer costs the reader. */
  _shortSnapshot({ agentId, session, agents, unreadCount, activeTasks, locks, memoryKeys, workers, limits, alerts, channel, usage }) {
    const { policy, updated_at, overtime, project, ...rest } = session;
    const rules = Object.keys(policy || {});
    return {
      you: agentId,
      bridge_session: { ...rest, project: project?.name, ...(rules.length > 0 ? { policy_keys: rules } : {}), ...(overtime?.active ? { overtime_until: overtime.until } : {}) },
      online_agents: agents.map((a) => ({
        agent_id: a.agent_id,
        session_id: a.session_id,
        role: a.role,
        presence: a.presence,
        last_call: agoText(Date.parse(a.last_call_at || "")),
        current_task_id: a.current_task_id,
        progress_note: clip(a.progress_note, 160),
        workspace: a.workspace !== session.workspace ? a.workspace : "",
      })),
      limits: Object.fromEntries(Object.entries(limits).map(([id, l]) => [id, l.text])),
      unread_messages_for_you: unreadCount,
      active_tasks: activeTasks.map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        created_by: t.created_by,
        assigned_to: t.assigned_to,
        claimed_by: t.claimed_by !== t.assigned_to ? t.claimed_by : null,
        priority: t.priority,
        ready: t.status === "pending" ? t.ready : null,
        waiting_for: t.pending_dependencies.map((d) => d.id),
        updated: agoText(Date.parse(t.updated_at)),
      })),
      workers: workers.map(({ id, agent_id, task_id, status, running_for, minutes }) => ({ id, agent_id, task_id, status, running_for, minutes })),
      file_locks: locks.map((l) => ({ path: l.path, agent_id: l.agent_id, task_id: l.task_id, until: l.expires_at })),
      shared_memory_keys: memoryKeys.map((m) => `${m.namespace}/${m.key} (${m.length} characters, v${m.version})`),
      alerts,
      ...(usage ? { usage } : {}),
    };
  }
}
