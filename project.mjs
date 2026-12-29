// Which project a folder belongs to. Every project has its own tasks, messages and shared memory,
// so a new one starts empty and an old one goes on where it was.
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";

const known = new Map();

/** { channel, name, root } of a folder. All worktrees and subfolders of a repository are one project. */
export function projectOf(workspace) {
  const dir = String(workspace || "").trim();
  if (!dir) return null;
  const full = path.resolve(dir);
  if (known.has(full)) return known.get(full);
  let root = full;
  try {
    const git = (...args) =>
      execFileSync("git", ["-C", full, "rev-parse", "--path-format=absolute", ...args], {
        encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    const common = path.resolve(git("--git-common-dir"));
    // A submodule or a bare repository has no ".git" folder beside its files
    root = path.basename(common) === ".git" ? path.dirname(common) : path.resolve(git("--show-toplevel"));
  } catch {
    // not in Git: the folder itself is the project
  }
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const name = path.basename(root) || root;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "project";
  const project = { channel: `${slug}-${crypto.createHash("sha1").update(key).digest("hex").slice(0, 6)}`, name, root };
  known.set(full, project);
  return project;
}
