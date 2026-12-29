// Joining, usage limits, handing over, presence, short answers and background workers.
// Every part has a database of its own, so they run at the same time. No real agent is started.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

process.env.BRIDGE_SKIP_LIVE_CLI = "1";
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bridge-team-"));
process.env.CODEX_HOME = path.join(tmp, "no-codex");
process.env.BRIDGE_USAGE_DIR = path.join(tmp, "no-usage");
const { BridgeStore } = await import("../store.mjs");
const { collectCodexUsage, findCodexBinary, parseCodexLimits, readLimits, spanText } = await import("../usage.mjs");
const { ACCESS, buildCommand, buildPrompt, looksOutOfUsage } = await import("../agent-cli.mjs");

const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms) => new Date(Date.now() + ms).toISOString();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const clients = [];

/** A folder with its own database and limits, and a way to connect agents to it. */
function bridge(name, env = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "bridge.db");
  return {
    dir,
    db,
    limit(agent, left, { age = 0, resets = HOUR, label = "5h limit" } = {}) {
      const at = iso(-age);
      fs.writeFileSync(
        path.join(dir, `${agent}-usage.json`),
        JSON.stringify({ updated_at: at, quotas_updated_at: at, source: "test", quotas: [{ label, used_percent: 100 - left, resets_at: iso(resets) }] })
      );
    },
    async join(agentId) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: ["--no-warnings", path.join(root, "server.mjs")],
        env: {
          ...process.env, BRIDGE_AGENT_ID: agentId, BRIDGE_DB_PATH: db, BRIDGE_USAGE_DIR: dir,
          BRIDGE_SKIP_LIVE_CLI: "1", CODEX_HOME: path.join(dir, "codex-home"), ...env,
        },
        stderr: "pipe",
      });
      const client = new Client({ name: `test-${agentId}`, version: "1.0.0" }, { capabilities: {} });
      await client.connect(transport);
      clients.push(client);
      const call = async (tool, args = {}) => {
        const res = await client.callTool({ name: tool, arguments: args });
        assert.ok(!res.isError, `${tool}: ${JSON.stringify(res)}`);
        call.size = res.content[0].text.length;
        return JSON.parse(res.content[0].text);
      };
      return call;
    },
  };
}

async function joining() {
  const b = bridge("joining");
  const [claude, codex] = await Promise.all([b.join("claude"), b.join("codex")]);
  await claude("bridge_session", { action: "start", goal: "Build it", workspace: "/work", policy: { commits: "claude only" } });

  const joined = (await codex("bridge_session", { action: "start", goal: "Codex listening", workspace: "/elsewhere", clear_previous: true })).session;
  assert.equal(joined.joined, true);
  assert.deepEqual([joined.goal, joined.started_by, joined.workspace], ["Build it", "claude", "/work"]);
  assert.equal(joined.policy.commits, "claude only", "Whoever joins sees the rules");

  // Somebody who only listens opened it: whoever comes with a goal leads
  const c = bridge("joining-listener");
  const [worker, leader] = await Promise.all([c.join("codex"), c.join("claude")]);
  await worker("bridge_session", { action: "start", goal: "Codex listening", workspace: "/work" });
  const led = (await leader("bridge_session", { action: "start", goal: "Build it", policy: { rule: "x" } })).session;
  assert.deepEqual([led.goal, led.started_by, led.workspace, led.policy.rule, led.joined], ["Build it", "claude", "/work", "x", undefined]);
  assert.equal((await worker("bridge_session", { action: "start", goal: "Codex listening" })).session.goal, "Build it");

  // A single task must not rename the session or move it to another folder
  await claude("delegate_task", { to: "codex", title: "Small thing", instructions: "x", workspace: "/copy-2" });
  const after = (await claude("bridge_session", { action: "status" })).session;
  assert.deepEqual([after.goal, after.workspace], ["Build it", "/work"]);

  const taken = (await codex("bridge_session", { action: "start", goal: "Mine now", take_over: true })).session;
  assert.deepEqual([taken.goal, taken.started_by, taken.workspace], ["Mine now", "codex", "/work"]);

  // The rules of earlier work don't steer new work, but they aren't lost
  await codex("bridge_session", { action: "stop" });
  const fresh = (await claude("bridge_session", { action: "start", goal: "Something else" })).session;
  assert.equal(fresh.policy, undefined);
  assert.match(fresh.previous_policy, /previous_policy/);
  assert.equal(fresh.open_tasks_from_before, 1);
  const kept = await claude("shared_memory", { action: "get", namespace: "session", key: "previous_policy" });
  assert.match(kept.entry.value, /claude only/);
}

async function limits() {
  const b = bridge("limits");
  b.limit("codex", 3);
  const [claude, codex] = await Promise.all([b.join("claude"), b.join("codex")]);
  await claude("bridge_session", { action: "start", goal: "Limits", workspace: b.dir });

  const given = await claude("delegate_task", { to: "codex", title: "Large thing", instructions: "x" });
  assert.match(given.warnings.join(" "), /codex has 3 % of its 5h limit left/);
  const refused = await codex("claim_task", { task_id: given.task.id });
  assert.deepEqual([refused.ok, refused.low_usage], [false, true]);
  assert.match(refused.error, /force=true/);

  // Nobody gets woken up for work it can't take
  const waited = await codex("wait_for_work", { timeout_seconds: 1 });
  assert.equal(waited.woke_up, false);
  assert.match(waited.hint, /3 %/);

  const forced = await codex("claim_task", { task_id: given.task.id, force: true });
  assert.equal(forced.ok, true);
  assert.match(forced.your_limits, /5h limit 3 % left \(resets in 1 h\)/);
  assert.match(forced.warnings[0], /handover_task/);
  const status = await claude("bridge_status");
  assert.ok(status.alerts.some((a) => a.kind === "low_usage" && a.agent_id === "codex" && /Take it back/.test(a.text)));
  assert.match(status.limits.codex, /3 % left/);

  // What decides: fresh and low. Old readings and passed resets stop nobody.
  const store = new BridgeStore(b.db);
  const problem = () => store.usageProblem(readLimits("codex", { dataDir: b.dir }));
  b.limit("codex", 10);
  assert.deepEqual([problem().stop, /10 %/.test(problem().text)], [false, true]);
  b.limit("codex", 40);
  assert.equal(problem(), null);
  b.limit("codex", 3, { age: 3 * HOUR });
  assert.equal(problem(), null);
  assert.match(readLimits("codex", { dataDir: b.dir }).text, /read 3 h ago, so it may be out of date/);
  b.limit("codex", 3, { resets: -MIN });
  assert.deepEqual([problem(), readLimits("codex", { dataDir: b.dir }).limits[0].left_percent], [null, 100]);

  // The session can set its own thresholds
  await claude("bridge_session", { action: "start", policy: { usage_guard: { warn_below: 60, stop_below: 50 } } });
  b.limit("codex", 40);
  assert.equal(problem().stop, true);
  store.close();
}

async function handingOver() {
  const b = bridge("handover");
  const [claude, codex, gemini] = await Promise.all([b.join("claude"), b.join("codex"), b.join("gemini")]);
  await claude("bridge_session", { action: "start", goal: "Handover", workspace: b.dir });
  const make = async (to, title) => (await claude("delegate_task", { to, title, instructions: `Do ${title}` })).task.id;
  const [one, two, three] = [await make("gemini", "One"), await make("gemini", "Two"), await make("gemini", "Three")];
  await gemini("claim_task", { task_id: one });
  await gemini("file_lock", { action: "acquire", file_path: "src/one.rs", task_id: one });
  await gemini("read_messages");

  // The orchestrator takes one back and gives it to somebody else
  const moved = await claude("handover_task", { task_id: one, to: "codex", notes: "The parser is done, the tests are missing.", files: ["src/two.rs"] });
  assert.equal(moved.ok, true);
  assert.deepEqual([moved.moved[0].from, moved.moved[0].to, moved.moved[0].released_locks], ["gemini", "codex", 1]);
  assert.equal((await claude("file_lock", { action: "list" })).count, 0);
  const told = await gemini("read_messages");
  assert.match(told.messages[0].subject, /taken back/);
  const late = await gemini("update_task", { task_id: one, status: "completed", result: "Too late" });
  assert.deepEqual([late.ok, late.taken_over], [false, true]);
  const claimed = await codex("claim_task", { task_id: one });
  assert.equal(claimed.task.instructions, "Do One");
  assert.match(claimed.handover[0].notes, /tests are missing/);
  assert.deepEqual(claimed.handover[0].files, ["src/two.rs", "src/one.rs"]);

  // Everything an agent has, with one call; it goes back to whoever created it
  await gemini("claim_task", { task_id: two });
  const all = await claude("handover_task", { from_agent: "gemini" });
  assert.deepEqual(all.moved.map((m) => [m.id, m.to]), [[two, "claude"], [three, "claude"]]);
  const agents = (await claude("bridge_status")).online_agents;
  assert.equal(agents.find((a) => a.agent_id === "gemini").current_task_id, undefined, "Nobody is shown with a task that was taken away");

  // Passing a claimed task to somebody else makes it claimable again
  await codex("update_task", { task_id: one, reassign_to: "gemini", note: "Your turn" });
  assert.equal((await gemini("claim_task", { task_id: one })).ok, true);
  assert.equal((await claude("handover_task", { task_id: 999 })).ok, false);
  assert.equal((await claude("handover_task", {})).ok, false);
}

async function shortAnswers() {
  const b = bridge("short");
  const [claude, codex] = await Promise.all([b.join("claude"), b.join("codex")]);
  await claude("bridge_session", { action: "start", goal: "Short", workspace: b.dir, policy: { rule: "x".repeat(1500) } });
  const long = "Read this carefully. ".repeat(250);
  let id = 0;
  for (let i = 0; i < 12; i++) id = (await claude("delegate_task", { to: "codex", title: `Task ${i}`, instructions: long })).task.id;
  assert.ok(claude.size < 800, `delegate_task must not repeat the instructions (${claude.size})`);
  await claude("shared_memory", { action: "set", key: "plan", value: long });
  assert.ok(claude.size < 200, `shared_memory must not repeat the value (${claude.size})`);
  await claude("bridge_status");
  assert.ok(claude.size < 5500, `bridge_status is too long (${claude.size})`);
  await claude("wait_for_work", { watch_task_ids: [id], timeout_seconds: 1 });
  assert.ok(claude.size < 1000, `waiting must not repeat the task (${claude.size})`);

  const whole = await codex("claim_task", { task_id: id });
  assert.equal(whole.task.instructions, long, "Whoever does the task gets all of it");
  const done = await codex("update_task", { task_id: id, status: "completed", result: "R".repeat(6000) });
  assert.ok(codex.size < 300, `update_task must not repeat the result (${codex.size})`);
  assert.equal(done.task.status, "completed");
  const woke = await claude("wait_for_work", { watch_task_ids: [id], timeout_seconds: 5 });
  assert.equal(woke.watched_tasks[0].result.length, 6000, "The one who waits gets the whole result, once");
  assert.ok(claude.size < 7500, `the result must not come twice (${claude.size})`);

  const back = await claude("read_messages", { unread_only: false });
  assert.ok(back.messages.every((m) => m.body.length <= 401));
  assert.ok((await claude("get_task", { task_id: id, full: true })).task.messages.length > 0);
  assert.equal((await claude("get_task", { task_id: id })).task.messages, undefined);
}

async function presence() {
  const b = bridge("presence");
  const [claude, codex] = await Promise.all([b.join("claude"), b.join("codex")]);
  await claude("bridge_session", { action: "start", goal: "Presence", workspace: b.dir });
  const seen = async (id) => (await claude("bridge_status")).online_agents.find((a) => a.agent_id === id)?.presence;

  // Its program is open, but it has never used the bridge
  assert.equal(await seen("codex"), "open");
  const lonely = await claude("delegate_task", { to: "codex", title: "Hello?", instructions: "x" });
  assert.match(lonely.warnings[0], /isn't listening \(open\).*\$bridge listen.*worker\(action='start'/);
  assert.match((await claude("send_message", { to: "codex", body: "Hi" })).warnings[0], /isn't listening/);

  await codex("read_messages");
  assert.equal(await seen("codex"), "active");
  await codex("claim_task", { task_id: lonely.task.id });
  assert.equal(await seen("codex"), "working");
  await codex("update_task", { task_id: lonely.task.id, status: "in_progress" });
  const waiting = codex("wait_for_work", { timeout_seconds: 3 });
  await pause(700);
  assert.equal(await seen("codex"), "listening");
  assert.equal((await waiting).timed_out, true);

  // Half an hour of silence: the heartbeat goes on, but nobody is at work
  const store = new BridgeStore(b.db);
  store.db.prepare("UPDATE agent_sessions SET last_call_at = ? WHERE agent_id = 'codex'").run(Date.now() - 30 * MIN);
  store.db.prepare("UPDATE tasks SET updated_at = ?").run(Date.now() - 30 * MIN);
  store.close();
  const status = await claude("bridge_status");
  assert.equal(status.online_agents.find((a) => a.agent_id === "codex").presence, "open");
  assert.ok(status.alerts.some((a) => a.kind === "stalled_task" && /30 min/.test(a.text)));

  // An older bridge process closes the task and doesn't clear who had it
  const direct = new BridgeStore(b.db);
  direct.db.prepare("UPDATE tasks SET status = 'completed'").run();
  direct.close();
  assert.equal((await claude("bridge_status")).online_agents.find((a) => a.agent_id === "codex").current_task_id, undefined);
}

/** A stand-in for Codex: does what the task says and answers the way Codex does. */
function fakeCodex(dir) {
  const file = path.join(dir, "fake-codex.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
const args = process.argv.slice(2);
let prompt = ""; for await (const c of process.stdin) prompt += c;
fs.writeFileSync(${JSON.stringify(path.join(dir, "seen.json"))}, JSON.stringify({ args, prompt }));
if (prompt.includes("SLEEP")) await new Promise((r) => setTimeout(r, 60000));
if (prompt.includes("LIMIT")) { console.error("You've hit your usage limit. Try again later."); process.exit(1); }
if (prompt.includes("BREAK")) process.exit(3);
fs.appendFileSync("changed.txt", "more\\n"); fs.writeFileSync("new file.txt", "new");
fs.writeFileSync(args[args.indexOf("-o") + 1], "All done.");`
  );
  return JSON.stringify([process.execPath, file]);
}

function gitFolder(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a], { stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "changed.txt"), "one\n");
  fs.writeFileSync(path.join(dir, "dirty.txt"), "one\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  fs.writeFileSync(path.join(dir, "dirty.txt"), "changed before the worker came\n");
  return dir;
}

async function workers() {
  const dir = path.join(tmp, "workers");
  fs.mkdirSync(dir, { recursive: true });
  const b = bridge("workers", { BRIDGE_CODEX_CLI: fakeCodex(dir) });
  const [claude, folder] = [await b.join("claude"), gitFolder(path.join(dir, "project"))];
  const make = async (instructions, more = {}) =>
    (await claude("delegate_task", { to: "codex", title: "Background", instructions, workspace: folder, ...more })).task.id;
  await claude("bridge_session", { action: "start", goal: "Workers", workspace: folder, policy: { language: "plain" } });

  // It does the task, says which files it changed, and wakes whoever waits
  const good = await make("Change something", { files: ["changed.txt"] });
  const started = await claude("worker", { action: "start", task_id: good, access: "edit", minutes: 5 });
  assert.equal(started.ok, true, JSON.stringify(started));
  const woke = await claude("wait_for_work", { watch_task_ids: [good], timeout_seconds: 20 });
  assert.deepEqual([woke.watched_tasks[0].status, woke.watched_tasks[0].result], ["review", "All done."]);
  assert.deepEqual(woke.watched_tasks[0].artifacts, ["changed.txt", "new file.txt"], "Only what the worker itself changed");
  const seen = JSON.parse(fs.readFileSync(path.join(dir, "seen.json"), "utf8"));
  assert.ok(seen.args.includes("workspace-write"));
  assert.match(seen.prompt, /Change something/);
  assert.match(seen.prompt, /language: plain/);
  const list = (await claude("worker", { action: "list" })).workers;
  assert.deepEqual([list[0].status, list[0].exit_code], ["finished", 0]);

  // What must not start
  const no = async (args, why) => {
    const res = await claude("worker", { action: "start", ...args });
    assert.equal(res.ok, false);
    assert.match(res.error, why);
  };
  await no({ task_id: good }, /'review'/);
  await no({ task_id: await make("x", { to: "any" }) }, /who should do it/);
  await no({ task_id: await make("x", { workspace: os.homedir() }), access: "edit" }, /too much/);
  await no({ task_id: await make("x", { workspace: path.join(dir, "missing") }) }, /existing folder/);
  await no({ task_id: await make("x"), model: "--dangerous" }, /model name/);

  // Breaking off is said clearly, and the task waits for a decision
  const broke = async (instructions) => {
    const task = await make(instructions);
    await claude("worker", { action: "start", task_id: task, force: true });
    return (await claude("wait_for_work", { watch_task_ids: [task], timeout_seconds: 20 })).unread_messages.at(-1);
  };
  const [limit] = [await broke("LIMIT")];
  assert.match(limit.subject, /BLOCKED/);
  assert.match(limit.body, /the limit of codex is used up/);
  assert.match((await broke("BREAK")).body, /exit code 3/);

  // Two at once must not change the same folder; stopping and taking back end the program
  const slow = await make("SLEEP");
  const running = (await claude("worker", { action: "start", task_id: slow, access: "edit" })).worker.id;
  await no({ task_id: await make("x"), access: "edit" }, /same folder/);
  const until = async (id, state) => {
    for (let i = 0; i < 60; i++) {
      const w = (await claude("worker", { action: "list" })).workers.find((x) => x.id === id);
      if (w.status === state) return w;
      await pause(200);
    }
    assert.fail(`worker ${id} never got to '${state}'`);
  };
  await until(running, "running");
  await claude("handover_task", { task_id: slow, to: "claude", notes: "I'll do it" });
  await until(running, "stopped");
  assert.equal((await claude("get_task", { task_id: slow })).task.status, "pending", "A stopped worker leaves a task alone that was taken back");

  const last = await make("SLEEP again");
  const other = (await claude("worker", { action: "start", task_id: last })).worker.id;
  await until(other, "running");
  await claude("bridge_session", { action: "stop" });
  await until(other, "stopped");
  assert.equal((await claude("get_task", { task_id: last })).task.status, "blocked");
}

async function timeLimit() {
  const dir = path.join(tmp, "time");
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, "bridge.db");
  const store = new BridgeStore(db);
  store.startBridgeSession({ agentId: "claude", goal: "Time" });
  const task = store.delegateTask({ createdBy: "claude", to: "codex", title: "Slow", instructions: "SLEEP" });
  store.claimTask({ taskId: task.id, agentId: "codex" });
  const worker = store.createWorker({ agentId: "codex", taskId: task.id, createdBy: "claude", workspace: dir, minutes: 0.02 });
  store.updateWorker(worker.id, { log_path: path.join(dir, "1.log") });
  await new Promise((resolve) =>
    spawn(process.execPath, ["--no-warnings", path.join(root, "worker.mjs"), String(worker.id)], {
      env: { ...process.env, BRIDGE_DB_PATH: db, BRIDGE_CODEX_CLI: fakeCodex(dir) }, stdio: "ignore",
    }).on("exit", resolve)
  );
  assert.equal(store.getWorker(worker.id).status, "timed_out");
  assert.equal(store.getTask(task.id).status, "blocked");

  // A worker whose process is gone is noticed, and so is its task
  const next = store.delegateTask({ createdBy: "claude", to: "codex", title: "Lost", instructions: "x" });
  store.claimTask({ taskId: next.id, agentId: "codex" });
  const lost = store.createWorker({ agentId: "codex", taskId: next.id, createdBy: "claude", workspace: dir });
  store.updateWorker(lost.id, { status: "running", pid: 2 ** 22 + 1 });
  assert.equal(store.listWorkers().find((w) => w.id === lost.id).status, "lost");
  assert.equal(store.getTask(next.id).status, "blocked");
  store.close();
}

function commands() {
  const task = { id: 7, title: "T", instructions: "I", created_by: "claude", files: [], metadata: {} };
  const outFile = path.join(tmp, "answer.json");
  for (const agentId of ["claude", "codex", "gemini"]) {
    for (const access of ACCESS) {
      const prompt = buildPrompt({ agentId, task, workspace: "/w", access, minutes: 9 });
      const c = buildCommand({ agentId, prompt, workspace: "/w", access, minutes: 9, model: "small", outFile, lastFile: outFile });
      const line = c.args.filter((a) => a !== prompt).join(" ");
      assert.doesNotMatch(line, /dangerous|bypass|skip-perm|yolo|danger-full/i, "No mode that skips permission questions");
      assert.match(line, /small/);
      if (access === "read") assert.match(line, /read-only|plan/);
    }
  }
  fs.writeFileSync(outFile, 'a note first\n{"response":"Fine","status":"SUCCESS"}');
  const gemini = buildCommand({ agentId: "gemini", prompt: "p", workspace: "/w", access: "read", minutes: 1, outFile, lastFile: "" });
  assert.deepEqual(gemini.readAnswer(), { text: "Fine", failed: false });
  assert.match(buildCommand({ agentId: "gemini", prompt: "p".repeat(40_000), access: "read" }).error, /too long/);
  assert.ok(looksOutOfUsage("You've hit your usage limit") && looksOutOfUsage("Error 429: RESOURCE_EXHAUSTED") && !looksOutOfUsage("3 tests failed"));
}

function codexLimits() {
  const inSec = (ms) => Math.round((Date.now() + ms) / 1000);
  const answer = {
    rateLimits: {
      limitId: "codex", planType: "plus",
      primary: { usedPercent: 88, windowDurationMins: 300, resetsAt: inSec(2 * HOUR) },
      secondary: { usedPercent: 30, windowDurationMins: 10080, resetsAt: inSec(90 * HOUR) },
    },
    rateLimitsByLimitId: { codex: { limitId: "codex" }, small: { limitId: "small", limitName: "Small", primary: { usedPercent: 5, windowDurationMins: 300 } } },
  };
  assert.deepEqual(
    parseCodexLimits(JSON.stringify(answer)).quotas.map((q) => [q.label, q.remaining_percent]),
    [["5h limit", 12], ["7d limit", 70], ["5h limit (Small)", 95]]
  );
  for (const empty of ["", "no", "{}", '{"rateLimits":{}}']) assert.equal(parseCodexLimits(empty), null);

  // A stand-in for Codex' app server, asked by the real script
  const dir = path.join(tmp, "limits-live");
  const home = path.join(dir, "home");
  fs.mkdirSync(path.join(home, "sessions"), { recursive: true });
  const fake = path.join(dir, "fake-server.mjs");
  fs.writeFileSync(
    fake,
    `import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
  if (m.method === "account/rateLimits/read") console.log(JSON.stringify({ id: m.id, result: ${JSON.stringify(answer)} }));
});`
  );
  // Two sessions at once: the file written last has the older reading
  const log = (name, at, used) =>
    fs.writeFileSync(
      path.join(home, "sessions", name),
      JSON.stringify({ timestamp: iso(at), payload: { type: "token_count", info: {}, rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: inSec(HOUR) } } } }) + "\n"
    );
  log("newer.jsonl", -5 * MIN, 60);
  log("older.jsonl", -3 * HOUR, 20);
  const options = { codexDir: home, dataDir: dir, codexBin: [process.execPath, fake] };
  assert.equal(collectCodexUsage({ ...options, skipLiveCli: true }).quotas[0].used_percent, 60);
  const live = collectCodexUsage({ ...options, skipLiveCli: false, allowSyncCli: true });
  assert.deepEqual([live.quotas[0].used_percent, live.quotas_source], [88, "codex_app_server"]);
  // Newer than what Codex said itself: it is working right now
  log("newer.jsonl", MIN, 91);
  assert.equal(collectCodexUsage({ ...options, skipLiveCli: true }).quotas[0].used_percent, 91);

  const bundled = path.join(dir, "ide", ".vscode", "extensions", "openai.chatgpt-9.1.0-test", "bin", `any-${process.arch === "arm64" ? "aarch64" : "x86_64"}`);
  fs.mkdirSync(bundled, { recursive: true });
  const bin = path.join(bundled, process.platform === "win32" ? "codex.exe" : "codex");
  fs.writeFileSync(bin, "");
  assert.equal(findCodexBinary({ home: path.join(dir, "ide") }), bin);
  assert.deepEqual([20_000, 5 * MIN, 2 * HOUR, 125 * MIN, 50 * HOUR].map(spanText), ["less than a minute", "5 min", "2 h", "2 h 5 min", "2 d 2 h"]);
}

const parts = { joining, limits, handingOver, shortAnswers, presence, workers, timeLimit, commands, codexLimits };
const wanted = process.argv.slice(2);
const results = await Promise.allSettled(
  Object.entries(parts)
    .filter(([name]) => wanted.length === 0 || wanted.includes(name))
    .map(async ([name, run]) => {
      try {
        await run();
        console.log(`ok   ${name}`);
      } catch (err) {
        console.log(`FAIL ${name}\n${err.stack}`);
        throw err;
      }
    })
);
await Promise.allSettled(clients.map((c) => c.close()));
await pause(300);
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const failed = results.filter((r) => r.status === "rejected").length;
console.log(failed ? `FAIL: ${failed} parts` : "PASS: Joining, limits, handover, presence, short answers and workers");
process.exit(failed ? 1 : 0);
