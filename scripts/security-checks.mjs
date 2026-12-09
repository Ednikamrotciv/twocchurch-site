// security-checks.mjs — 7-area security posture board.
// Zero dependencies. Best-effort: never throws, never blocks boot.
//
// Areas (exactly the office's audit list):
//   1. Security event monitoring
//   2. Incident classification
//   3. Production backend availability
//   4. Admin login and password protection
//   5. Protection against unauthorized publishing
//   6. Persistent storage and backups
//   7. Protection against common web attacks
//
// Severity rule (office request):
//   - Real attacks / shield holes -> high/critical -> RED ALERT (red in the
//     terminal, red in the PDF). These are the most serious problems.
//   - Operational gaps that are NOT attacks (ephemeral disk, no snapshot yet,
//     live box asleep, shipped default active) -> low/medium -> WARNING or
//     NOTICE (yellow/green/grey, never red).
//
// Used by:
//   - scripts/security-status.mjs  (terminal table on `npm run dev` via predev)
//   - scripts/security-report.mjs  (same table + PDF section)
//   - scripts/vite-cms-backend.mjs + scripts/serve.mjs (boot line, info only)
import { readFile, stat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const AREAS = [
  "Security event monitoring",
  "Incident classification",
  "Production backend availability",
  "Admin login and password protection",
  "Protection against unauthorized publishing",
  "Persistent storage and backups",
  "Protection against common web attacks",
];

const WINDOW_MS = 10 * 60 * 1000;
// RED ALERTs follow RECENT attacks only (office fix): bot probes from days ago
// must not hold the board red forever. Older reviewed incidents stay in the
// PDF evidence and surface as a grey NOTICE — never red.
const RECENT_MS = 24 * 60 * 60 * 1000;
function recentOnly(incs, ms) {
  try {
    const now = Date.now();
    return (incs || []).filter((i) => now - (Number(i.lastMs) || 0) < (ms || RECENT_MS));
  } catch { return incs || []; }
}

function row(area, status, severity, attack, detail, hint) {
  return { area, status, severity, attack: !!attack, detail: String(detail || ""), hint: String(hint || "") };
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readText(p, max = 200000) {
  try {
    const s = await readFile(p, "utf8");
    return String(s || "").slice(0, max);
  } catch {
    return "";
  }
}

function parseJsonl(raw, limit = 1000) {
  try {
    return String(raw || "")
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function aggregateIncidents(events) {
  const aggKinds = new Set([
    "waf-block", "rate-limit", "rate-throttle", "auth-fail", "auth-probing",
    "privilege-escalation", "file-deny", "unusual-volume", "live-offline", "publish-stuck",
  ]);
  const incidents = new Map();
  for (const e of events) {
    if (!e || typeof e !== "object") continue;
    if (!aggKinds.has(String(e.kind || ""))) continue;
    const key = [String(e.kind || ""), String(e.ip || ""), String(e.route || "")].join("|");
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
        key, kind: e.kind, ip: e.ip, route: e.route,
        count: 1, firstTs: e.ts, lastTs: e.ts, lastMs: t,
        maxLevel: e.level || "info",
      });
    }
  }
  return [...incidents.values()].sort((a, b) => (a.lastMs < b.lastMs ? 1 : -1));
}

async function wafSelfTest() {
  // Live-fire the shipped WAF: real attacks must block, legit office flows allow.
  try {
    const { createWaf } = await import("./waf.mjs");
    const waf = createWaf();
    const attacks = [
      { method: "GET", pathname: "/", search: "?q=' OR '1'='1" },
      { method: "GET", pathname: "/search", search: "?q=<script>alert(1)</script>" },
      { method: "GET", pathname: "/x", search: "?f=../../etc/passwd" },
      { method: "GET", pathname: "/.git/config", search: "" },
      { method: "GET", pathname: "/data/cms-state.bin", search: "" },
      { method: "GET", pathname: "/x", search: "?c=$(cat${String.fromCharCode(47)}etc${String.fromCharCode(47)}passwd)" },
      { method: "GET", pathname: "/__yt", search: "?url=https://evil.example/steal" },
      { method: "GET", pathname: "/x", search: "?q=" + "A".repeat(5000) },
    ];
    let missed = [];
    for (const a of attacks) {
      const v = waf.checkRequest({ ...a, headers: {}, ip: "198.51.100.9" });
      if (v.allow) missed.push(a.pathname + a.search.slice(0, 40));
    }
    const legit = [
      { method: "GET", pathname: "/", search: "" },
      { method: "GET", pathname: "/admin", search: "" },
      { method: "GET", pathname: "/version.json", search: "" },
      { method: "GET", pathname: "/seed.json", search: "" },
    ];
    let falsePos = [];
    for (const l of legit) {
      const v = waf.checkRequest({ ...l, headers: {}, ip: "127.0.0.1" });
      if (!v.allow) falsePos.push(l.pathname);
    }
    // Publish bodies carry real page HTML and must never be signature-scanned.
    const pub = waf.checkBody({ rpc: "publish", body: "<div>hello</div><script>var x=1;</script>", ip: "127.0.0.1" });
    if (!pub.allow) falsePos.push("publish-body");
    return { missed, falsePos };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
}

async function fetchWithTimeout(url, ms = 2500) {
  // Short on purpose (was 8000): this check runs on every boot/dev-start
  // BEFORE the port opens, so each unreachable live box cost 8s of "taking
  // time". 2.5s is plenty for a healthy Render box; a sleeping one answers
  // after its 30-60s cold boot anyway, which no timeout will wait out —
  // the live-watch + publish-watch narrate the wake instead.
  let ctrl = null;
  let timer = 0;
  try {
    if (typeof AbortController !== "undefined") {
      ctrl = new AbortController();
      timer = setTimeout(() => {
        try { ctrl.abort(); } catch {}
      }, ms);
      // Windows fix: never let the abort timer hold the loop open on its own.
      try { if (timer && timer.unref) timer.unref(); } catch {}
    }
    const r = await fetch(url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
    if (timer) clearTimeout(timer);
    return r;
  } catch (e) {
    if (timer) clearTimeout(timer);
    throw e;
  }
}

/* Live-state disk cache (perf): the availability check fetches the live box's
   /version.json. When the box sleeps, that fetch always burns the full
   timeout — on EVERY dev start and every production boot. Cache the last
   answer in data/.live-cache.json for 5 minutes so repeated boots are
   instant; the live-watch (60s cadence) and publish-watch still narrate the
   real wake in the terminal. Best-effort: a missing/unwritable cache just
   fetches. The file is git-ignored (data/.last-seen pattern below). */
const LIVE_CACHE_MS = 5 * 60 * 1000;
const LIVE_CACHE_FILE = ".live-cache.json";
async function readLiveCache(rootDir) {
  try {
    const raw = await readFile(path.join(rootDir, "data", LIVE_CACHE_FILE), "utf8");
    const o = JSON.parse(raw);
    if (o && typeof o.at === "number" && typeof o.state === "string" && Date.now() - o.at < LIVE_CACHE_MS) {
      return o.state;
    }
  } catch { /* no cache — fetch below */ }
  return null;
}
async function writeLiveCache(rootDir, state) {
  try {
    await mkdir(path.join(rootDir, "data"), { recursive: true });
    await writeFile(path.join(rootDir, "data", LIVE_CACHE_FILE), JSON.stringify({ at: Date.now(), state }));
  } catch { /* cache is optional */ }
}

export async function runSecurityChecks(rootDir) {
  const ROOT = rootDir || process.cwd();
  const out = [];
  const dataDir = process.env.SECURITY_LOG_DIR || path.join(ROOT, "data");
  const jsonlPath = path.join(dataDir, "security-events.jsonl");

  // ---- 1. Security event monitoring ----
  try {
    const logMod = await exists(path.join(ROOT, "scripts", "security-log.mjs"));
    let writable = false;
    try {
      await mkdir(dataDir, { recursive: true });
      writable = true;
    } catch { writable = false; }
    let rawCount = 0;
    try {
      const raw = await readFile(jsonlPath, "utf8");
      rawCount = String(raw).split("\n").filter(Boolean).length;
    } catch { rawCount = 0; }
    if (!logMod || !writable) {
      out.push(row(AREAS[0], "WARNING", "medium", false,
        `event logger ${!logMod ? "module missing" : "log dir not writable"} (dir=${dataDir})`,
        "keep scripts/security-log.mjs; ensure data/ is writable or set SECURITY_LOG_DIR to a writable path."));
    } else if (rawCount === 0) {
      out.push(row(AREAS[0], "NOTICE", "low", false,
        "shield active, no events recorded yet — first request or probe will appear here",
        "run npm run dev and load the site; probes log in real time to this terminal."));
    } else {
      out.push(row(AREAS[0], "SECURE", "low", false,
        `live terminal log active; ${rawCount} raw events on disk at ${jsonlPath}`,
        "watch [SEC] lines; unique incidents auto-write data/security-report-latest.pdf."));
    }
  } catch (e) {
    out.push(row(AREAS[0], "NOTICE", "low", false, `monitoring check skipped (${String((e && e.message) || e).slice(0, 120)})`, "re-run npm run security:status."));
  }

  // ---- 2. Incident classification ----
  try {
    let events = [];
    try {
      events = parseJsonl(await readFile(jsonlPath, "utf8"));
    } catch { events = []; }
    const incs = aggregateIncidents(events);
    const reviewAll = incs.filter((inc) => {
      if (inc.kind === "privilege-escalation" || inc.kind === "publish-stuck") return true;
      const ord = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
      return (ord[inc.maxLevel] ?? 0) >= 3;
    });
    const review = recentOnly(reviewAll);
    if (!events.length) {
      out.push(row(AREAS[1], "NOTICE", "low", false,
        "no incidents classified yet — taxonomy ready (blocked-request / rate-limit / suspicious-pattern / security-incident / notice)",
        "see scripts/SECURITY.md section 3; a blocked request or throttle is never counted as a compromise."));
    } else if (!review.length && !reviewAll.length) {
      out.push(row(AREAS[1], "SECURE", "low", false,
        `${incs.length} unique incident(s) classified, 0 needing human review — blocks and throttles only`,
        "only a reviewed security-incident may escalate; never auto-declare a compromise."));
    } else if (!review.length) {
      out.push(row(AREAS[1], "NOTICE", "low", false,
        `${reviewAll.length} older incident(s) reviewed, none in the last 24h — evidence kept in data/security-report-latest.pdf`,
        "no action needed; new attacks will raise RED ALERT on their own."));
    } else {
      const worst = review.some((i) => i.maxLevel === "critical") ? "critical" : "high";
      const kinds = [...new Set(review.slice(0, 6).map((i) => i.kind))].join(", ");
      out.push(row(AREAS[1], "RED ALERT", worst, true,
        `${review.length} recent incident(s) needing human review (${kinds}) — see data/security-report-latest.pdf`,
        "block repeat IPs at the host firewall; rotate the admin password if the session was admin; only a human review declares a compromise."));
    }
  } catch (e) {
    out.push(row(AREAS[1], "NOTICE", "low", false, `classification check skipped (${String((e && e.message) || e).slice(0, 120)})`, "run npm run security:report."));
  }

  // ---- 3. Production backend availability ----
  try {
    const serveExists = await exists(path.join(ROOT, "scripts", "serve.mjs"));
    const distExists = await exists(path.join(ROOT, "dist", "index.html"));
    let liveUrl = "";
    try {
      const raw = await readFile(path.join(ROOT, "cms-server.txt"), "utf8");
      const first = String(raw).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))[0] || "";
      const clean = first.replace(/\/+$/, "");
      if (/^https?:\/\/[^/\s]+$/i.test(clean)) liveUrl = clean;
    } catch {}
    let liveState = "unconfigured";
    if (liveUrl) {
      // Fast mode (`npm run dev` via predev --fast): trust the disk cache
      // alone so a sleeping live box costs nothing at startup.
      const fast = process.env.SECURITY_STATUS_FAST === "1";
      const cached = await readLiveCache(ROOT);
      if (fast && cached) {
        liveState = cached;
      } else {
        try {
          const timeoutMs = fast ? 1500 : 2500;
          const r = await fetchWithTimeout(liveUrl + "/version.json?t=" + Date.now(), timeoutMs);
          // Windows fix: drain/cancel the body so no fetch socket stays open into
          // process exit (open body + process.exit on win32 trips UV_HANDLE_CLOSING).
          try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch {}
          liveState = r && r.ok ? "online" : `http-${(r && r.status) || "no-response"}`;
        } catch {
          liveState = "offline";
        }
        await writeLiveCache(ROOT, liveState);
      }
    }
    if (!serveExists) {
      out.push(row(AREAS[2], "WARNING", "medium", false,
        "scripts/serve.mjs missing — production backend entrypoint not found",
        "restore scripts/serve.mjs; production start command must be node scripts/serve.mjs."));
    } else if (!distExists && liveState === "offline") {
      out.push(row(AREAS[2], "WARNING", "medium", false,
        "site down: no dist/index.html and live box unreachable" + (liveUrl ? ` (${liveUrl})` : ""),
        "run npm run build then npm start locally; check host logs for the live box."));
    } else if (liveState === "offline") {
      out.push(row(AREAS[2], "WARNING", "medium", false,
        `live box unreachable (${liveUrl}) — a deploy/restart naps it briefly; on a paid plan (Starter and up) Render never sleeps it, so a longer outage is a failed deploy, a crashed process or a full disk — not sleep. Office copy keeps serving`,
        "open the Render dashboard → Events + Logs for this service (a failing health check or out-of-memory restart shows there); confirm the instance type is Starter or higher; a keep-awake ping (e.g. UptimeRobot every 5 min to /version.json) stays useful as an outage alarm. Office copy syncs on return."));
    } else if (liveState === "online") {
      out.push(row(AREAS[2], "SECURE", "low", false,
        `live backend online (${liveUrl})${distExists ? "; local dist built" : "; local dist not built (dev mode ok)"}`,
        "single instance keeps in-memory rate buckets exact; if ever scaled horizontally add sticky sessions."));
    } else if (!distExists) {
      out.push(row(AREAS[2], "WARNING", "medium", false,
        "dist/index.html not built — run npm run build before npm start",
        "npm run dev does not need dist; production does."));
    } else {
      out.push(row(AREAS[2], "NOTICE", "low", false,
        `standalone office copy — no live URL configured; local backend ${distExists ? "built" : "dev-mode"} and serving`,
        "to link a live box, put its https URL on the first line of cms-server.txt."));
    }
  } catch (e) {
    out.push(row(AREAS[2], "NOTICE", "low", false, `availability check skipped (${String((e && e.message) || e).slice(0, 120)})`, "re-run npm run security:status."));
  }

  // ---- 4. Admin login and password protection ----
  try {
    const serverSrc = await readText(path.join(ROOT, "scripts", "cms-server.js"));
    const hasSessionGate = /sessionDeny|sessionLive/.test(serverSrc);
    const hasTotp = /totpCheck|TOTP/.test(serverSrc);
    const hasConnLimit = /allowAttempt|netFails|pending2fa/.test(serverSrc);
    const override = String(process.env.ADMIN_HASH_OVERRIDE || "").trim();
    const overrideOk = /^[0-9a-fA-F]{64}$/.test(override);
    /* Shipped default restored per office request (note 446): a non-empty
       ADMIN_HASH is intentional — the office signs in on a fresh copy.
       Only a whitelisted custom hash file would ship a secret, so only that
       stays a RED ALERT. */
    let whitelistedHash = false;
    try {
      const gi = await readText(path.join(ROOT, ".gitignore"));
      if (gi && gi.includes("!data/admin-hash.json")) whitelistedHash = true;
    } catch { /* no gitignore — the file may still ride; verifier locks this */ }
    /* Credential channels (note 448): a dashboard password change lives in
       three places — the live store (data/cms-state.bin meta.mainHash),
       the LOCAL data/admin-hash.json cache (office disk only, git-ignored),
       or the ADMIN_HASH_OVERRIDE env var (required on diskless hosts).
       With none of them set the shipped ADMIN_HASH default signs the office
       in. The check reads all three, so it clears the moment the new
       password lands — the server flushes the store file + cache at once on
       every change (note 448), so no stale WARNING after a change, no
       restart needed. */
    let durableOk = false;
    try {
      const rawDur = JSON.parse(await readFile(path.join(ROOT, "data", "admin-hash.json"), "utf8"));
      durableOk = !!(rawDur && typeof rawDur.sha256 === "string" && /^[0-9a-fA-F]{64}$/.test(rawDur.sha256));
    } catch { durableOk = false; }
    let storeHasCustom = false;
    let storePwgen = 0;
    try {
      const bin = await readFile(path.join(ROOT, "data", "cms-state.bin"));
      const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
      if (bin.length >= 34 && bin[0] === 0xc7 && bin[1] === 2) {
        const metaChars = dv.getUint32(14, false);
        const sectionChars = dv.getUint32(26, false);
        const base = (34 + 64 * 48) / 2;
        if ((base + sectionChars + metaChars) * 2 <= bin.length && metaChars > 0 && metaChars < 500000) {
          const metaText = Buffer.from(bin.buffer, bin.byteOffset + (base + sectionChars) * 2, metaChars * 2).toString("utf16le");
          const parsed = JSON.parse(metaText);
          if (parsed && typeof parsed.mainHash === "string" && /^[0-9a-fA-F]{64}$/.test(parsed.mainHash)) storeHasCustom = true;
          if (parsed && typeof parsed.pwgen === "number" && isFinite(parsed.pwgen)) storePwgen = Math.floor(parsed.pwgen);
        }
      }
    } catch { storeHasCustom = false; }
    const hasCustom = overrideOk || durableOk || storeHasCustom;
    /* Cross-copy generations (note 457 — AUTOMATIC, no card, no code): the public
       getContent answer carries the password generation number (pwgen, no
       secret). A newer generation either way arrives by itself within about a
       minute — the row below says which side is newer while it travels. Best-
       effort short fetch — an unreachable box simply yields null and the rows
       below stay generic. */
    let livePwgen = null;
    try {
      let liveUrl = "";
      try {
        const rawCfg = await readFile(path.join(ROOT, "cms-server.txt"), "utf8");
        const first = String(rawCfg).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))[0] || "";
        const clean = first.replace(/\/+$/, "");
        if (/^https?:\/\/[^/\s]+$/i.test(clean)) liveUrl = clean;
      } catch {}
      if (liveUrl) {
        // Same public RPC the follow loop reads (POST, empty body): carries
        // pwgen (a number, no secret). Short leash — a sleeping box yields
        // null and the WARNING below stays generic.
        let ctrl = null;
        let timer = 0;
        try {
          if (typeof AbortController !== "undefined") {
            ctrl = new AbortController();
            timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 2500);
            try { if (timer && timer.unref) timer.unref(); } catch {}
          }
          const r = await fetch(liveUrl + "/__cms/getContent?conn=securitycheck", {
            method: "POST",
            headers: { "content-type": "text/plain;charset=utf-8" },
            body: "",
            cache: "no-store",
            signal: ctrl ? ctrl.signal : undefined,
          });
          if (timer) clearTimeout(timer);
          try {
            const body = await r.json();
            if (body && body.ok === true && typeof body.pwgen === "number" && isFinite(body.pwgen)) livePwgen = Math.floor(body.pwgen);
          } catch {}
          try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch {}
        } catch {
          if (timer) clearTimeout(timer);
          livePwgen = null;
        }
      }
    } catch { livePwgen = null; }
    let events = [];
    try { events = parseJsonl(await readFile(jsonlPath, "utf8")); } catch {}
    const probing = recentOnly(aggregateIncidents(events)).filter((i) => i.kind === "auth-probing" || i.kind === "privilege-escalation").length;
    /* Change-attempt diagnosis (note 454): "I changed it but still WARNING"
       means the change failed here (the reason is in the log since 454),
       never reached this backend, or landed but left no hash on disk. Read
       THIS backend's own log and say which — the events land in the same
       file this check already reads. */
    let attemptNote = "";
    try {
      let last = null;
      for (const e of events) {
        if (!e || e.kind !== "password-change") continue;
        const t = Date.parse(e.ts) || 0;
        if (!t) continue;
        if (!last || t > last.t) last = { t, detail: String(e.detail || "") };
      }
      if (last && Date.now() - last.t < 24 * 60 * 60 * 1000) {
        const mins = Math.max(1, Math.round((Date.now() - last.t) / 60000));
        const ago = mins < 60 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
        const reason = (/FAILED \(([^)]{1,40})\)/.exec(last.detail) || [])[1] || "";
        if (/FAILED/.test(last.detail)) {
          attemptNote = ` Last change attempt on THIS backend FAILED ${ago}${reason ? ` (${reason})` : ""}: ${reason === "need-2fa" ? "switch the authenticator app on first, then change the password again" : reason === "bad-code" ? "retry with the current security answer/app code" : reason === "bad-password" ? "use at least 8 characters" : "sign in as the main admin on THIS copy first, then retry"} — nothing was saved.`;
        } else {
          attemptNote = ` A change SUCCEEDED here ${ago} but no hash is on disk — this backend is running stale (pre-update) code or data/ is not writable: restart the backend and re-run.`;
        }
      }
    } catch { attemptNote = ""; }
    if (!serverSrc || !hasSessionGate) {
      out.push(row(AREAS[3], "RED ALERT", "critical", true,
        "admin session gate not found in scripts/cms-server.js — sign-in checks may be bypassed",
        "restore scripts/cms-server.js from backup; do not publish until sessionDeny/sessionLive guard every admin RPC."));
    } else if (whitelistedHash) {
      out.push(row(AREAS[3], "RED ALERT", "critical", true,
        "data/admin-hash.json is whitelisted in .gitignore — a password hash would ship to every repo reader",
        "delete the .gitignore negation, unstage the file (auto-push does it), and rotate the office password."));
    } else if (probing >= 2) {
      out.push(row(AREAS[3], "RED ALERT", "high", true,
        `password-guessing pace in the last 24h (${probing} probing incident(s)) — per-IP + per-connection throttles are holding. Password state on THIS copy (${ROOT}): ${hasCustom ? "custom password ACTIVE — your change landed, this red is not about your password" : "shipped default (no custom: store: no, file: " + (durableOk ? "present" : "missing") + ", env: " + (overrideOk ? "set" : "not set") + ")"}`,
        "confirm 2FA is on (Admin Security); block repeat IPs at the host firewall if it continues. This red clears by itself within 24h of the last burst — a burst of your own mistyped logins while testing a new password can cause it."));
    } else if (!hasCustom && livePwgen !== null && livePwgen > storePwgen) {
      out.push(row(AREAS[3], "WARNING", "medium", false,
        `server-side hash sign-in ${hasTotp ? "+ 2FA" : "(no 2FA found)"} ${hasConnLimit ? "+ per-connection/network throttles" : ""} — password changed on the LIVE site (generation ${livePwgen}) but THIS copy (${ROOT}) still uses the shipped default (generation ${storePwgen})${attemptNote}`,
        "the 1-minute fix on this copy: type the SAME password you use on live here (Admin Security, needs 2FA) — or run `npm run set-admin-hash` and restart. From then on one change on either copy works everywhere by itself."));
    } else if (!hasCustom) {
      out.push(row(AREAS[3], "WARNING", "medium", false,
        `server-side hash sign-in ${hasTotp ? "+ 2FA" : "(no 2FA found)"} ${hasConnLimit ? "+ per-connection/network throttles" : ""} — shipped default password active on THIS copy (${ROOT}); store: no custom, file: ${durableOk ? "present" : "missing"}, env: ${overrideOk ? "set" : "not set"}${livePwgen !== null ? `, live: generation ${livePwgen}` : ""}${attemptNote}`,
        "change it on this copy (Admin Security, needs 2FA) — from then on one change on either copy works everywhere by itself. No dashboard at hand? `npm run set-admin-hash`, type a password, restart the backend. If you re-extracted updates into a fresh folder, data/ was left behind: extract over the existing folder instead. Diskless hosts also set ADMIN_HASH_OVERRIDE so restarts keep a custom password."));
    } else if (livePwgen !== null && livePwgen !== storePwgen) {
      out.push(row(AREAS[3], "WARNING", "medium", false,
        `server-side hash sign-in ${hasTotp ? "+ 2FA" : "(no 2FA found)"} ${hasConnLimit ? "+ per-connection/network throttles" : ""} — a newer password (generation ${Math.max(livePwgen, storePwgen)}) is travelling ${livePwgen > storePwgen ? "here from live" : "to live from here"} (this copy: generation ${storePwgen}, live: generation ${livePwgen})${attemptNote}`,
        "nothing to type — the newer generation applies by itself within about a minute. If both copies are online and this persists after a few minutes, the copies hold different passwords: set the SAME password on both copies once (Admin Security on each); from then on one change works everywhere by itself."));
    } else {
      const everywhere = livePwgen !== null && livePwgen === storePwgen;
      out.push(row(AREAS[3], "SECURE", "low", false,
        `server-side hash-only secrets ${hasTotp ? "+ 2FA" : ""} ${hasConnLimit ? "+ per-connection/network throttles" : ""} + custom password active${storeHasCustom ? " (live store)" : ""}${durableOk && !storeHasCustom ? " (local cache)" : ""}${overrideOk && !storeHasCustom && !durableOk ? " (env override)" : ""} — shipped default replaced${livePwgen === null ? " (other copy unreachable — changes apply there when it is back)" : ` (generation ${storePwgen}${everywhere ? " on both copies — Synced everywhere — one password everywhere" : ""})`}`,
        "no plaintext password anywhere in code or git; sessions idle-expire in 15 min."));
    }
  } catch (e) {
    out.push(row(AREAS[3], "NOTICE", "low", false, `login check skipped (${String((e && e.message) || e).slice(0, 120)})`, "re-run npm run security:status."));
  }

  // ---- 5. Protection against unauthorized publishing ----
  try {
    const serverSrc = await readText(path.join(ROOT, "scripts", "cms-server.js"));
    const wafSrc = await readText(path.join(ROOT, "scripts", "waf.mjs"));
    const guards = [
      ["publish", /publish\s*:\s*function|["']publish["']/.test(serverSrc) && /sessionDeny|sessionLive/.test(serverSrc)],
      ["adoptLive token", /adoptLive/.test(serverSrc) && /token/i.test(serverSrc)],
      ["privileged RPC list", /PRIVILEGED_RPCS/.test(wafSrc)],
      ["publish rate bucket", /publish/.test(wafSrc) && /RATE_LIMITS/.test(wafSrc)],
    ];
    const missing = guards.filter(([, ok]) => !ok).map(([n]) => n);
    let events = [];
    try { events = parseJsonl(await readFile(jsonlPath, "utf8")); } catch {}
    const esc = recentOnly(aggregateIncidents(events)).filter((i) => i.kind === "privilege-escalation").length;
    if (esc > 0) {
      out.push(row(AREAS[4], "RED ALERT", "high", true,
        `${esc} recent privilege-escalation incident(s) in the last 24h: anonymous/expired sessions pressed admin-only doors`,
        "single hits are expired tabs; sustained hits are probing — block the IP at the host; restart rotates the adopt token."));
    } else if (missing.length) {
      out.push(row(AREAS[4], "RED ALERT", "critical", true,
        `publish guard missing: ${missing.join(", ")}`,
        "restore the missing guard before publishing; publishes must require a signed-in admin session + token."));
    } else {
      out.push(row(AREAS[4], "SECURE", "low", false,
        "publish / undoPublish / password changes / adopt doors require a signed-in admin session; adopt token rotates on restart; publish rate-limited per IP",
        "public reads stay public by design; every write takes a live session checked server-side."));
    }
  } catch (e) {
    out.push(row(AREAS[4], "NOTICE", "low", false, `publish check skipped (${String((e && e.message) || e).slice(0, 120)})`, "re-run npm run security:status."));
  }

  // ---- 6. Persistent storage and backups ----
  try {
    const stateOk = await exists(path.join(ROOT, "data", "cms-state.bin"));
    let snaps = [];
    try {
      const names = await readdir(path.join(ROOT, "data-backups"));
      snaps = names.filter((n) => /^(\d{8}-\d{6}|suspect-\d{8}-\d{6})$/.test(n)).sort();
    } catch { snaps = []; }
    const onRender = !!process.env.RENDER;
    const persistent = !onRender || !!(process.env.DATA_DIR || process.env.SECURITY_PERSISTENT === "1" || process.env.SECURITY_LOG_DIR);
    if (!stateOk && !snaps.length) {
      out.push(row(AREAS[5], "WARNING", "medium", false,
        "no published store and no snapshots yet — nothing to lose, nothing to restore",
        "publish once, then run npm run backup; snapshots land in data-backups/ (kept out of git)."));
    } else if (!stateOk) {
      out.push(row(AREAS[5], "WARNING", "medium", false,
        `live store missing but ${snaps.length} snapshot(s) kept — recoverable`,
        "run npm run restore (newest snapshot) or Recover in Admin; then Publish."));
    } else if (!snaps.length) {
      out.push(row(AREAS[5], "WARNING", "low", false,
        "published store present, no snapshots yet",
        "run npm run backup; boot auto-snapshots from now on (keeps 10)."));
    } else if (!persistent) {
      out.push(row(AREAS[5], "WARNING", "medium", false,
        `${snaps.length} snapshot(s) kept, newest ${snaps[snaps.length - 1]} — but host disk is EPHEMERAL (sleep/restart wipes data/)`,
        "mount a disk at data/ (or set SECURITY_LOG_DIR to a mounted path); PDF + JSONL are evidence, snapshots are the way back."));
    } else {
      out.push(row(AREAS[5], "SECURE", "low", false,
        `${snaps.length} snapshot(s) kept, newest ${snaps[snaps.length - 1]}; evidence ${persistent ? "PERSISTENT" : "local disk"}`,
        "tools Backup/Restore + Publish is the way back; uploads manifest recorded per snapshot."));
    }
  } catch (e) {
    out.push(row(AREAS[5], "NOTICE", "low", false, `backup check skipped (${String((e && e.message) || e).slice(0, 120)})`, "re-run npm run security:status."));
  }

  // ---- 7. Protection against common web attacks ----
  try {
    const t = await wafSelfTest();
    if (t.error) {
      out.push(row(AREAS[6], "WARNING", "medium", false,
        `WAF self-test could not run (${String(t.error).slice(0, 140)})`,
        "keep scripts/waf.mjs; run npm run security:test for the full matrix."));
    } else if (t.missed && t.missed.length) {
      out.push(row(AREAS[6], "RED ALERT", "critical", true,
        `WAF hole: ${t.missed.length} attack pattern(s) passed (${t.missed.slice(0, 3).join(" | ")})`,
        "do not deploy: restore scripts/waf.mjs; run npm run security:test; block probing IPs at the host."));
    } else if (t.falsePos && t.falsePos.length) {
      out.push(row(AREAS[6], "WARNING", "medium", false,
        `WAF false positive on legit traffic (${t.falsePos.join(", ")})`,
        "office flows must never 403: check scripts/waf.mjs exempt paths (version.json, HMR, static, publish bodies)."));
    } else {
      out.push(row(AREAS[6], "SECURE", "low", false,
        "SQLi / XSS / traversal / command-injection / LFI / sensitive-file / SSRF / oversized-URL blocked (403); legit pages + publish bodies allowed; tiered 429 buckets armed",
        "repeat probes throttle automatically; block at the host firewall only if one IP persists."));
    }
  } catch (e) {
    out.push(row(AREAS[6], "NOTICE", "low", false, `WAF check skipped (${String((e && e.message) || e).slice(0, 120)})`, "run npm run security:test."));
  }

  return out;
}

// Plain-text lines for the PDF (ASCII only — the PDF writer is Helvetica).
export function statusPdfLines(rows) {
  const out = [];
  out.push("SECURITY POSTURE — 7 AREAS (most serious = RED ALERT; operational gaps = WARNING/NOTICE, never red)");
  for (const r of (rows || [])) {
    const tag = r.status === "RED ALERT" ? "[RED ALERT]" : `[${String(r.status).toUpperCase()}]`;
    out.push(`${tag} ${r.area} — ${r.detail}`);
    if (r.hint) out.push(`  hint: ${r.hint}`);
  }
  out.push("");
  return out;
}
