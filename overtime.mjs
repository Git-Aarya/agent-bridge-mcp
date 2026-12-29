// node overtime.mjs <id>
// Watches a session that goes on by itself: it keeps the limits of everybody fresh, gives waiting
// tasks to agents whose limit is back, and starts the leading agent again when its own window
// didn't wake up. Ends with the session, with overtime(action='stop'), or when the time is over.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { timezoneOffset } from "./clock.mjs";
import { ACCESS } from "./agent-cli.mjs";
import { startWorker } from "./launch.mjs";
import { BridgeStore } from "./store.mjs";
import { readLimits } from "./usage.mjs";

const MIN = 60_000;
const TICK = Number(process.env.BRIDGE_OVERTIME_TICK_MS) || MIN;
const READ_LIMITS_EVERY = 5 * MIN;
// The leading agent gets this long to wake up by itself
const PATIENCE = 20 * MIN;
const MOST_RUNS = 6;
const MOST_RETRIES = 3;

/** When the leading agent should wake up: soon after its limit is back, with a few backups. */
export function wakeTimes(limits, now = Date.now(), stopBelow = 5) {
  const all = (limits?.limits || []).filter((l) => Date.parse(l.resets_at || "") > now);
  const empty = all.filter((l) => l.left_percent < stopBelow);
  // A limit that is used up decides, the last one of them. Otherwise the next one that resets.
  const times = (empty.length > 0 ? empty : all).map((l) => Date.parse(l.resets_at));
  const base = times.length === 0 ? now + 300 * MIN : empty.length > 0 ? Math.max(...times) : Math.min(...times);
  return [3, 20, 60, 120].map((minutes, i) => ({ at: new Date(base + minutes * MIN).toISOString(), kind: i === 0 ? "main" : "backup" }));
}

/** For schedulers that take a cron line in the PC's own time: "33 13 29 12 *". */
export function cronOf(iso) {
  const local = new Date(Date.parse(iso) - timezoneOffset() * MIN);
  return `${local.getUTCMinutes()} ${local.getUTCHours()} ${local.getUTCDate()} ${local.getUTCMonth() + 1} *`;
}

export const wakePrompt = (name) =>
  `Overtime wake-up for ${name || "the project"}: call overtime(action="status") of the agent_bridge first. ` +
  "If it is still on and work is open, lead on with the plan in shared memory 'overtime/plan': look at the limits, check finished reports, give ready tasks to whoever has something left, and schedule the next wake-ups it lists. If everything is done, call overtime(action=\"stop\"). If it is off, do nothing.";

const lower = (a, b) => ACCESS[Math.min(...[a, b].map((x) => ACCESS.indexOf(x)).filter((i) => i >= 0))];

/** One look at everything. Returns false when overtime is over. */
export function tick(store, { now = Date.now(), start = startWorker, limitsOf = readLimits } = {}) {
  const session = store.getBridgeSession();
  let ot = session.overtime;
  if (!session.active || !ot?.active) return false;
  const save = (changes) => store.setOvertime((ot = { ...ot, ...changes }));
  const say = (text, changes = {}) => save({ ...changes, log: [...(ot.log || []), { at: new Date(now).toISOString(), text }].slice(-10) });
  if (now > Date.parse(ot.until)) {
    say("The time is over.", { active: false });
    return false;
  }
  const agents = store.listAgents();
  const tasks = store.listTasks({ channel: session.channel, status: "active", compact: false, limit: 100 });
  const canWork = (id) => !store.usageProblem(limitsOf(id))?.stop;

  for (const t of tasks) {
    const who = t.claimed_by || t.assigned_to;
    if (who === ot.lead || !["claude", "codex", "gemini"].includes(who) || !canWork(who)) continue;
    let ready = t.status === "pending" && t.ready && now - Date.parse(t.updated_at) > 2 * MIN;
    if (t.status === "blocked" && /used up/.test(store.lastRun(t.id)?.note || "")) {
      const retries = (t.metadata?.handovers || []).filter((h) => h.notes?.startsWith("Its limit is back")).length;
      if (retries >= MOST_RETRIES) continue;
      ready = Boolean(store.handoverTasks({ taskId: t.id, agentId: ot.lead, to: who, notes: "Its limit is back: go on where it stopped." })?.ok);
    }
    if (!ready || agents.some((a) => a.agent_id === who && ["listening", "working"].includes(a.presence))) continue;
    const run = t.metadata?.run || {};
    const res = start(store, { taskId: t.id, createdBy: ot.lead, access: lower(run.access, ot.access), minutes: run.minutes || 45, model: run.model || "" });
    if (res.ok) say(`Gave #${t.id} to ${who} in the background.`);
  }

  const lead = limitsOf(ot.lead);
  const awake = Math.max(0, ...agents.filter((a) => a.agent_id === ot.lead).map((a) => Date.parse(a.last_call_at || "") || 0));
  const next = () => wakeTimes(limitsOf(ot.lead), now)[0].at;
  if (!canWork(ot.lead)) {
    if (!ot.ran_out) say(`The limit of ${ot.lead} is used up.`, { ran_out: true, next_wake: next() });
  } else if (ot.ran_out && awake >= Date.parse(ot.next_wake)) {
    say(`${ot.lead} is awake again.`, { ran_out: false, next_wake: next() });
  } else if (!ot.ran_out && now > Date.parse(ot.next_wake)) {
    save({ next_wake: next() });
  } else if (ot.ran_out && lead && now > Date.parse(ot.next_wake) + PATIENCE && (ot.runs || 0) < MOST_RUNS && ot.start_lead !== false) {
    const task = store.delegateTask({
      title: "Overtime: lead on with the plan",
      instructions: wakePrompt(session.project?.name),
      createdBy: "bridge", to: ot.lead, channel: session.channel, workspace: session.workspace,
    });
    const res = start(store, { taskId: task.id, createdBy: "bridge", access: ot.access, minutes: 120, lead: true });
    say(res.ok ? `${ot.lead} didn't wake up by itself, so it goes on in the background.` : `Couldn't start ${ot.lead}: ${res.error}`, {
      runs: (ot.runs || 0) + 1, ran_out: false, next_wake: next(),
    });
    if (!res.ok) store.updateTask({ taskId: task.id, agentId: "bridge", status: "cancelled", note: res.error });
  }
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const id = process.argv[2];
  const store = new BridgeStore();
  let readAt = 0;
  for (;;) {
    try {
      if (store.getBridgeSession().overtime?.id !== id) break;
      if (Date.now() - readAt > READ_LIMITS_EVERY) {
        store.writeLiveState({ allowSyncCli: true, forceRefresh: true });
        readAt = Date.now();
      }
      const goesOn = tick(store);
      store.writeLiveState();
      if (!goesOn) break;
    } catch {
      // the database is busy: look again next time
    }
    await new Promise((r) => setTimeout(r, TICK));
  }
  store.close();
}
