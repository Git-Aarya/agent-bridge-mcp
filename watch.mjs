import { clockTime } from "./clock.mjs";
import { BridgeStore } from "./store.mjs";

const store = new BridgeStore();
const once = process.argv.includes("--once");
const intervalMs = 1500;

function pad(str, len) {
  const s = String(str ?? "");
  return s.length >= len ? s.slice(0, len - 1) + "…" : s.padEnd(len);
}

function shortTime(iso) {
  if (!iso) return "";
  return clockTime(iso);
}

function render() {
  const agents = store.listAgents({ includeOffline: false });
  const tasks = store.listTasks({ allChannels: true, limit: 20 });
  const locks = store.listFileLocks();
  const recentMessages = store.db
    .prepare("SELECT * FROM messages ORDER BY id DESC LIMIT 12")
    .all()
    .reverse();
  const memory = store.db
    .prepare("SELECT channel, namespace, key, updated_by, updated_at FROM shared_memory ORDER BY updated_at DESC LIMIT 10")
    .all();

  if (!once) {
    process.stdout.write("\x1Bc");
  }

  console.log("=== AGENT BRIDGE LIVE MONITOR ===");
  console.log(`DB: ${store.dbPath}  |  Updated: ${clockTime(new Date().toISOString())}\n`);

  console.log("-- ONLINE AGENTS --");
  if (agents.length === 0) {
    console.log("  (none connected yet)");
  } else {
    for (const a of agents) {
      console.log(
        `  ${pad(a.agent_id, 10)} ${pad(a.presence, 11)} ${pad(a.role || "-", 16)} pid=${pad(a.pid, 7)} ws=${a.workspace || "-"}`
      );
    }
  }

  const workers = store.listWorkers({ limit: 5 });
  if (workers.length > 0) {
    console.log("\n-- BACKGROUND WORKERS --");
    for (const w of workers) {
      console.log(
        `  #${pad(w.id, 4)} ${pad(w.agent_id, 8)} ${pad(w.status, 10)} task #${pad(w.task_id, 4)} ${w.running_for ? `for ${w.running_for} of ${w.minutes} min` : `took ${w.took}`}`
      );
    }
  }

  const limits = Object.values(store.allLimits());
  if (limits.length > 0) {
    console.log("\n-- LIMITS --");
    for (const l of limits) console.log(`  ${pad(l.agent_id, 10)} ${l.text}`);
  }

  console.log("\n-- TASKS (LATEST 20) --");
  if (tasks.length === 0) {
    console.log("  (no tasks)");
  } else {
    for (const t of tasks) {
      const depFlag = t.status === "pending" && !t.ready ? " [WAITING_DEPS]" : "";
      console.log(
        `  #${pad(t.id, 4)} ${pad(t.status, 12)} ${pad(`${t.created_by}->${t.assigned_to}`, 17)} ${pad(t.priority, 7)} ${t.title}${depFlag}`
      );
    }
  }

  console.log("\n-- RECENT MESSAGES --");
  if (recentMessages.length === 0) {
    console.log("  (no messages)");
  } else {
    for (const m of recentMessages) {
      const preview = String(m.body).replace(/\s+/g, " ").slice(0, 90);
      const subj = m.subject ? `[${m.subject}] ` : "";
      console.log(
        `  #${pad(m.id, 4)} ${shortTime(new Date(m.created_at).toISOString())} ${m.sender} -> ${m.recipient}: ${subj}${preview}`
      );
    }
  }

  console.log("\n-- FILE LOCKS --");
  if (locks.length === 0) {
    console.log("  (none)");
  } else {
    for (const l of locks) {
      console.log(`  [${l.agent_id}] ${l.path} (${l.reason || "editing"})`);
    }
  }

  console.log("\n-- SHARED MEMORY --");
  if (memory.length === 0) {
    console.log("  (empty)");
  } else {
    for (const m of memory) {
      console.log(`  ${m.channel}/${m.namespace}/${m.key} (by ${m.updated_by})`);
    }
  }

  if (!once) {
    console.log("\nPress Ctrl+C to exit.");
  }
}

render();
if (once) {
  store.close();
} else {
  const timer = setInterval(render, intervalMs);
  process.on("SIGINT", () => {
    clearInterval(timer);
    store.close();
    process.exit(0);
  });
}
