// node worker.mjs <worker id>
// Runs one task with an agent's command line program: with a time limit, a log, and a report in
// the task at the end. The bridge starts it as a process of its own, so it goes on when the
// program that asked for it is closed, and it stops when the session is stopped.
import fs from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { Activity } from "./activity.mjs";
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

const activity = new Activity(job.agent_id, job.workspace);
let readTo = 0;
let rest = "";
const letters = new StringDecoder("utf8");

/** Reads what the program printed since the last look. True when there is a new step. */
function follow(last = false) {
  let news = false;
  try {
    const fd = fs.openSync(outFile, "r");
    try {
      const part = Buffer.alloc(256 * 1024);
      for (let n; (n = fs.readSync(fd, part, 0, part.length, readTo)) > 0; readTo += n) rest += letters.write(part.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
  const lines = rest.split("\n");
  rest = last ? "" : lines.pop();
  for (const line of lines) if (line.trim()) news = activity.line(line) || news;
  return news;
}

function show() {
  store.updateWorker(id, { activity: JSON.stringify(activity) });
  store.writeLiveState();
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
        minutes: job.minutes, policy: store.getBridgeSession().policy, lead: job.lead,
      }),
      workspace: job.workspace, access: job.access, minutes: job.minutes, model: job.model, lastFile, lead: job.lead,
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
  env: { ...process.env, BRIDGE_WORKER: String(id), BRIDGE_LEAD: job.lead ? "1" : "" },
});
if (command.input !== null) {
  child.stdin.on("error", () => {});
  child.stdin.end(command.input);
}
store.updateWorker(id, { status: "running", pid: process.pid, child_pid: child.pid ?? null });
store.writeLiveState();

let ending = "";
let news = false;
let shownAt = 0;
const watch = setInterval(() => {
  news = follow() || news;
  if (news && Date.now() - shownAt > 1900) {
    try {
      show();
      news = false;
      shownAt = Date.now();
    } catch {
      // the database is busy: show it next time
    }
  }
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
  follow(true);
  const answer = { text: tail(lastFile, 200_000) || activity.answer, failed: activity.failed };
  store.updateWorker(id, { activity: JSON.stringify(activity) });
  // Whoever may only read didn't change what somebody else changed in the same folder meanwhile
  const others = job.access === "read" && store.sharedFolder(id);
  const files = others ? [] : changedFiles(job.workspace, before, fileState(job.workspace));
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
  const last = [activity.problem, tail(job.log_path, 700)].filter(Boolean).join("\n") || activity.steps.map((s) => s.text).join("\n");
  const why = looksOutOfUsage(last)
    ? `broke off: the limit of ${job.agent_id} is used up`
    : `ended without a report (exit code ${code})`;
  report("failed", code, { taskStatus: "blocked", note: `${who} ${why}.${touched} Log: ${job.log_path}${last ? `\n\nLast lines:\n${last}` : ""}`, result: answer.text || null, files });
});
