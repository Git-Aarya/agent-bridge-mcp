// node docs/make-picture.mjs
// Draws docs/live-session.png: the real dashboard with an example project, as an animated PNG.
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
const [WIDTH, HEIGHT, SCALE] = [1200, 1730, 1.5];
const START = new Date(2026, 0, 14, 10, 24, 0).getTime();

// ---------- the example: a session that has been going on for almost seven hours ----------
const at = (sec) => new Date(START + sec * 1000).toISOString();
const min = (n) => n * 60;
const quota = (label, used, inHours) => ({ label, used_percent: used, remaining_percent: 100 - used, resets_at: at(inHours * 3600) });
const usage = (agent_id, label, model, five, week, context, limit, source) => ({
  agent_id, label, model, available: true, quotas: [quota("5h limit", five, 2.6), quota("7d limit", week, 80)],
  quotas_updated_at: at(-70), quotas_source: source, context_used: context, context_limit: limit, context_percent: (context / limit) * 100,
});
const best = { claude: "claude-fable-5-2", codex: "gpt-6.3-astra", gemini: "gemini-4-carbon-high" };

// The bridge runs at most four subagents at once. "steps" are the ones before the first picture.
const jobs = {
  review: { id: 52, who: "claude", title: "Review the offline mode", access: "read", minutes: 20, began: -min(6), before: 21,
    steps: [["Runs git diff main...offline", -31], ["Reads src/offline/store.ts", -19], ["Looks for “caches.open” in src", -8]] },
  start: { id: 53, who: "codex", title: "Halve the time to the first paint", access: "edit", minutes: 40, began: -min(23), before: 64,
    steps: [["Runs npm run build", -40], ["“The map library is loaded on every page.”", -22], ["Edits src/pages/index.tsx", -9]] },
  tests: { id: 54, who: "codex", title: "Tests for the forecast cache", access: "edit", minutes: 30, began: -min(11), before: 28,
    steps: [["Reads src/forecast.ts", -36], ["Edits src/forecast.test.ts", -21], ["Runs npm test -- forecast", -7]] },
  buttons: { id: 55, who: "gemini", title: "Try every button on the week view", access: "read", minutes: 20, began: -min(9), before: 33,
    steps: [["Reads src/pages/week.tsx", -28], ["Looks for “onClick” in src/week", -17], ["Reads src/week/DayCard.tsx", -6]] },
  german: { id: 57, who: "gemini", title: "Check the German texts", access: "read", minutes: 15, before: 0, steps: [] },
};
// One entry per change: [seconds since the last one, job, its next step]. "start" and "end" begin and finish a job.
const story = [
  [0, "review", "Reads src/offline/sync.ts"], [0, "start", "Runs npm run build"], [0, "tests", "“Two of nine fail, as expected.”"], [0, "buttons", "Reads src/week/Share.tsx"],
  [3, "tests", "Edits src/forecast.ts"],
  [3, "review", "“Two tabs can write at the same time.”"], [0, "start", "“First paint: 1.9 s before, 1.1 s now.”"],
  [4, "tests", "Runs npm test -- forecast"], [0, "buttons", "“Share has no loading state”"],
  [3, "start", "Edits src/map/lazy.ts"],
  [4, "buttons", "end"], [0, "review", "Reads src/offline/lock.ts"],
  [3, "german", "start"], [0, "tests", "“All nine pass now.”"],
  [4, "german", "Reads locales/de.json"], [0, "start", "Runs npm run build"],
  [4, "german", "Looks for missing keys in locales"], [0, "tests", "Runs npm test"],
  [5, "review", "“The lock covers it. No other problem.”"], [0, "start", "“First paint: 0.9 s.”"],
];

const finished = [
  ["codex", "Offline mode: keep the last forecast"], ["gemini", "Compare the new icons on dark and light"], ["claude", "Decide how long a forecast is kept"],
  ["codex", "Move the settings to the new store"], ["gemini", "Look for dead links"], ["codex", "Forecast shows yesterday's data"],
];
// [minutes ago, from, to, subject, text, task]
const news = [
  [5, "codex", "claude", "#51 is ready to review", "The last forecast is kept for a day. 14 new tests, all pass.", 51],
  [27, "claude", "all", "Plan changed", "The week view comes before the widgets. Everybody has enough left for it.", null],
  [64, "gemini", "claude", "Icons checked", "All 48 on dark and light. Two were too thin and are mended.", 45],
  [139, "claude", "codex", "Back again", "My limit has been reset. I take over the review of #38, you go on with #39.", 38],
  [221, "claude", "codex", "#31 is yours now", "My limit is almost used up. The notes and the open files are in the task.", 31],
  [318, "gemini", "claude", "No dead links", "Checked all 31 pages.", 12],
];

function pictures() {
  const runs = Object.fromEntries(Object.entries(jobs).filter(([, j]) => j.began).map(([key, j]) => [key, { ...j, steps: [...j.steps] }]));
  const all = [];
  let now = 0;
  story.forEach(([wait, key, what], i) => {
    now += wait;
    if (what === "start") runs[key] = { ...jobs[key], steps: [], began: now };
    else if (what === "end") runs[key].ended = now;
    else runs[key].steps.push([what, now]);
    if (story[i + 1]?.[0] !== 0) all.push({ now, state: stateAt(now, runs) });
  });
  return all;
}

function stateAt(now, runs) {
  const live = Object.values(runs).filter((j) => !j.ended);
  const running = (id) => live.filter((j) => j.who === id).length;
  const task = (id, who, title, status, more = {}) => ({ id, title, status, created_by: "claude", assigned_to: who, claimed_by: status === "pending" ? null : who, instructions: "…", updated_at: at(-min(4)), ...more });
  const agent = (agent_id, role, presence, progress_note, runsSoFar, more = {}) => ({
    agent_id, role, presence, progress_note, last_call_at: at(now - 20), runs: { all: runsSoFar + Object.values(runs).filter((j) => j.who === agent_id).length, live: running(agent_id) }, ...more,
  });
  const lock = (agent_id, file, reason) => ({ agent_id, path: file, reason });
  const memory = (namespace, key, updated_by, value) => ({ namespace, key, updated_by, value });
  const done = runs.buttons.ended;
  return {
    exported_at: at(now),
    session: {
      active: true, goal: "Get weather-app 2.0 ready", project: { name: "weather-app" }, workspace: "~/projects/weather-app", started_by: "claude", started_at: at(-min(410)),
      overtime: { active: true, lead: "claude", until: at(min(210)), next_wake: at(min(159)), log: [{ at: at(-min(141)), text: "claude is awake again." }] },
    },
    connections: { claude: { connected: 1, callable: true }, codex: { connected: 1, callable: true }, gemini: { connected: 1, callable: true } },
    usage: { collected_at: at(now), tools: [
      usage("claude", "Claude Code", best.claude, 58, 64, 612_000, 1e6, "claude_usage_command"),
      usage("codex", "Codex", best.codex, 71, 52, 187_000, 272_000, "codex_app_server"),
      usage("gemini", "Gemini", best.gemini, 46, 69, 438_000, 1e6, "agy_cli"),
    ] },
    agents: [
      agent("claude", "orchestrator", "active", done ? "Reads what Gemini found in the week view" : "Leads, and merges the offline mode", 8),
      agent("codex", "implementer", "working", "Builds the week view for small screens", 17, { current_task_id: 50 }),
      agent("gemini", "tester", "working", "Tries the forecast page without a network", 12, { current_task_id: 56 }),
    ],
    workers: live.map((j) => ({
      id: j.id, agent_id: j.who, task_id: j.id, title: j.title, status: "running", model: best[j.who], access: j.access, minutes: j.minutes, created_by: "claude", started_at: at(j.began),
      // Never more than four, so that a card keeps its height
      activity: { count: j.before + j.steps.length, steps: j.steps.slice(-4).map(([text, sec]) => ({ text, at: at(sec) })) },
    })),
    tasks: [
      ...Object.values(runs).map((j) => task(j.id, j.who, j.title, j.ended ? "review" : "in_progress", j.ended
        ? { result: "Share has no loading state. Everything else works.", run: { status: "finished", took: "9 min", model: best[j.who] } }
        : { run: { status: "running", model: best[j.who] } })),
      task(50, "codex", "Week view for small screens", "in_progress"),
      task(51, "codex", "Offline mode: keep the last forecast", "review", { result: "Kept for a day.", artifacts: ["src/offline/store.ts"], run: { status: "finished", took: "26 min", model: best.codex } }),
      task(56, "gemini", "Forecast page without a network", "in_progress"),
      task(58, "codex", "Widgets for the start page", "pending", { ready: false, depends_on: [50] }),
      ...Array.from({ length: 49 }, (_, i) => task(49 - i, ...finished[i % finished.length], "completed", { updated_at: at(-min(12 + i * 8)) })),
    ],
    messages: [
      ...Array.from({ length: 33 }, (_, i) => ({ from: "codex", to: "claude", subject: "Done", body: "…", created_at: at(-min(400 - i * 2)) })),
      ...news.map(([ago, from, to, subject, body, task_id]) => ({ from, to, subject, body, task_id, created_at: at(-min(ago)) })).reverse(),
      ...(done ? [{ from: "gemini", to: "claude", subject: "#55 is ready to review", body: "Share has no loading state. Everything else in the week view works.", task_id: 55, created_at: at(done) }] : []),
    ].slice(-40),
    locks: [
      lock("codex", "src/week/**", "#50 Week view for small screens"),
      lock("codex", "src/forecast.ts", "#54 Tests for the forecast cache"),
      lock("claude", "CHANGELOG.md", "Notes for 2.0"),
      lock("codex", "src/map/**", "#53 Halve the time to the first paint"),
    ],
    alerts: [],
    memory: [
      memory("project", "brief", "claude", "Test with: npm test. Never touch api/keys.ts. Every text also goes into locales/de.json."),
      memory("plan", "2.0", "claude", "1. Offline mode (in review)  2. Week view (Codex)  3. Faster start (Codex)  4. Widgets  5. Release notes"),
      memory("findings", "week-view", "gemini", "Share has no loading state. Cards overlap below 340 px."),
      memory("decisions", "cache", "claude", "A forecast is kept for ten minutes online, and for a day offline."),
      memory("findings", "first-paint", "codex", "The map library was loaded on every page."),
      memory("decisions", "icons", "claude", "Lines are at least 1.5 px wide."),
      memory("handover", "31", "claude", "Store moved, settings page half done. Next: src/settings/units.ts"),
    ],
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
    .replace("</body>", `<script>window.postMessage({ type: "state", state: ${JSON.stringify(state).replace(/</g, "\\u003c")} }, "*");
      window.addEventListener("message", () => setTimeout(() => document.querySelectorAll('[data-key="mproject/brief"]').forEach((d) => { d.open = true; })));</script></body>`);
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
const file = path.join(HERE, "live-session.png");
fs.writeFileSync(file, animate(frames, frames.map((_, i) => (i === frames.length - 1 ? 3500 : 1700))));
if (process.env.KEEP) for (const i of [0, list.length - 1]) fs.copyFileSync(path.join(tmp, `${i}.png`), path.join(process.env.KEEP, `frame-${i}.png`));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
console.log(`${file}: ${frames.length} pictures, ${frames[0].width} × ${frames[0].height}, ${Math.round(fs.statSync(file).size / 1024)} KB`);
