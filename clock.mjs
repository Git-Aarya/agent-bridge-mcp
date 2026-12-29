// The local time of this PC. Windows can know a newer rule than the one built into Node and the editor:
// British Columbia stopped changing its clocks in 2026, and both showed every time there an hour early.
import { execFileSync } from "node:child_process";
import path from "node:path";

const READ_AGAIN_MS = 3_600_000;
let known = { at: 0, minutes: null };

// Out of the answer of reg.exe: a signed number, written in hexadecimal
export function parseWindowsOffset(text) {
  const hex = /ActiveTimeBias\s+REG_DWORD\s+0x([0-9a-f]{1,8})\b/i.exec(String(text || ""))?.[1];
  return hex ? parseInt(hex, 16) | 0 : null;
}

// Minutes from local time to UTC, the same meaning as Date.getTimezoneOffset()
export function timezoneOffset(now = Date.now()) {
  const builtIn = new Date(now).getTimezoneOffset();
  if (process.platform !== "win32") return builtIn;
  if (now - known.at > READ_AGAIN_MS) {
    known = { at: now, minutes: null };
    try {
      const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const key = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\TimeZoneInformation";
      known.minutes = parseWindowsOffset(
        execFileSync(reg, ["query", key, "/v", "ActiveTimeBias"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        })
      );
    } catch {
      // The time built into Node has to do
    }
  }
  return known.minutes ?? builtIn;
}

export function clockTime(iso, now = Date.now()) {
  const shift = (new Date(now).getTimezoneOffset() - timezoneOffset(now)) * 60_000;
  return new Date(Date.parse(iso) + shift).toLocaleTimeString();
}
