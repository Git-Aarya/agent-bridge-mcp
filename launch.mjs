// Starts a background agent for a task. The server does this when an agent asks for it, and
// overtime does it by itself.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeAgentId } from "./store.mjs";
import { readLimits } from "./usage.mjs";
import { findAgentProgram } from "./agent-cli.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// More than this at once slows the computer down more than it helps
const MOST_WORKERS = 4;

/** A bridge process of its own, which goes on when the program that asked for it is closed. */
export function runApart(script, args, env = {}) {
  const child = spawn(process.execPath, ["--no-warnings", path.join(HERE, script), ...args.map(String)], {
    cwd: HERE, detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, ...env },
  });
  child.on("error", () => {});
  child.unref();
  return child.pid ?? null;
}

/** `lead` lets the agent use the bridge itself, to go on leading while its own window sleeps. */
export function startWorker(store, { taskId, createdBy, agent, access = "read", minutes = 20, model = "", force = false, lead = false }) {
  const session = store.getBridgeSession();
  if (!session.active) return { ok: false, error: "Start a session first: bridge_session(action='start')." };
  const task = store.getTask(taskId, { includeEvents: false, includeMessages: false, includeSubtasks: false });
  if (!task) return { ok: false, error: `Task #${taskId} not found.` };
  const who = normalizeAgentId(agent || (task.assigned_to === "any" ? "" : task.assigned_to), { fallback: "" });
  if (!who) return { ok: false, error: `Task #${taskId} is for 'any', so say who should do it (agent).` };
  if (!findAgentProgram(who)) return { ok: false, error: `The command line program of '${who}' wasn't found on this computer.` };
  if (model && !/^[\w][\w .:/()[\]-]{0,80}$/.test(model)) return { ok: false, error: `'${model}' isn't a model name.` };

  const workspace = path.resolve(task.workspace || session.workspace || "");
  if (!(task.workspace || session.workspace) || !fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) {
    return { ok: false, error: "The task needs a workspace: the full path of an existing folder." };
  }
  const broad = [path.parse(workspace).root, os.homedir()].some((p) => path.relative(p, workspace) === "");
  if (access !== "read" && broad) return { ok: false, error: `${workspace} is too much to hand over. Name the folder of the project.` };

  const live = store.listWorkers({ liveOnly: true });
  if (live.length >= MOST_WORKERS) return { ok: false, error: `${live.length} workers are running already. Wait for one, or stop one.` };
  const same = live.find((w) => w.access !== "read" && access !== "read" && path.relative(w.workspace, workspace) === "");
  // Whoever leads starts the others from the same folder
  if (same && !force && !lead && !same.lead) {
    return { ok: false, error: `Worker #${same.id} is changing files in the same folder. Give each worker a copy of its own ('git worktree add <folder>'), wait, or pass force=true.` };
  }

  const claim = store.claimTask({ taskId, agentId: who, force: false, limits: force ? null : readLimits(who) });
  if (!claim.ok) return claim;
  const folder = path.join(path.dirname(store.dbPath), "workers");
  fs.mkdirSync(folder, { recursive: true });
  const worker = store.createWorker({ agentId: who, taskId, createdBy, channel: task.channel, workspace, model, access, minutes, lead });
  const logPath = path.join(folder, `${worker.id}.log`);
  fs.writeFileSync(logPath, "");
  const pid = runApart("worker.mjs", [worker.id], { BRIDGE_DB_PATH: store.dbPath });
  store.updateWorker(worker.id, { log_path: logPath, pid });
  const problem = store.usageProblem(readLimits(who));
  return {
    ok: true,
    worker: { id: worker.id, agent_id: who, task_id: taskId, access, minutes, model, log_path: logPath },
    warnings: problem ? [`${problem.text}. It may break off before it is done.`] : [],
    hint: `The report comes into task #${taskId} (status 'review') and as a message: wait_for_work(watch_task_ids=[${taskId}]) wakes you.`,
  };
}
