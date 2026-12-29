import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  collectAllUsage,
  collectClaudeUsage,
  collectGeminiUsage,
  findClaudeBinary,
  liveQuotas,
  parseAgyUsageJson,
  parseClaudeUsageReport,
} from "../usage.mjs";

// Never start a real agent CLI from the tests
process.env.BRIDGE_SKIP_LIVE_CLI = "1";
delete process.env.CLAUDE_BIN;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverScript = path.resolve(__dirname, "..", "server.mjs");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-bridge-test-"));
const testDb = path.join(tmpDir, "test-bridge.db");

async function spawnAgent(agentId) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--no-warnings", serverScript],
    env: {
      ...process.env,
      BRIDGE_AGENT_ID: agentId,
      BRIDGE_DB_PATH: testDb,
      BRIDGE_USAGE_DIR: tmpDir,
      BRIDGE_SKIP_LIVE_CLI: "1",
      // The real logs of Codex must not decide what happens here
      CODEX_HOME: path.join(tmpDir, "codex-home"),
    },
    stderr: "pipe",
  });
  const client = new Client(
    { name: `test-${agentId}`, version: "1.0.0" },
    { capabilities: {} }
  );
  await client.connect(transport);
  return {
    agentId,
    client,
    transport,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      assert.ok(!res.isError, `Tool ${name} returned error: ${JSON.stringify(res)}`);
      const text = res.content?.[0]?.text || "{}";
      return JSON.parse(text);
    },
  };
}

async function run() {
  const [gemini, claude, codex] = await Promise.all([
    spawnAgent("gemini"),
    spawnAgent("claude"),
    spawnAgent("codex"),
  ]);

  try {
    // 1. Tool discovery & dormant-by-default presence
    const toolsList = await gemini.client.listTools();
    const toolNames = toolsList.tools.map((t) => t.name);
    // Every agent reads this list in every session, also in those that never use the bridge
    assert.ok(JSON.stringify(toolsList.tools).length < 18_000, "The list of tools has to stay short");
    assert.ok(toolNames.includes("bridge_session"));
    assert.ok(toolNames.includes("bridge_status"));
    assert.ok(toolNames.includes("delegate_task"));
    assert.ok(toolNames.includes("wait_for_work"));
    assert.ok(toolNames.includes("file_lock"));
    assert.ok(toolNames.includes("shared_memory"));
    assert.ok(toolNames.includes("handover_task"));
    assert.ok(toolNames.includes("worker"));
    assert.equal(toolNames.length, 17, `Expected 17 tools, got ${toolNames.length}: ${toolNames}`);

    await gemini.call("register_agent", { role: "orchestrator", workspace: "C:\\Repo" });
    await claude.call("register_agent", { role: "implementer", workspace: "C:\\Repo" });
    await codex.call("register_agent", { role: "reviewer", workspace: "C:\\Repo" });

    const status = await gemini.call("bridge_status");
    const onlineIds = new Set(status.online_agents.map((a) => a.agent_id));
    assert.ok(onlineIds.has("gemini") && onlineIds.has("claude") && onlineIds.has("codex"), "All 3 agents should be online");

    // Must remain dormant until explicitly started or messaged/delegated
    assert.equal(status.bridge_session.active, false, "Session must start dormant");
    assert.equal(status.bridge_session.trigger_seq, 0, "trigger_seq must stay 0 while dormant");
    const liveStatePath = path.join(tmpDir, "live-state.json");
    assert.equal(fs.existsSync(liveStatePath), false, "live-state.json should not trigger while dormant");

    // Explicit on-demand session start writes live-state.json and bumps trigger_seq
    const started = await gemini.call("bridge_session", {
      action: "start",
      goal: "Build feature X",
      workspace: "C:\\Repo",
    });
    assert.equal(started.ok, true);
    assert.equal(started.session.active, true);
    assert.equal(started.session.trigger_seq, 1);
    assert.equal(fs.existsSync(liveStatePath), true);
    const liveJson = JSON.parse(fs.readFileSync(liveStatePath, "utf8"));
    assert.equal(liveJson.session.active, true);
    assert.equal(liveJson.session.goal, "Build feature X");

    // 2. Broadcast message with independent per-agent read receipts
    await gemini.call("send_message", {
      to: "all",
      subject: "Kickoff",
      body: "Let's build feature X together.",
    });

    const claudeInbox = await claude.call("read_messages");
    assert.equal(claudeInbox.count, 1);
    assert.equal(claudeInbox.messages[0].from, "gemini");
    assert.equal(claudeInbox.messages[0].to, "all");

    // Claude reading must NOT mark Codex's copy read
    const codexInbox = await codex.call("read_messages");
    assert.equal(codexInbox.count, 1);
    assert.equal(codexInbox.messages[0].subject, "Kickoff");

    // Second read should be empty
    const codexInbox2 = await codex.call("read_messages");
    assert.equal(codexInbox2.count, 0);

    // 3. Real-time live wait_for_work + DAG delegation + fan-in orchestration
    const claudeWaitPromise = claude.call("wait_for_work", { timeout_seconds: 15 });

    // Brief pause so Claude is actively waiting inside wait_for_work
    await new Promise((r) => setTimeout(r, 300));

    const t1 = (
      await gemini.call("delegate_task", {
        to: "claude",
        title: "Implement parser",
        instructions: "Build parser in src/parser.ts",
        workspace: "C:\\Repo",
        files: ["src/parser.ts"],
        priority: "high",
      })
    ).task;

    const t2 = (
      await gemini.call("delegate_task", {
        to: "codex",
        title: "Review and test parser",
        instructions: "Write unit tests and review src/parser.ts",
        workspace: "C:\\Repo",
        depends_on: [t1.id],
      })
    ).task;

    assert.equal(t1.ready, true);
    assert.equal(t2.ready, false);

    // Claude should wake up almost immediately with Task #1
    const claudeWoke = await claudeWaitPromise;
    assert.equal(claudeWoke.woke_up, true);
    assert.equal(claudeWoke.ready_tasks.length, 1);
    assert.equal(claudeWoke.ready_tasks[0].id, t1.id);

    // Codex trying to claim Task #2 before Task #1 finishes must fail dependency check
    const earlyClaim = await codex.call("claim_task", { task_id: t2.id });
    assert.equal(earlyClaim.ok, false);
    assert.match(earlyClaim.error, /unfinished dependencies/i);

    // Gemini begins fan-in wait_for_work waiting on BOTH t1 and t2
    const geminiFanInPromise = gemini.call("wait_for_work", {
      watch_task_ids: [t1.id, t2.id],
      wait_mode: "all",
      timeout_seconds: 15,
    });

    await new Promise((r) => setTimeout(r, 250));

    // Claude claims and completes Task #1
    const c1 = await claude.call("claim_task", { task_id: t1.id });
    assert.equal(c1.ok, true);
    assert.equal(c1.task.status, "in_progress");

    await claude.call("update_task", {
      task_id: t1.id,
      status: "completed",
      result: "Implemented parser cleanly.",
      artifacts: ["src/parser.ts"],
    });

    // Give a brief window to confirm Gemini fan-in (wait_mode="all") did NOT prematurely wake up on t1 alone
    let geminiDoneEarly = false;
    geminiFanInPromise.then(() => {
      geminiDoneEarly = true;
    });
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(geminiDoneEarly, false, "Gemini wait_mode='all' should still be waiting for t2");

    // Now Codex can claim and complete Task #2
    const c2 = await codex.call("claim_task", { task_id: t2.id });
    assert.equal(c2.ok, true);

    await codex.call("update_task", {
      task_id: t2.id,
      status: "completed",
      result: "All 14 parser tests pass.",
      artifacts: ["test/parser.test.ts"],
    });

    // Now Gemini MUST wake up with both tasks completed
    const geminiResult = await geminiFanInPromise;
    assert.equal(geminiResult.woke_up, true);
    assert.equal(geminiResult.watched_tasks.length, 2);
    assert.ok(geminiResult.watched_tasks.every((t) => t.status === "completed"));

    // 4. Cooperative file locks (Windows case/slash normalization)
    const lock1 = await claude.call("file_lock", {
      action: "acquire",
      file_path: "C:\\Repo\\src\\App.tsx",
      task_id: t1.id,
      reason: "Refactoring header",
    });
    assert.equal(lock1.ok, true);

    const lockConflict = await codex.call("file_lock", {
      action: "acquire",
      file_path: "c:/repo/src/app.tsx",
      reason: "Adding tests",
    });
    assert.equal(lockConflict.ok, false);
    assert.equal(lockConflict.conflict, true);
    assert.equal(lockConflict.lock.agent_id, "claude");

    await claude.call("file_lock", { action: "release", file_path: "C:\\Repo\\src\\App.tsx" });

    const lock2 = await codex.call("file_lock", {
      action: "acquire",
      file_path: "c:/repo/src/app.tsx",
      reason: "Now editing",
    });
    assert.equal(lock2.ok, true);
    await codex.call("file_lock", { action: "release_all" });

    // 5. Shared memory blackboard
    await gemini.call("shared_memory", {
      action: "set",
      namespace: "plan",
      key: "architecture",
      value: "Use modular AST + streaming tokenizer",
    });
    const memRead = await claude.call("shared_memory", {
      action: "get",
      namespace: "plan",
      key: "architecture",
    });
    assert.equal(memRead.ok, true);
    assert.equal(memRead.entry.updated_by, "gemini");
    assert.match(memRead.entry.value, /streaming tokenizer/);

    // 6. MCP Resource read
    const resList = await codex.client.listResources();
    assert.ok(resList.resources.some((r) => r.uri === "bridge://status"));
    const resRead = await codex.client.readResource({ uri: "bridge://status" });
    const parsedRes = JSON.parse(resRead.contents[0].text);
    assert.equal(parsedRes.you, "codex");

    // 7. Stopping an active session wakes listening peers immediately with session_stopped=true
    const claudeStopWait = claude.call("wait_for_work", { timeout_seconds: 15 });
    await new Promise((r) => setTimeout(r, 250));
    const stopped = await gemini.call("bridge_session", { action: "stop" });
    assert.equal(stopped.ok, true);
    assert.equal(stopped.session.active, false);

    const claudeStopped = await claudeStopWait;
    assert.equal(claudeStopped.woke_up, true);
    assert.equal(claudeStopped.session_stopped, true);

    const liveJsonAfterStop = JSON.parse(fs.readFileSync(liveStatePath, "utf8"));
    assert.equal(liveJsonAfterStop.session.active, false);

    // 8. v1.1 improvements: session policy, compact list_tasks/bridge_status, auto-release locks on update_task,
    //    read_messages desc order & include_all_agents, progress_note, usage reporting, and review alerts
    const policySession = await gemini.call("bridge_session", {
      action: "start",
      goal: "v1.1 policy test",
      workspace: "C:\\Repo",
      policy: { git_commit_owner: "orchestrator", forbid_coauthored_by: true },
    });
    assert.equal(policySession.session.policy.git_commit_owner, "orchestrator");

    await claude.call("register_agent", {
      role: "implementer",
      progress_note: "Building module A",
      usage: { model: "claude-test", context_used: 120000, context_limit: 1000000, quota_used_percent: 32.5 },
    });

    const t3 = (
      await gemini.call("delegate_task", {
        to: "claude",
        title: "Long instructions task",
        instructions: "A".repeat(2000),
      })
    ).task;

    // Compact mode by default omits giant instructions blob
    const compactList = await gemini.call("list_tasks", { status: "active" });
    const t3Compact = compactList.tasks.find((t) => t.id === t3.id);
    assert.ok(t3Compact, "t3 should appear in compact list");
    assert.equal(t3Compact.instructions, undefined, "compact mode should omit full instructions");

    // Full mode still works when requested
    const fullList = await gemini.call("list_tasks", { status: "active", compact: false });
    const t3Full = fullList.tasks.find((t) => t.id === t3.id);
    assert.equal(t3Full.instructions.length, 2000);

    // Claiming task attaches session_policy automatically
    const c3 = await claude.call("claim_task", { task_id: t3.id });
    assert.equal(c3.ok, true);
    assert.equal(c3.session_policy.forbid_coauthored_by, true);

    // Lock bound to task_id is auto-released when task moves to review/completed
    const lockTask = await claude.call("file_lock", {
      action: "acquire",
      file_path: "C:\\Repo\\src\\locked.ts",
      task_id: t3.id,
      reason: "editing",
    });
    assert.equal(lockTask.ok, true);

    const rev3 = await claude.call("update_task", {
      task_id: t3.id,
      status: "review",
      note: "Ready for review",
    });
    assert.equal(rev3.ok, true);
    assert.equal(rev3.released_locks, 1, "Task-bound file lock should auto-release on review");

    const statusWithAlert = await gemini.call("bridge_status", { include_usage: true });
    assert.ok(
      statusWithAlert.alerts.some((a) => a.kind === "review_waiting" && a.task_id === t3.id),
      "bridge_status should surface review_waiting alert"
    );
    const claudeUsage = statusWithAlert.usage.tools.find((u) => u.agent_id === "claude");
    assert.equal(claudeUsage.context_used, 120000);
    assert.equal(claudeUsage.quotas[0].used_percent, 32.5);

    // Peer-to-peer message visibility for orchestrator + newest-first history ordering
    await claude.call("send_message", { to: "codex", subject: "P2P", body: "Direct handoff" });
    const allMsgsDesc = await gemini.call("read_messages", {
      unread_only: false,
      include_all_agents: true,
      limit: 5,
    });
    assert.ok(allMsgsDesc.messages.some((m) => m.subject === "P2P"), "Orchestrator should see peer-to-peer messages when include_all_agents=true");
    if (allMsgsDesc.messages.length >= 2) {
      assert.ok(allMsgsDesc.messages[0].id > allMsgsDesc.messages[1].id, "History read should default to newest first (desc)");
    }

    // 9. Official quota parsers: Antigravity `agy usage --json` & Claude Code `statusLine`
    const HOUR = 3_600_000;
    const isoIn = (ms) => new Date(Date.now() + ms).toISOString();
    const unixIn = (ms) => Math.round((Date.now() + ms) / 1000);
    const sampleAgyJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.21, reset_time: isoIn(100 * HOUR) },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.64, reset_time: isoIn(2 * HOUR) },
              ],
            },
          ],
        },
      },
    });
    const agyParsed = parseAgyUsageJson(sampleAgyJson);
    assert.equal(agyParsed.quotas.length, 2);
    assert.equal(agyParsed.quotas[0].label, "5h limit");
    assert.equal(agyParsed.quotas[0].used_percent, 36);
    assert.equal(agyParsed.quotas[0].remaining_percent, 64);
    assert.equal(agyParsed.quotas[1].label, "7d limit");
    assert.equal(agyParsed.quotas[1].used_percent, 79);
    assert.equal(agyParsed.quotas[1].remaining_percent, 21);

    const isolatedDataDir = path.join(tmpDir, "usage-data");
    fs.mkdirSync(isolatedDataDir, { recursive: true });
    fs.writeFileSync(path.join(isolatedDataDir, "gemini-usage.json"), JSON.stringify(agyParsed), "utf8");
    const geminiUsage = collectGeminiUsage({
      geminiDir: path.join(tmpDir, "no-gemini"),
      dataDir: isolatedDataDir,
      skipLiveCli: true,
    });
    assert.equal(geminiUsage.available, true);
    assert.equal(geminiUsage.quotas[0].used_percent, 36);
    assert.equal(geminiUsage.quotas[0].remaining_percent, 64);
    assert.equal(geminiUsage.quotas_updated_at, agyParsed.updated_at);
    assert.equal(geminiUsage.quotas_source, "agy_cli");

    const statusLineScript = path.resolve(__dirname, "..", "claude-statusline.mjs");
    const claudeOut = path.join(isolatedDataDir, "claude-usage.json");
    const runStatusLine = (payload) =>
      execFileSync(process.execPath, ["--no-warnings", statusLineScript], {
        input: JSON.stringify(payload),
        env: { ...process.env, BRIDGE_USAGE_OUT: claudeOut },
        encoding: "utf8",
      });
    const statusOut = runStatusLine({
      model: { display_name: "Claude Opus" },
      context_window: {
        context_window_size: 1000000,
        used_percentage: 28.4,
        current_usage: { input_tokens: 100000, cache_read_input_tokens: 184000 },
      },
      rate_limits: {
        five_hour: { used_percentage: 10.0, resets_at: unixIn(3 * HOUR) },
        seven_day: { used_percentage: 4.5, resets_at: unixIn(90 * HOUR) },
      },
    });
    assert.match(statusOut, /Claude Opus/);
    assert.match(statusOut, /5h 10%/);
    const claudeParsed = collectClaudeUsage({
      claudeDir: path.join(tmpDir, "no-claude"),
      dataDir: isolatedDataDir,
    });
    assert.equal(claudeParsed.source, "claude_statusline");
    assert.equal(claudeParsed.quotas.length, 2);
    assert.equal(claudeParsed.quotas[0].used_percent, 10);
    assert.equal(claudeParsed.quotas[0].remaining_percent, 90);
    assert.equal(claudeParsed.quotas[1].used_percent, 4.5);
    assert.equal(claudeParsed.quotas_source, "claude_statusline");
    assert.ok(Date.now() - Date.parse(claudeParsed.quotas_updated_at) < 60_000, "Reading must carry its own time");

    // 10. A limit whose reset time has passed is never shown, and freshness survives merging
    const readClaudeOut = () => JSON.parse(fs.readFileSync(claudeOut, "utf8"));
    const writeClaudeOut = (obj) => fs.writeFileSync(claudeOut, JSON.stringify(obj), "utf8");
    const claudeOpts = { claudeDir: path.join(tmpDir, "no-claude"), dataDir: isolatedDataDir };
    assert.deepEqual(
      liveQuotas([
        { label: "past", used_percent: 90, resets_at: isoIn(-1000) },
        { label: "future", used_percent: 20, resets_at: isoIn(HOUR) },
        { label: "no reset time", used_percent: 5, resets_at: null },
        { label: "no value", used_percent: null, resets_at: isoIn(HOUR) },
      ]).map((q) => [q.label, q.remaining_percent]),
      [["future", 80], ["no reset time", 95]]
    );

    // A new terminal session has no rate_limits yet: earlier limits stay, with their own time
    const readAt = isoIn(-20 * 60_000);
    writeClaudeOut({ ...readClaudeOut(), updated_at: readAt, quotas_updated_at: readAt });
    runStatusLine({ model: { display_name: "Claude Opus" }, context_window: { context_window_size: 1000000 } });
    const afterRestart = collectClaudeUsage(claudeOpts);
    assert.equal(afterRestart.quotas.length, 2, "Limits must survive a status line run without rate_limits");
    assert.equal(afterRestart.quotas_updated_at, readAt, "Kept limits must not look freshly read");

    const fiveHourPassed = readClaudeOut();
    fiveHourPassed.quotas[0].resets_at = isoIn(-60_000);
    writeClaudeOut(fiveHourPassed);
    assert.deepEqual(collectClaudeUsage(claudeOpts).quotas.map((q) => q.label), ["7d limit"]);
    fiveHourPassed.quotas[1].resets_at = isoIn(-60_000);
    writeClaudeOut(fiveHourPassed);
    const allPassed = collectClaudeUsage(claudeOpts);
    assert.deepEqual([allPassed.quotas, allPassed.quotas_updated_at], [[], null]);

    fs.writeFileSync(
      path.join(isolatedDataDir, "gemini-usage.json"),
      JSON.stringify({ ...agyParsed, quotas: [{ label: "5h limit", used_percent: 99, resets_at: isoIn(-1000) }] }),
      "utf8"
    );
    const isolated = { ...claudeOpts, geminiDir: path.join(tmpDir, "no-gemini"), codexDir: path.join(tmpDir, "no-codex") };
    assert.deepEqual(collectGeminiUsage(isolated).quotas, []);

    // Self-reported limits have no time of their own: they fill a gap but never hide a real reading
    const selfReport = [{ agent_id: "claude", last_seen_at: isoIn(0), usage: { quota_used_percent: 77 } }];
    const filledIn = collectAllUsage(selfReport, isolated).tools[0];
    assert.deepEqual([filledIn.quotas[0].used_percent, filledIn.quotas_source], [77, "agent_reported"]);
    writeClaudeOut({ quotas: [{ label: "5h limit", used_percent: 12, resets_at: isoIn(HOUR) }], quotas_updated_at: readAt });
    const notHidden = collectAllUsage(selfReport, isolated).tools[0];
    assert.deepEqual([notHidden.quotas[0].used_percent, notHidden.quotas_updated_at], [12, readAt]);

    // An old terminal snapshot must not hide the context of a newer panel session
    const claudeDir = path.join(tmpDir, "claude-home");
    fs.mkdirSync(path.join(claudeDir, "projects", "demo"), { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "projects", "demo", "s.jsonl"),
      JSON.stringify({ timestamp: isoIn(-60_000), message: { id: "m1", model: "claude-opus-5-6", usage: { input_tokens: 5000, output_tokens: 10 } } }) + "\n",
      "utf8"
    );
    const cliSnapshot = { updated_at: readAt, model: "Old CLI", context_used: 900000, context_limit: 1000000, context_percent: 90, quotas: [] };
    writeClaudeOut(cliSnapshot);
    const newerPanel = collectClaudeUsage({ ...claudeOpts, claudeDir });
    assert.deepEqual([newerPanel.context_used, newerPanel.source], [5000, "local_log"]);
    writeClaudeOut({ ...cliSnapshot, updated_at: isoIn(0) });
    assert.equal(collectClaudeUsage({ ...claudeOpts, claudeDir }).context_used, 900000);

    // 11. Documented `/usage` report (works for IDE panel users, no terminal session needed)
    const usageStream = [
      JSON.stringify({ type: "system", subtype: "init" }),
      "not json \"usage_report\"",
      JSON.stringify({
        type: "assistant",
        message: { model: "<synthetic>" },
        usage_report: {
          rate_limits: {
            limits: [
              { kind: "session", group: "session", percent: 23, resets_at: isoIn(4 * HOUR), scope: null },
              { kind: "weekly_all", group: "weekly", percent: 11, resets_at: isoIn(80 * HOUR), scope: null },
              { kind: "weekly_scoped", group: "weekly", percent: 3, resets_at: null, scope: { model: { display_name: "Opus" } } },
              { kind: "session", group: "session", percent: null, resets_at: null },
            ],
          },
        },
      }),
      JSON.stringify({ type: "result", subtype: "success" }),
    ].join("\n");
    assert.deepEqual(
      parseClaudeUsageReport(usageStream).quotas.map((q) => [q.label, q.used_percent, q.remaining_percent]),
      [["5h limit", 23, 77], ["7d limit", 11, 89], ["7d limit (Opus)", 3, 97]]
    );
    for (const empty of ["", "plain text", JSON.stringify({ usage_report: { rate_limits: null } }), JSON.stringify({ usage_report: { rate_limits: { limits: [] } } })]) {
      assert.equal(parseClaudeUsageReport(empty), null);
    }

    // Stand-in for Claude Code: counts its runs, checks its arguments, prints the report
    const fakeClaude = path.join(tmpDir, "fake-claude.mjs");
    const runsFile = path.join(tmpDir, "fake-claude-runs.txt");
    fs.writeFileSync(path.join(tmpDir, "fake-stream.jsonl"), usageStream, "utf8");
    fs.writeFileSync(
      fakeClaude,
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(runsFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.env.FAKE_CLAUDE_FAIL) process.exit(1);
process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(tmpDir, "fake-stream.jsonl"))}, "utf8"));`,
      "utf8"
    );
    const runs = () => fs.readFileSync(runsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const live = { ...claudeOpts, claudeBin: [process.execPath, fakeClaude], skipLiveCli: false, allowSyncCli: true };
    const attemptFile = path.join(isolatedDataDir, "claude-usage-check.json");
    const fromReport = collectClaudeUsage(live);
    assert.equal(fromReport.quotas_source, "claude_usage_command");
    assert.deepEqual(fromReport.quotas.map((q) => q.used_percent), [23, 11, 3]);
    assert.equal(fromReport.context_used, 900000, "A /usage reading must keep the status line's context data");
    assert.deepEqual(runs()[0].slice(0, 2), ["-p", "/usage"]);
    assert.ok(["--safe-mode", "--strict-mcp-config", "--no-session-persistence"].every((f) => runs()[0].includes(f)));
    collectClaudeUsage(live);
    assert.equal(runs().length, 1, "A recent reading must not be asked for again");
    collectClaudeUsage({ ...live, forceRefresh: true });
    assert.equal(runs().length, 1, "Refresh clicks in quick succession must not repeat the lookup");
    fs.writeFileSync(attemptFile, JSON.stringify({ attempted_at: isoIn(-30_000) }), "utf8");
    collectClaudeUsage({ ...live, forceRefresh: true });
    assert.equal(runs().length, 2, "Refresh must ask again");

    // A failing lookup keeps the last reading with its old time and is not retried at once
    writeClaudeOut({ ...readClaudeOut(), quotas_updated_at: readAt });
    fs.writeFileSync(attemptFile, JSON.stringify({ attempted_at: readAt }), "utf8");
    process.env.FAKE_CLAUDE_FAIL = "1";
    const afterFailure = collectClaudeUsage(live);
    collectClaudeUsage(live);
    delete process.env.FAKE_CLAUDE_FAIL;
    assert.equal(runs().length, 3);
    assert.deepEqual([afterFailure.quotas.length, afterFailure.quotas_updated_at], [3, readAt]);

    // Background refresh, as used inside MCP tool calls
    fs.writeFileSync(attemptFile, JSON.stringify({ attempted_at: readAt }), "utf8");
    collectClaudeUsage({ ...live, allowSyncCli: false });
    for (let i = 0; i < 100 && readClaudeOut().quotas_updated_at === readAt; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.notEqual(readClaudeOut().quotas_updated_at, readAt, "Background refresh must store a new reading");

    // The newest bundled program wins; versions without the structured report are never started
    const fakeHome = path.join(tmpDir, "fake-home");
    const addBundled = (ide, version) => {
      const dir = path.join(fakeHome, ide, "extensions", `anthropic.claude-code-${version}-test`, "resources", "native-binary");
      fs.mkdirSync(dir, { recursive: true });
      const bin = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
      fs.writeFileSync(bin, "");
      return bin;
    };
    addBundled(".antigravity", "2.1.123");
    assert.equal(findClaudeBinary({ home: fakeHome }), null);
    addBundled(".vscode", "2.1.273");
    const newest = addBundled(".antigravity-ide", "2.1.1000");
    assert.equal(findClaudeBinary({ home: fakeHome }), newest);

    // Cleanup stop
    await gemini.call("bridge_session", { action: "stop" });

    console.log("PASS: All multi-agent MCP bridge integration tests passed!");
  } finally {
    await Promise.allSettled([
      gemini.client.close(),
      claude.client.close(),
      codex.client.close(),
    ]);
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
