// Turns what a command line program prints while it works (one JSON object per line) into short
// steps that a person can read, and finds its answer.
import path from "node:path";

const PATHS = ["file_path", "path", "Path", "AbsolutePath", "TargetFile", "notebook_path", "DirectoryPath", "SearchPath", "SearchDirectory"];
const QUERIES = ["pattern", "Pattern", "query", "Query", "regex", "glob"];
const COMMANDS = ["command", "CommandLine", "cmd"];
const KEPT = 12;

function oneLine(text, max = 160) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
const first = (input, keys) => keys.map((k) => input?.[k]).find((v) => typeof v === "string" && v) || "";

function short(file, workspace) {
  const own = workspace ? path.relative(workspace, path.resolve(workspace, file)) : file;
  return (own && !own.startsWith("..") ? own : file).replace(/\\/g, "/");
}

/** `powershell.exe -Command 'npm test'` is about npm test. */
function bareCommand(command) {
  const m = String(command).match(/^\s*"?[^"]*?(?:powershell|pwsh|bash|cmd|sh|zsh)(?:\.exe)?"?\s+(?:-\w+\s+)*?(?:-Command|-l?c|\/c)\s+([\s\S]+)$/i);
  return (m ? m[1] : String(command)).trim().replace(/^(['"])([\s\S]*)\1$/, "$2");
}

/** What a tool call means, in a few words. */
export function describeTool(name, input = {}, workspace = "") {
  const tool = String(name || "a tool");
  const command = first(input, COMMANDS);
  if (command) return oneLine(`Runs ${bareCommand(command)}`);
  const file = first(input, PATHS) && short(first(input, PATHS), workspace);
  const query = first(input, QUERIES);
  if (/write|edit|replace|patch|create/i.test(tool)) return oneLine(`Edits ${file || "a file"}`);
  if (query) return oneLine(`Looks for “${query}”${file && file !== "." ? ` in ${file}` : ""}`);
  if (/read|view|cat/i.test(tool)) return oneLine(`Reads ${file || "a file"}`);
  if (/list|ls|dir/i.test(tool)) return oneLine(`Lists ${file || "a folder"}`);
  if (/web|fetch|url|browser/i.test(tool)) return oneLine(`Looks on the web ${input.url || input.Url || ""}`);
  if (/^(task|agent)$/i.test(tool)) return oneLine(`Asks a helper: ${input.description || ""}`);
  return oneLine(`Uses ${tool.replace(/^mcp__/, "").replace(/__/g, ": ")}${file ? ` on ${file}` : ""}`);
}

export class Activity {
  constructor(agentId, workspace = "") {
    Object.assign(this, { agentId, workspace, steps: [], count: 0, answer: "", problem: "", failed: false, talk: "" });
  }

  add(text) {
    const step = oneLine(text);
    if (!step || this.steps.at(-1)?.text === step) return false;
    this.steps.push({ at: new Date().toISOString(), text: step });
    if (this.steps.length > KEPT) this.steps.shift();
    this.count++;
    return true;
  }

  says(text) {
    // Without the marks for links, code and bold text
    const plain = String(text || "").replace(/\[([^\]]+)\]\([^)\s]*\)/g, "$1").replace(/[`*]+/g, "");
    return this.add(plain.trim() ? `“${oneLine(plain, 150)}”` : "");
  }

  fail(problem) {
    this.failed = true;
    this.problem = oneLine(problem || "It reported an error.", 600);
    return this.add(this.problem);
  }

  /** Takes one printed line. True when there is something new to show. */
  line(raw) {
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      return false;
    }
    if (!ev || typeof ev !== "object") return false;
    if (ev.event === "step_update") return this.geminiStep(ev.step_update || {});
    if (ev.event === "result") return this.end(ev.result?.response, ev.result?.status !== "SUCCESS", ev.result?.error);
    if (ev.type === "assistant") {
      return (ev.message?.content || [])
        .map((c) => (c.type === "tool_use" ? this.add(describeTool(c.name, c.input, this.workspace)) : c.type === "text" && this.says(c.text)))
        .some(Boolean);
    }
    if (ev.type === "result") return this.end(ev.result, ev.is_error === true, ev.result);
    if (ev.type === "turn.failed" || ev.type === "error") return this.fail(ev.error?.message || ev.message);
    if (ev.item) return this.codexItem(ev.type, ev.item);
    // One object at the end, as other or older versions print it
    if (typeof (ev.result ?? ev.response) === "string") return this.end(ev.result ?? ev.response, ev.is_error === true || ev.status === "ERROR");
    return false;
  }

  end(answer, failed, problem = "") {
    this.answer = String(answer || "").trim();
    return failed ? this.fail(typeof problem === "string" ? problem : problem?.message) : false;
  }

  geminiStep(s) {
    if (s.step_type === "tool") {
      return s.state === "ACTIVE" && this.add(describeTool(s.tool_name, s.tool_info?.parameters, this.workspace));
    }
    if (s.step_type !== "agent_response") return false;
    this.talk += s.text_delta || "";
    if (s.state !== "DONE") return false;
    const text = this.talk;
    this.talk = "";
    return this.says(text);
  }

  codexItem(type, item) {
    const starts = type === "item.started";
    if (item.type === "command_execution") return starts && this.add(describeTool("shell", { command: item.command }));
    if (item.type === "web_search") return starts && this.add(`Looks on the web for ${item.query || ""}`);
    if (item.type === "mcp_tool_call") return starts && this.add(`Uses ${item.server}: ${item.tool}`);
    if (starts) return false;
    if (item.type === "file_change") return this.add(`Edits ${(item.changes || []).map((c) => short(c.path || "", this.workspace)).join(", ")}`);
    if (item.type === "agent_message") {
      this.answer = String(item.text || "").trim();
      return this.says(item.text);
    }
    return false;
  }

  toJSON() {
    return { count: this.count, steps: this.steps };
  }
}
