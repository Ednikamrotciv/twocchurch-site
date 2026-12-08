// security-status.mjs — `npm run security:status` and the `predev` hook.
// Prints the 7-area security posture table to the terminal on every
// `npm run dev` (via the `predev` script — `dev` itself stays `vite`),
// saves data/security-status.json, and refreshes data/security-report-latest.pdf
// so the PDF carries the same board. Zero dependencies. Never fails the boot:
// exits 0 even when checks find RED ALERTs (alerts are reported, not thrown).
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { runSecurityChecks } from "./security-checks.mjs";
import { buildPdfBuffer as _buildPdfBuffer, classifyEvent as _classifyEvent, aggregateKey as _aggregateKey } from "./security-log.mjs";

const RED_BG = "\x1b[41m\x1b[37m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const GREY = "\x1b[90m";
const RESET = "\x1b[0m";

function colorFor(r) {
  // Strict rule: only RED ALERT is ever red (attacks / shield holes).
  // WARNING is always yellow, SECURE green, NOTICE grey — non-attacks stay low/medium, never red.
  if (r.status === "RED ALERT") return RED_BG;
  if (r.status === "WARNING") return YELLOW;
  if (r.status === "SECURE") return GREEN;
  return GREY;
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length);
}

export function printStatusTable(rows) {
  const useColor = !process.env.NO_COLOR;
  const line = (s, c) => console.log(useColor && c ? c + s + RESET : s);
  line("==============================================================");
  line(" SECURITY POSTURE — 7 areas (terminal + PDF)");
  line(" *** RED ALERT = active attack / shield hole (most serious).");
  line("     WARNING / NOTICE = operational gap, NOT an attack (low/medium).");
  line("==============================================================");
  line(` ${pad("Area", 42)} | Status`);
  line(` ${"-".repeat(42)}-+-${"-".repeat(24)}`);
  for (const r of rows) {
    const c = colorFor(r);
    const mark = r.status === "RED ALERT" ? "  <-- RED ALERT" : "";
    const cell = useColor ? c + pad(r.status, 12) + RESET : pad(r.status, 12);
    console.log(` ${pad(r.area, 42)} | ${cell}${mark}`);
    console.log(`   ${String(r.detail).slice(0, 220)}`);
    if (r.hint) console.log(`   Hint: ${String(r.hint).slice(0, 220)}`);
  }
  line("--------------------------------------------------------------");
  const reds = rows.filter((r) => r.status === "RED ALERT");
  if (!reds.length) line(" No RED ALERTs — only low/medium operational notes (not attacks).", GREEN);
  else line(` ${reds.length} RED ALERT(s): ${reds.map((r) => r.area).join("; ")}`, RED_BG);
  line(" Full incident evidence: data/security-report-latest.pdf + data/security-events.jsonl");
}

try {
  const ROOT = process.cwd();
  // --fast (used by `predev`, i.e. every `npm run dev`): short live timeout
  // and no PDF rebuild, so the dev server starts at once. The full check
  // (real fetch + PDF) still runs on `npm run security:status` and on both
  // server boots, and the live-watch narrates the wake either way.
  const fast = process.argv.includes("--fast");
  if (fast) process.env.SECURITY_STATUS_FAST = "1";
  const rows = await runSecurityChecks(ROOT);
  printStatusTable(rows);
  // Machine-readable copy for the admin UI / PDF pipeline (best effort).
  try {
    const dir = process.env.SECURITY_LOG_DIR || path.join(ROOT, "data");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "security-status.json"), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
  } catch {}
  // Refresh the PDF so it carries the same board (best effort — never blocks dev).
  // Runs in --fast mode too: the rebuild is one log read + one buffer build +
  // one write (milliseconds) — the slow part was never the PDF, it was the live
  // re-check, and fast mode already answers that from the 5-minute cache. So
  // every `npm run dev` leaves a fresh data/security-report-latest.pdf behind,
  // like before; run `npm run security:report` for the full live re-check.
  {
  try {
    const { buildPdfBuffer } = await import("./security-log.mjs");
    const base = process.env.SECURITY_LOG_DIR || path.join(ROOT, "data");
    let events = [];
    try {
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(path.join(base, "security-events.jsonl"), "utf8");
      events = String(raw).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).slice(-300);
    } catch {}
    const _aggKinds = new Set(["waf-block", "rate-limit", "rate-throttle", "auth-fail", "auth-probing", "privilege-escalation", "file-deny", "unusual-volume", "live-offline", "publish-stuck"]);
    const _inc = new Map();
    const _WIN = 10 * 60 * 1000;
    for (const _e of events) {
      if (!_e || typeof _e !== "object") continue;
      if (!_e.class) { try { _e.class = _classifyEvent(_e); } catch {} }
      if (!_aggKinds.has(String(_e.kind || ""))) continue;
      const _k = _aggregateKey(_e);
      const _t = Date.parse(_e.ts) || 0;
      const _ex = _inc.get(_k);
      if (_ex && _t - _ex.lastMs < _WIN) { _ex.count += 1; _ex.lastTs = _e.ts; _ex.lastMs = _t; }
      else _inc.set(_k, { key: _k, kind: _e.kind, class: _e.class || "notice", ip: _e.ip, route: _e.route, count: 1, firstTs: _e.ts, lastTs: _e.ts, lastMs: _t, maxLevel: _e.level, sample: String(_e.detail || "").slice(0, 220), hint: String(_e.hint || "").slice(0, 220) });
    }
    const liveOnlineAfter = new Map();
    for (const _e of events) {
      if (_e && _e.kind === "live-online") {
        const _t = Date.parse(_e.ts) || 0;
        const _r = String(_e.route || "");
        if (!liveOnlineAfter.has(_r) || _t > liveOnlineAfter.get(_r)) liveOnlineAfter.set(_r, _t);
      }
    }
    for (const _v of _inc.values()) {
      if (_v.kind === "live-offline") {
        const _ord = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
        if ((_ord[_v.maxLevel] ?? 0) > 1) _v.maxLevel = "low";
        const _back = liveOnlineAfter.get(String(_v.route || ""));
        if (_back && _back > _v.lastMs) {
          _v.sample = String(_v.sample || "") + " — resolved: live back online afterwards";
        }
      }
    }
    const uniqueIncidentList = [..._inc.values()].sort((a, b) => (a.lastMs < b.lastMs ? 1 : -1));
    const _needsReview = uniqueIncidentList.filter((i) => i.class === "security-incident" || ((({ info: 0, low: 1, medium: 2, high: 3, critical: 4 })[i.maxLevel] ?? 0) >= 3 && i.class === "blocked-request")).length;
    const _onRender = !!process.env.RENDER;
    const _persist = (!_onRender || process.env.DATA_DIR || process.env.SECURITY_PERSISTENT === "1" || process.env.SECURITY_LOG_DIR)
      ? "PERSISTENT — evidence survives restarts"
      : "EPHEMERAL — mount a disk at data/ (or set SECURITY_LOG_DIR) to keep evidence";
    const buf = _buildPdfBuffer(events, _needsReview, uniqueIncidentList.slice(-120), rows, _persist);
    await mkdir(base, { recursive: true });
    await writeFile(path.join(base, "security-report-latest.pdf"), buf);
    console.log("PDF refreshed: data/security-report-latest.pdf (7-area board inside)");
  } catch (e) {
    console.log(`PDF refresh skipped (${String((e && e.message) || e).slice(0, 120)}) — run npm run security:report.`);
  }
  }
  if (fast) console.log("(fast checks — PDF refreshed from the 5-minute cache; run npm run security:report for a full live re-check)");
  // Windows fix: never force-exit with open fetch/socket handles (win32 libuv
  // UV_HANDLE_CLOSING assertion). Let the loop drain naturally instead.
  process.exitCode = 0;
} catch (e) {
  try { console.log(`security-status: checks skipped (${String((e && e.message) || e).slice(0, 160)})`); } catch {}
  process.exitCode = 0;
}
