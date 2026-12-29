// Asks Codex' own program how much of its limits is used and prints the answer as JSON.
// No model request and no session; the sign-in stays inside that program.
// Usage: node codex-limits.mjs <codex program> [leading arguments]
import { spawn } from "node:child_process";

const [program, ...lead] = process.argv.slice(2);
if (!program) process.exit(2);

const child = spawn(program, [...lead, "app-server"], {
  stdio: ["pipe", "pipe", "ignore"],
  windowsHide: true,
});
const send = (message) => child.stdin.write(JSON.stringify(message) + "\n");
const finish = (code) => {
  child.kill();
  process.exit(code);
};

let buffer = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === 1) {
      if (message.error) finish(1);
      send({ method: "initialized" });
      send({ id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } });
    } else if (message.id === 2) {
      if (message.error || !message.result) finish(1);
      process.stdout.write(JSON.stringify(message.result), () => finish(0));
    }
  }
});
child.on("error", () => process.exit(1));
child.on("exit", () => process.exit(1));
child.stdin.on("error", () => {});
setTimeout(() => finish(1), 9000);

send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-bridge", version: "1.0.0" } } });
