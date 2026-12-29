// How to run one task with the command line program of each agent, and how to read its answer.
// None of these ever uses a mode that skips permission questions: whatever would need one is
// refused by the program itself, and the report says so.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { findAgyBinary, findClaudeBinary, findCodexBinary } from "./usage.mjs";

export const ACCESS = ["read", "edit", "auto"];

// Windows allows about 32,000 characters for a whole command line
const LONGEST_ARGUMENT = 28_000;

/** The program of an agent, or null. BRIDGE_<AGENT>_CLI (a JSON list) replaces it, for the tests. */
export function findAgentProgram(agentId) {
  const own = process.env[`BRIDGE_${agentId.toUpperCase()}_CLI`];
  if (own) {
    try {
      return JSON.parse(own);
    } catch {
      return [own];
    }
  }
  const bin = { claude: findClaudeBinary, codex: findCodexBinary, gemini: findAgyBinary }[agentId]?.();
  return bin ? [bin] : null;
}

/** Everything a worker needs to know: it can't ask, and it doesn't see the bridge. */
export function buildPrompt({ agentId, task, workspace, access, minutes, policy = {} }) {
  const files = task.files || [];
  const handovers = task.metadata?.handovers || [];
  const rules = Object.entries(policy).filter(([k]) => k !== "usage_guard");
  return [
    `You are '${agentId}' and work alone in the background on task #${task.id} for '${task.created_by}': ${task.title}`,
    `Folder: ${workspace}\nWork only in this folder.${access === "read" ? " Only read: don't change any file." : ""} You have about ${minutes} minutes. If that isn't enough, stop in time and report what is done and what is open.`,
    // Gemini ends the whole run without an answer when it asks for a command that nobody can allow
    agentId === "gemini" && access !== "auto" ? "Shell commands are refused here and would end your run: use only your own tools for reading, searching and editing files." : "",
    rules.length > 0 ? `Rules for everybody:\n${rules.map(([k, v]) => `- ${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n")}` : "",
    files.length > 0 ? `Files it is about:\n${files.map((f) => `- ${f}`).join("\n")}` : "",
    handovers.length > 0
      ? `Somebody worked on this before you:\n${handovers.map((h) => `- ${h.from || "nobody"}: ${h.notes || "no notes"}${h.files?.length ? ` (files: ${h.files.join(", ")})` : ""}`).join("\n")}\nLook at the state of these files first.`
      : "",
    `The task:\n${task.instructions}`,
    "Nobody can answer questions, so decide yourself and say what you decided. Don't use the agent_bridge tools: your last message is your report. Say what you did, which files you changed, how you checked it and what is still open.",
  ].filter(Boolean).join("\n\n");
}

/** { args, input, readAnswer } for a program, or { error }. */
export function buildCommand({ agentId, prompt, workspace, access, minutes, model = "", outFile, lastFile }) {
  const withModel = (flag) => (model ? [flag, model] : []);
  const fromJson = (field) => () => {
    const text = fs.readFileSync(outFile, "utf8");
    try {
      const answer = JSON.parse(text.slice(text.indexOf("{")));
      return { text: String(answer[field] || ""), failed: answer.is_error === true || answer.status === "ERROR" };
    } catch {
      return { text: "", failed: true };
    }
  };

  if (agentId === "codex") {
    return {
      args: [
        "exec", "-C", workspace, "-s", access === "read" ? "read-only" : "workspace-write",
        ...(access === "read" ? ["--skip-git-repo-check"] : []),
        "--color", "never", "-o", lastFile, ...withModel("-m"), "-",
      ],
      input: prompt,
      readAnswer: () => ({ text: fs.existsSync(lastFile) ? fs.readFileSync(lastFile, "utf8").trim() : "", failed: false }),
    };
  }
  if (agentId === "claude") {
    return {
      args: [
        "-p", "--output-format", "json",
        "--permission-mode", { read: "plan", edit: "acceptEdits", auto: "auto" }[access],
        "--strict-mcp-config", "--no-session-persistence", ...withModel("--model"),
      ],
      input: prompt,
      readAnswer: fromJson("result"),
    };
  }
  if (agentId === "gemini") {
    if (prompt.length > LONGEST_ARGUMENT) {
      return { error: `The task is too long for Gemini's command line (${prompt.length} characters, ${LONGEST_ARGUMENT} at most). Put the details into a file in the workspace and name it in the task.` };
    }
    return {
      args: [
        "-p", prompt, "--mode", { read: "plan", edit: "accept-edits", auto: "auto" }[access],
        "--print-timeout", `${minutes}m`, "--output-format", "json", ...withModel("--model"),
      ],
      input: null,
      readAnswer: fromJson("response"),
    };
  }
  return { error: `No command line program is known for '${agentId}'.` };
}

/** Whether a failed run broke off because the limit of that agent is used up. */
export function looksOutOfUsage(text) {
  return /usage limit|rate[ _-]?limit|limit reached|hit your limit|out of [a-z ]*messages|quota (?:is )?(?:exceeded|exhausted|reached)|RESOURCE_EXHAUSTED|\b429\b/i.test(String(text || ""));
}

function git(workspace, args) {
  return execFileSync("git", ["-C", workspace, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Which files of a Git folder differ from the last commit, and since when. Null without Git. */
export function fileState(workspace) {
  try {
    const root = git(workspace, ["rev-parse", "--show-toplevel"]).trim();
    const files = new Map();
    for (const entry of git(workspace, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames"]).split("\0")) {
      if (entry.length < 4) continue;
      const name = entry.slice(3);
      let stamp = "gone";
      try {
        const st = fs.statSync(`${root}/${name}`);
        stamp = `${st.size}:${st.mtimeMs}`;
      } catch {
        // deleted
      }
      files.set(name, `${entry.slice(0, 2)} ${stamp}`);
    }
    return { head: git(workspace, ["rev-parse", "HEAD"]).trim(), files };
  } catch {
    return null;
  }
}

/** The files that somebody changed between two looks at a folder. */
export function changedFiles(workspace, before, after) {
  if (!before || !after) return [];
  const names = new Set();
  for (const [name, stamp] of after.files) if (before.files.get(name) !== stamp) names.add(name);
  for (const name of before.files.keys()) if (!after.files.has(name)) names.add(name);
  if (before.head !== after.head) {
    try {
      for (const name of git(workspace, ["diff", "--name-only", "-z", before.head, after.head]).split("\0")) if (name) names.add(name);
    } catch {
      // the old commit may be gone
    }
  }
  return [...names].sort().slice(0, 200);
}
