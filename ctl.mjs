import { BridgeStore } from "./store.mjs";
import { collectAllUsage } from "./usage.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const store = new BridgeStore();

try {
  if (cmd === "start") {
    const goal = rest.join(" ").trim();
    const session = store.startBridgeSession({ agentId: "user", goal });
    console.log(JSON.stringify({ ok: true, session }, null, 2));
  } else if (cmd === "stop") {
    const session = store.stopBridgeSession({ agentId: "user", releaseLocks: true });
    console.log(JSON.stringify({ ok: true, session }, null, 2));
  } else if (cmd === "clear") {
    const channel = rest[0] || "default";
    const res = store.cleanup({ action: "clear_channel", agentId: "user", channel });
    store.writeLiveState();
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "approve") {
    const taskId = Number(rest[0]);
    if (!Number.isInteger(taskId) || taskId <= 0) {
      console.error("Usage: node --no-warnings ctl.mjs approve <task_id>");
      process.exitCode = 1;
    } else {
      const res = store.updateTask({
        taskId,
        agentId: "user",
        status: "completed",
        note: "Approved from dashboard",
      });
      store.writeLiveState();
      console.log(JSON.stringify(res, null, 2));
    }
  } else if (cmd === "usage") {
    const agents = store.listAgents({ includeOffline: false });
    console.log(JSON.stringify(collectAllUsage(agents), null, 2));
  } else if (cmd === "sync") {
    store.writeLiveState();
    console.log(JSON.stringify({ ok: true, session: store.getBridgeSession() }, null, 2));
  } else if (cmd === "status") {
    console.log(
      JSON.stringify(
        store.getSnapshot({ agentId: "user", allChannels: true, includeUsage: true }),
        null,
        2
      )
    );
  } else {
    console.error(
      "Usage: node --no-warnings ctl.mjs <start [goal]|stop|clear [channel]|approve <task_id>|usage|sync|status>"
    );
    process.exitCode = 1;
  }
} finally {
  store.close();
}
