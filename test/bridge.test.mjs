import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { collectClaudeUsage, collectGeminiUsage, parseAgyUsageJson } from "../usage.mjs";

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
      BRIDGE_SKIP_LIVE_CLI: "1",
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
    assert.ok(toolNames.includes("bridge_session"));
    assert.ok(toolNames.includes("bridge_status"));
    assert.ok(toolNames.includes("delegate_task"));
    assert.ok(toolNames.includes("wait_for_work"));
    assert.ok(toolNames.includes("file_lock"));
    assert.ok(toolNames.includes("shared_memory"));
    assert.equal(toolNames.length, 14, `Expected 14 tools, got ${toolNames.length}: ${toolNames}`);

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
    const sampleAgyJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.21, reset_time: "2027-01-01T23:54:26Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.64, reset_time: "2026-12-27T04:56:20Z" },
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

    const statusLineScript = path.resolve(__dirname, "..", "claude-statusline.mjs");
    const claudeOut = path.join(isolatedDataDir, "claude-usage.json");
    const statusOut = execFileSync(process.execPath, ["--no-warnings", statusLineScript], {
      input: JSON.stringify({
        model: { display_name: "Claude Opus" },
        context_window: {
          context_window_size: 1000000,
          used_percentage: 28.4,
          current_usage: { input_tokens: 100000, cache_read_input_tokens: 184000 },
        },
        rate_limits: {
          five_hour: { used_percentage: 10.0, resets_at: 1798350000 },
          seven_day: { used_percentage: 4.5, resets_at: 1798900000 },
        },
      }),
      env: { ...process.env, BRIDGE_USAGE_OUT: claudeOut },
      encoding: "utf8",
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
