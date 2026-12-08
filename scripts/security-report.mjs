// security-report.mjs — `npm run security:report`
// Prints the recent security log to the terminal and (re)writes the PDF.
// Counts UNIQUE incidents (repeats from one source+endpoint inside 10 min
// count once) — raw request totals are shown beside them, never as "breaches".
// A blocked request or a throttle is NOT a breach; only reviewed
// security-incidents may escalate (see scripts/SECURITY.md taxonomy).
// Zero dependencies. Reads data/security-events.jsonl (best effort).
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { buildPdfBuffer, classifyEvent, aggregateKey } from "./security-log.mjs";

const ROOT = process.cwd();
const base = process.env.SECURITY_LOG_DIR || path.join(ROOT, "data");
const jsonl = path.join(base, "security-events.jsonl");

let events = [];
try {
  const raw = await readFile(jsonl, "utf8");
  events = raw
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .slice(-1000);
} catch {
  events = [];
}

// Rebuild incidents from the raw log (same 10-min source+endpoint rule as the
// live logger), so the report reflects backend reality, not browser state.
const WINDOW_MS = 10 * 60 * 1000;
const incidents = new Map();
for (const e of events) {
  if (!e || typeof e !== "object") continue;
  if (!e.class) e.class = classifyEvent(e);
  const aggKinds = new Set(["waf-block", "rate-limit", "rate-throttle", "auth-fail", "auth-probing", "privilege-escalation", "file-deny", "unusual-volume", "live-offline", "publish-stuck"]);
  if (!aggKinds.has(String(e.kind || ""))) continue;
  const key = aggregateKey(e);
  const t = Date.parse(e.ts) || 0;
  const inc = incidents.get(key);
  if (inc && t - inc.lastMs < WINDOW_MS) {
    inc.count += 1;
    inc.lastTs = e.ts;
    inc.lastMs = t;
    const ord = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
    if ((ord[e.level] ?? 0) > (ord[inc.maxLevel] ?? 0)) inc.maxLevel = e.level;
  } else {
    incidents.set(key, {
      key,
      kind: e.kind,
      class: e.class,
      ip: e.ip,
      route: e.route,
      category: e.category || "",
      count: 1,
      firstTs: e.ts,
      lastTs: e.ts,
      lastMs: t,
      maxLevel: e.level,
      sample: String(e.detail || "").slice(0, 220),
      hint: String(e.hint || "").slice(0, 220),
    });
  }
}
const liveOnlineAfter = new Map();
for (const e of events) {
  if (e && e.kind === "live-online") {
    const t = Date.parse(e.ts) || 0;
    const r = String(e.route || "");
    if (!liveOnlineAfter.has(r) || t > liveOnlineAfter.get(r)) liveOnlineAfter.set(r, t);
  }
}
for (const inc of incidents.values()) {
  if (inc.kind === "live-offline") {
    const ord = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
    if ((ord[inc.maxLevel] ?? 0) > 1) inc.maxLevel = "low";
    const back = liveOnlineAfter.get(String(inc.route || ""));
    if (back && back > inc.lastMs) {
      inc.resolved = true;
      inc.sample = String(inc.sample || "") + " — resolved: live back online afterwards";
    }
  }
}
const list = [...incidents.values()].sort((a, b) => (a.lastMs < b.lastMs ? 1 : -1));
const review = list.filter((inc) => {
  if (inc.class === "security-incident") return true;
  const ord = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
  return (ord[inc.maxLevel] ?? 0) >= 3 && inc.class === "blocked-request";
});

const byClass = {};
for (const inc of list) byClass[inc.class || "notice"] = (byClass[inc.class || "notice"] || 0) + 1;

const onRender = !!process.env.RENDER;
const persistent = !onRender || !!(process.env.DATA_DIR || process.env.SECURITY_PERSISTENT === "1" || process.env.SECURITY_LOG_DIR);
// 7-area posture board (same checks as `npm run dev` predev + PDF section).
let statusRows = [];
try {
  const { runSecurityChecks } = await import("./security-checks.mjs");
  statusRows = await runSecurityChecks(ROOT);
} catch { statusRows = []; }
{
  const RED_BG = "\x1b[41m\x1b[37m";
  const YELLOW = "\x1b[33m";
  const GREEN = "\x1b[32m";
  const GREY = "\x1b[90m";
  const RESET = "\x1b[0m";
  const useColor = !process.env.NO_COLOR;
  const col = (r) => !useColor ? "" : r.status === "RED ALERT" ? RED_BG : r.status === "WARNING" ? YELLOW : r.status === "SECURE" ? GREEN : GREY;
  const pad = (s, n) => { s = String(s); return s.length >= n ? s.slice(0, n) : s + " ".repeat(n - s.length); };
  console.log("==============================================================");
  console.log(" SECURITY POSTURE — 7 areas (*** RED ALERT = attack / shield hole;");
  console.log(" WARNING / NOTICE = operational gap, NOT an attack — low/medium)");
  console.log("==============================================================");
  for (const r of statusRows) {
    const c = col(r);
    console.log(` ${pad(r.area, 42)} | ${c}${pad(r.status, 12)}${useColor ? RESET : ""}${r.status === "RED ALERT" ? "  <-- RED ALERT" : ""}`);
    console.log(`   ${String(r.detail).slice(0, 220)}`);
  }
  const reds = statusRows.filter((r) => r.status === "RED ALERT");
  if (reds.length) console.log(`${useColor ? RED_BG : ""} ${reds.length} RED ALERT(s): ${reds.map((r) => r.area).join("; ")} ${useColor ? RESET : ""}`);
  else console.log(" No RED ALERTs — only low/medium operational notes (not attacks).");
}
console.log(`security report: ${events.length} raw events, ${list.length} unique incidents, ${review.length} incident(s) needing review`);
console.log(`by class: ${Object.entries(byClass).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`);
console.log(`evidence persistence: ${persistent ? "PERSISTENT" : "EPHEMERAL — mount a disk at data/ (or set SECURITY_LOG_DIR) to keep evidence across Render sleeps/restarts"}`);
for (const inc of list.slice(0, 50)) {
  console.log(`[${inc.lastTs}][${String(inc.maxLevel).toUpperCase()}][${inc.ip}][${inc.route}] ${inc.kind} x${inc.count} (${inc.class}) — ${inc.sample}`);
}
try {
  await mkdir(base, { recursive: true });
  const persistNote = persistent ? "PERSISTENT — evidence survives restarts" : "EPHEMERAL — mount a disk at data/ (or set SECURITY_LOG_DIR) to keep evidence";
  const buf = buildPdfBuffer(events.slice(-300), review.length, list.slice(-120), statusRows, persistNote);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const p1 = path.join(base, `security-report-${stamp}.pdf`);
  const p2 = path.join(base, "security-report-latest.pdf");
  await writeFile(p1, buf);
  await writeFile(p2, buf);
  console.log(`PDF written: ${p1}`);
  console.log(`latest copy:  ${p2}`);
  if (!review.length) console.log("no incidents needing review — nothing to escalate.");
  else console.log(`${review.length} incident(s) needing review — see above; only a human review can declare a compromise.`);
} catch (err) {
  console.error("PDF write failed:", err?.message || err);
  // Windows fix: use exitCode (graceful drain) instead of force-exit with open handles.
  process.exitCode = 1;
}
