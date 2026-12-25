import { BridgeStore } from "./store.mjs";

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
  } else if (cmd === "sync") {
    store.writeLiveState();
    console.log(JSON.stringify({ ok: true, session: store.getBridgeSession() }, null, 2));
  } else if (cmd === "status") {
    console.log(JSON.stringify(store.getSnapshot({ agentId: "user", allChannels: true }), null, 2));
  } else {
    console.error("Usage: node --no-warnings ctl.mjs <start [goal]|stop|clear [channel]|sync|status>");
    process.exitCode = 1;
  }
} finally {
  store.close();
}
