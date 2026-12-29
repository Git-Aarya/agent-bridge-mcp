// node worker.mjs <worker id>
// Runs one task with an agent's command line program: with a time limit, a log, and a report in
// the task at the end. The bridge starts it as a process of its own, so it goes on when the
// program that asked for it is closed, and it stops when the session is stopped.
import fs from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { BridgeStore } from "./store.mjs";
import { buildCommand, buildPrompt, changedFiles, fileState, findAgentProgram, looksOutOfUsage } from "./agent-cli.mjs";

const id = Number(process.argv[2]);
const store = new BridgeStore();
const job = store.getWorker(id);
if (!job) process.exit(2);

const outFile = job.log_path.replace(/\.log$/, ".out");
const lastFile = job.log_path.replace(/\.log$/, ".last.txt");
const startedAt = Date.now();
const task = store.getTask(job.task_id, { includeEvents: false, includeMessages: false, includeSubtasks: false });

function tail(file, max) {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return text.length > max ? `…${text.slice(-max)}` : text;
  } catch {
    return "";
  }
}

/** Ends the program and everything it started. */
function stopTree(child, hard = false) {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-child.pid, hard ? "SIGKILL" : "SIGTERM");
    }
  } catch {
    // already gone
  }
}

function report(status, code, { taskStatus, note, result = null, files = null }) {
  store.updateWorker(id, { status, exit_code: code, note, ended_at: Date.now() });
  const now = store.getTask(job.task_id, { includeEvents: false, includeMessages: false, includeSubtasks: false });
  // If the task was taken back meanwhile, the report must not change it any more
  if (now?.claimed_by === job.agent_id && now.status === "in_progress") {
    store.updateTask({ taskId: job.task_id, agentId: job.agent_id, status: taskStatus, note, result, artifacts: files, viaWorker: true });
  } else if (now) {
    store.addHandoverFiles(job.task_id, files || []);
  }
  store.writeLiveState();
  store.close();
  process.exit(0);
}

const program = findAgentProgram(job.agent_id);
const command = program && task
  ? buildCommand({
      agentId: job.agent_id,
      prompt: buildPrompt({
        agentId: job.agent_id, task, workspace: job.workspace, access: job.access,
        minutes: job.minutes, policy: store.getBridgeSession().policy,
      }),
      workspace: job.workspace, access: job.access, minutes: job.minutes, model: job.model, outFile, lastFile,
    })
  : { error: program ? `Task #${job.task_id} is gone.` : `The command line program of '${job.agent_id}' wasn't found.` };
if (command.error) {
  report("failed", null, { taskStatus: "blocked", note: command.error });
}

const before = fileState(job.workspace);
const out = fs.openSync(outFile, "w");
const log = fs.openSync(job.log_path, "a");
const child = spawn(program[0], [...program.slice(1), ...command.args], {
  cwd: job.workspace,
  stdio: [command.input === null ? "ignore" : "pipe", out, log],
  windowsHide: true,
  // Its own group, so that everything it starts can be ended with it
  detached: process.platform !== "win32",
  env: { ...process.env, BRIDGE_WORKER: String(id) },
});
if (command.input !== null) {
  child.stdin.on("error", () => {});
  child.stdin.end(command.input);
}
store.updateWorker(id, { status: "running", pid: process.pid, child_pid: child.pid ?? null });
store.writeLiveState();

let ending = "";
const watch = setInterval(() => {
  let wanted = "";
  try {
    if (store.getWorker(id)?.status === "stopping" || !store.getBridgeSession().active) wanted = "stopped";
  } catch {
    return; // the database is busy: look again in a second
  }
  if (!wanted && Date.now() - startedAt > job.minutes * 60_000) wanted = "timed_out";
  if (!wanted) return;
  if (ending) return stopTree(child, true);
  ending = wanted;
  stopTree(child);
}, 1000);

child.on("error", (err) => {
  clearInterval(watch);
  report("failed", null, { taskStatus: "blocked", note: `Couldn't start '${job.agent_id}': ${err.message}` });
});

child.on("exit", (code) => {
  clearInterval(watch);
  let answer = { text: "", failed: true };
  try {
    answer = command.readAnswer();
  } catch {
    // no answer was written
  }
  const files = changedFiles(job.workspace, before, fileState(job.workspace));
  const touched = files.length > 0 ? ` It changed ${files.length} file${files.length === 1 ? "" : "s"}: see the artifacts of the task.` : " It changed no files that Git knows of.";
  const took = store.getWorker(id)?.running_for || "";
  const who = `Background worker #${id} (${job.agent_id})`;

  if (ending) {
    const why = ending === "timed_out" ? `ran out of time after ${job.minutes} minutes` : `was stopped after ${took}`;
    return report(ending, code, { taskStatus: "blocked", note: `${who} ${why}.${touched} Check them, then pass the task on with handover_task.`, result: answer.text || null, files });
  }
  if (code === 0 && answer.text && !answer.failed) {
    return report("finished", code, { taskStatus: "review", note: `${who} finished after ${took}.${touched}`, result: answer.text, files });
  }
  const last = tail(job.log_path, 700) || tail(outFile, 700);
  const why = looksOutOfUsage(`${last} ${answer.text}`)
    ? `broke off: the limit of ${job.agent_id} is used up`
    : `ended without a report (exit code ${code})`;
  report("failed", code, { taskStatus: "blocked", note: `${who} ${why}.${touched} Log: ${job.log_path}${last ? `\n\nLast lines:\n${last}` : ""}`, result: answer.text || null, files });
});
