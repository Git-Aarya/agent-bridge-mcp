// node docs/make-picture.mjs
// Draws docs/dashboard.png: the real dashboard with an example project, as an animated PNG.
// Run it again when the dashboard looks different. Needs Edge or Chrome, and nothing else.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import zlib from "node:zlib";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [WIDTH, HEIGHT, SCALE] = [1120, 1010, 1.6];
const START = new Date(2026, 0, 14, 10, 24, 0).getTime();

// ---------- the example: one entry per picture, [seconds since the last one, what changes] ----------
const at = (sec) => new Date(START + sec * 1000).toISOString();
const quota = (label, used, inHours) => ({ label, used_percent: used, remaining_percent: 100 - used, resets_at: at(inHours * 3600) });
const usage = (agent_id, label, model, five, week, context, source) => ({
  agent_id, label, model, available: true, quotas: [quota("5h limit", five, 2.6), quota("7d limit", week, 80)],
  quotas_updated_at: at(-70), quotas_source: source, context_used: context, context_limit: 1e6, context_percent: context / 1e4,
});
const jobs = {
  codex: { id: 4, title: "Forecast shows yesterday's data", model: "gpt-6.3-astra", access: "edit", minutes: 30, began: -260, before: 17 },
  gemini: { id: 5, title: "Try every button on the forecast page", model: "gemini-4-carbon-high", access: "read", minutes: 20, began: -140, before: 9 },
  claude: { id: 6, title: "Write the release notes", model: "claude-fable-5-2", access: "edit", minutes: 15, began: -45, before: 3 },
};
const story = [
  [0, "codex", "Reads src/forecast.ts"], [0, "gemini", "Looks for “onClick” in src/pages"], [0, "claude", "Runs git log --oneline v1.3..HEAD"],
  [3, "codex", "“The cache never expires. That is the bug.”"],
  [3, "gemini", "Reads src/pages/today.tsx"],
  [4, "codex", "Edits src/forecast.ts"], [0, "claude", "Reads CHANGELOG.md"],
  [4, "codex", "Runs npm test"],
  [3, "gemini", "“Share has no loading state”"],
  [4, "claude", "Edits CHANGELOG.md"], [0, "codex", "“Fixed, and all 42 tests pass.”"],
  [4, "codex", null],
  [5, "gemini", "Reads src/pages/week.tsx"],
];

function pictures() {
  const steps = {
    codex: [["Runs npm test", -15], ["Reads package.json", -9], ["Looks for “cache” in src", -6]],
    gemini: [["Reads README.md", -16], ["Lists src/pages", -11], ["Reads src/pages/index.tsx", -7]],
    claude: [["Reads package.json", -14], ["Reads README.md", -9], ["Runs git tag --list", -5]],
  };
  const done = {};
  const all = [];
  let now = 0;
  story.forEach(([wait, who, text], i) => {
    now += wait;
    if (text) steps[who].push([text, now]);
    else done[who] = now;
    if (story[i + 1]?.[0] === 0) return;
    all.push({ now, state: stateAt(now, steps, done) });
  });
  return all;
}

function stateAt(now, steps, done) {
  const ids = ["claude", "codex", "gemini"];
  const live = ids.filter((id) => !(id in done));
  const task = (id) => {
    const j = jobs[id];
    const ended = id in done;
    return {
      id: j.id, title: j.title, status: ended ? "review" : "in_progress", created_by: "claude", assigned_to: id, claimed_by: id, instructions: "…",
      result: ended ? "The cache had no end. It lasts ten minutes now, with two new tests." : "", artifacts: ended ? ["src/forecast.ts", "src/forecast.test.ts"] : [],
      run: ended ? { status: "finished", took: "4 min", model: j.model } : { status: "running", model: j.model }, updated_at: at(done[id] ?? j.began),
    };
  };
  const message = (from, to, subject, body, sec, task_id) => ({ from, to, subject, body, created_at: at(sec), task_id });
  return {
    exported_at: at(now),
    session: { active: true, goal: "Get the forecast page ready for 1.4", project: { name: "weather-app" }, workspace: "~/projects/weather-app", started_by: "claude", started_at: at(-900) },
    connections: { claude: { connected: 1, callable: true }, codex: { connected: 1, callable: true }, gemini: { connected: 0, callable: true } },
    usage: { collected_at: at(now), tools: [
      usage("claude", "Claude Code", "claude-fable-5-2", 34, 41, 186_000, "claude_usage_command"),
      usage("codex", "Codex", "gpt-6.3-astra", 22, 57, 64_000, "codex_app_server"),
      usage("gemini", "Gemini", "gemini-4-carbon-high", 68, 30, 92_000, "agy_cli"),
    ] },
    agents: [
      { agent_id: "claude", role: "orchestrator", presence: "active", last_call_at: at(now - 20), progress_note: "Leads, and checks what comes back", runs: { all: 1, live: 1 } },
      { agent_id: "codex", role: "implementer", presence: "listening", runs: { all: 2, live: Number(!done.codex) }, progress_note: done.codex ? "Waiting for the next task" : "Next: #7, the week view" },
      { agent_id: "gemini", role: "tester", presence: "background", runs: { all: 2, live: 1 }, progress_note: "Clicks through the pages" },
    ],
    workers: live.map((id) => ({
      id: jobs[id].id, agent_id: id, task_id: jobs[id].id, title: jobs[id].title, status: "running", model: jobs[id].model, access: jobs[id].access,
      minutes: jobs[id].minutes, created_by: "claude", started_at: at(jobs[id].began),
      // Never more than four, so that a card keeps its height
      activity: { count: jobs[id].before + steps[id].length, steps: steps[id].slice(-4).map(([text, sec]) => ({ text, at: at(sec) })) },
    })),
    tasks: [
      ...ids.map(task),
      { id: 7, title: "Week view on small screens", status: "pending", ready: false, depends_on: [4], created_by: "claude", assigned_to: "codex", instructions: "…", updated_at: at(-300) },
      { id: 3, title: "Look for dead links", status: "completed", created_by: "claude", assigned_to: "gemini", claimed_by: "gemini", result: "None.", run: { status: "finished", took: "3 min" }, updated_at: at(-420) },
    ],
    messages: [
      message("claude", "all", "Plan", "Codex mends the forecast, Gemini tests the page, then we do the week view. The plan is in shared memory.", -600),
      message("gemini", "claude", "No dead links", "Checked all 31 pages.", -420, 3),
      ...(done.codex ? [message("codex", "claude", "#4 is ready to review", "The cache never expired. Fixed, with two new tests.", done.codex, 4)] : []),
    ],
    locks: [], alerts: [],
    memory: [],
  };
}

// ---------- drawing ----------
function pageOf({ now, state }) {
  const source = fs.readFileSync(path.join(HERE, "..", "ide-extension", "extension.js"), "utf8");
  const mod = { exports: {} };
  const require = createRequire(import.meta.url);
  new Function("module", "exports", "require", `${source}\nmodule.exports.html = buildWebviewHtml;`)(mod, mod.exports, (n) => (n === "vscode" ? {} : require(n)));
  const frame = `
    ::-webkit-scrollbar { display: none; } *, *::before { animation: none !important; transition: none !important; }
    html { background: #1e1e1e; height: 100%; overflow: hidden; }
    body { padding-top: 58px !important; }
    .tabs { position: fixed; inset: 0 0 auto; height: 42px; background: #181818; border-bottom: 1px solid #2b2b2b; display: flex; font-size: 13px; color: #8b8b8b; z-index: 9; }
    .tabs span { padding: 0 18px; display: flex; align-items: center; gap: 8px; border-right: 1px solid #2b2b2b; }
    .tabs .on { background: #1e1e1e; color: #fff; box-shadow: inset 0 2px #a78bfa; }`;
  return mod.exports.html({})
    .replace(/<meta http-equiv[^>]*>/, `<script>{ const Real = Date; const t = ${START + now * 1000}; Date = class extends Real { constructor(...a) { super(...(a.length ? a : [t])); } static now() { return t; } }; }</script>`)
    .replace("</style>", `${frame}</style>`)
    .replace(/<body>/, '<body><div class="tabs"><span>forecast.ts</span><span class="on">Agent Bridge</span></div>')
    .replace(/nonce="\w+"/g, "")
    .replace("const vscode = acquireVsCodeApi();", "const vscode = { postMessage() {} };")
    .replace("</body>", `<script>window.postMessage({ type: "state", state: ${JSON.stringify(state).replace(/</g, "\\u003c")} }, "*");</script></body>`);
}

function findBrowser() {
  const list = [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium",
  ];
  const found = process.env.BROWSER_BIN || list.find((p) => fs.existsSync(p));
  if (!found) throw new Error("No Edge or Chrome found. Set BROWSER_BIN.");
  return found;
}

// ---------- PNG ----------
const crcTable = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  let crc = 0xffffffff;
  for (const b of body) crc = crcTable[(crc ^ b) & 255] ^ (crc >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length);
  body.copy(out, 4);
  out.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}

/** The pixels of a PNG as 3 bytes each. */
function decode(file) {
  const png = fs.readFileSync(file);
  const parts = [];
  for (let p = 8; p < png.length; p += png.readUInt32BE(p) + 12) if (png.toString("latin1", p + 4, p + 8) === "IDAT") parts.push(png.subarray(p + 8, p + 8 + png.readUInt32BE(p)));
  const [width, height, deep, kind] = [png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]];
  if (deep !== 8 || ![2, 6].includes(kind)) throw new Error("Unexpected kind of PNG");
  const size = kind === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(parts));
  const line = width * size;
  const full = Buffer.alloc(line * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (line + 1)];
    for (let x = 0; x < line; x++) {
      const a = x >= size ? full[y * line + x - size] : 0;
      const b = y > 0 ? full[(y - 1) * line + x] : 0;
      const c = x >= size && y > 0 ? full[(y - 1) * line + x - size] : 0;
      const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
      const guess = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter];
      full[y * line + x] = raw[y * (line + 1) + 1 + x] + guess;
    }
  }
  if (size === 3) return { width, height, rgb: full };
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) full.copy(rgb, i * 3, i * 4, i * 4 + 3);
  return { width, height, rgb };
}

/** The part of a picture that differs from the one before it. */
function difference(a, b) {
  let [left, top, right, bottom] = [b.width, b.height, -1, -1];
  for (let y = 0; y < b.height; y++) {
    const [from, to] = [y * b.width * 3, (y + 1) * b.width * 3];
    if (a && a.rgb.compare(b.rgb, from, to, from, to) === 0) continue;
    top = Math.min(top, y);
    bottom = y;
    for (let x = 0; x < b.width; x++) {
      const i = from + x * 3;
      if (a && a.rgb[i] === b.rgb[i] && a.rgb[i + 1] === b.rgb[i + 1] && a.rgb[i + 2] === b.rgb[i + 2]) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  return right < 0 ? { left: 0, top: 0, w: 1, h: 1 } : { left, top, w: right - left + 1, h: bottom - top + 1 };
}

function animate(frames, delays) {
  const numbers = (...list) => { const b = Buffer.alloc(list.length * 4); list.forEach((n, i) => b.writeUInt32BE(n, i * 4)); return b; };
  const { width, height } = frames[0];
  const out = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", Buffer.concat([numbers(width, height), Buffer.from([8, 2, 0, 0, 0])])), chunk("acTL", numbers(frames.length, 0))];
  let order = 0;
  frames.forEach((f, i) => {
    const { left, top, w, h } = difference(frames[i - 1], f);
    const rows = Buffer.alloc((w * 3 + 1) * h);
    for (let y = 0; y < h; y++) f.rgb.copy(rows, y * (w * 3 + 1) + 1, ((top + y) * width + left) * 3, ((top + y) * width + left + w) * 3);
    const delay = Buffer.alloc(6);
    delay.writeUInt16BE(delays[i], 0);
    delay.writeUInt16BE(1000, 2);
    out.push(chunk("fcTL", Buffer.concat([numbers(order++, w, h, left, top), delay])));
    const data = zlib.deflateSync(rows, { level: 9, memLevel: 9 });
    out.push(i === 0 ? chunk("IDAT", data) : chunk("fdAT", Buffer.concat([numbers(order++), data])));
  });
  return Buffer.concat([...out, chunk("IEND", Buffer.alloc(0))]);
}

// ---------- all together ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-picture-"));
const browser = findBrowser();
const list = pictures();
const take = async (picture, i) => {
  const [page, shot] = [path.join(tmp, `${i}.html`), path.join(tmp, `${i}.png`)];
  fs.writeFileSync(page, pageOf(picture));
  await promisify(execFile)(browser, [
    "--headless=new", `--user-data-dir=${path.join(tmp, `user-${i}`)}`, `--window-size=${WIDTH},${HEIGHT}`, `--force-device-scale-factor=${SCALE}`,
    "--hide-scrollbars", "--disable-lcd-text", "--virtual-time-budget=1500", `--screenshot=${shot}`, pathToFileURL(page).href,
  ], { timeout: 60_000 });
  return decode(shot);
};
const frames = [];
for (let i = 0; i < list.length; i += 4) frames.push(...(await Promise.all(list.slice(i, i + 4).map((p, k) => take(p, i + k)))));
const file = path.join(HERE, "dashboard.png");
fs.writeFileSync(file, animate(frames, frames.map((_, i) => (i === frames.length - 1 ? 3500 : 1700))));
if (process.env.KEEP) for (const i of [0, list.length - 1]) fs.copyFileSync(path.join(tmp, `${i}.png`), path.join(process.env.KEEP, `frame-${i}.png`));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
console.log(`${file}: ${frames.length} pictures, ${frames[0].width} × ${frames[0].height}, ${Math.round(fs.statSync(file).size / 1024)} KB`);
