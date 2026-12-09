import vm from "node:vm";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { recordSeen } from "./backup-data.mjs";
import { notePublished, notePublishFast } from "./auto-push.mjs";
import { DEFAULT_LIVE_ORIGIN, pickLiveOrigin, shouldAdoptLive, adoptPatch, referencedUploads, BACKFILL_MAX_BYTES } from "./live-follow.mjs";
import { openInstantPush } from "./instant-push.mjs";
import { parseFeedSpec, peekFeedSeed } from "./feed-spec.mjs";

const STATE_SIZE = 8 * 1024 * 1024;

function hashText(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0xdead;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}

export { hashText };
/* Surgically forget the publish log inside a content-server state image while
   keeping every published section, the revision and the admin roster. True
   when the image was valid (even when there was no history to forget). */
function clearPublishLog(state, scriptSrc) {
  try {
    const gen = /var LOG_GEN\s*=\s*(\d+)/.exec(String(scriptSrc));
    const stamp = gen ? Number(gen[1]) : 2;
    const headerLen = 34 + 64 * 48;
    if (state.length < headerLen) return false;
    const dv = new DataView(state.buffer, state.byteOffset, state.byteLength);
    if (state[0] !== 0xc7 || state[1] !== 2) return true;
    const metaChars = dv.getUint32(14, false);
    const sectionChars = dv.getUint32(26, false);
    const base = headerLen / 2;
    if ((base + sectionChars + metaChars) * 2 > state.length) return false;
    const at = (base + sectionChars) * 2;
    const parsed = JSON.parse(Buffer.from(state.buffer, state.byteOffset + at, metaChars * 2).toString("utf16le"));
    /* Already on this generation: a later code change must never touch the
       record again — only an admin's publish writes history. */
    if (parsed && parsed.logGen === stamp) return true;
    parsed.log = [];
    parsed.logGen = stamp;
    parsed.by = "";
    const fresh = Buffer.from(JSON.stringify(parsed), "utf16le");
    if (at + fresh.length > state.length) return false;
    Buffer.from(state.buffer, state.byteOffset + at, fresh.length).set(fresh);
    dv.setUint32(14, fresh.length / 2, false);
    dv.setUint32(2, 0, false);
    dv.setFloat64(6, 0, false);
    return true;
  } catch {
    return false;
  }
}

export async function persistAdminHash(rootDir, raw, bodyText) {
  /* Mirror a dashboard password change to data/admin-hash.json (hash only).
     LOCAL disk cache — git-ignored, never pushed (note 446: custom hashes never
     ride git; the shipped default stays in source per office request). Office
     restarts recover the password with no env edit; useless on
     a diskless host, where ADMIN_HASH_OVERRIDE is required. Accepts the same
     two shapes the server does: {hash} (the dashboard default — only the
     hash leaves the browser) or {password} (hashed here, never stored).
     Best-effort: persistence must never break the change itself. */
  try {
    let hash = "";
    try {
      const p = JSON.parse(String(raw || ""));
      if (p && typeof p.hash === "string" && /^[0-9a-f]{64}$/.test(p.hash)) {
        hash = p.hash;
      } else if (p && typeof p.mainHash === "string" && /^[0-9a-f]{64}$/.test(p.mainHash)) {
        hash = p.mainHash.toLowerCase();
      } else if (p && typeof p.password === "string" && p.password.length >= 8 && p.password.length <= 128) {
        hash = createHash("sha256").update(p.password, "utf8").digest("hex");
      }
    } catch { return; }
    if (!/^[0-9a-f]{64}$/.test(hash)) return;
    let pwgen = 0;
    try {
      const b = JSON.parse(String(bodyText || ""));
      if (b && typeof b.pwgen === "number" && isFinite(b.pwgen)) pwgen = Math.floor(b.pwgen);
    } catch { /* generation unknown — the hash is what matters */ }
    const dir = path.join(rootDir, "data");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "admin-hash.json"), JSON.stringify({ sha256: hash, at: new Date().toISOString(), ...(pwgen ? { pwgen } : {}) }));
  } catch { /* best effort — the live change already landed */ }
}

/* Password sync across copies (note 457 — AUTOMATIC, no card, no code): read
   the durable auth record (hash + generation + previous hash) straight from
   the store file. Best-effort: a missing/unreadable store just means nothing
   to sync. Hashes never leave this process except over HTTPS to the other
   copy — never to git, never to the public feed/bake. */
export async function readLocalAuthMeta(rootDir) {
  const empty = { mainHash: "", pwgen: 0, prevHash: "" };
  try {
    const bin = await readFile(path.join(rootDir, "data", "cms-state.bin"));
    if (bin.length < 34 || bin[0] !== 0xc7 || bin[1] !== 2) return empty;
    const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const metaChars = dv.getUint32(14, false);
    const sectionChars = dv.getUint32(26, false);
    const base = (34 + 64 * 48) / 2;
    if ((base + sectionChars + metaChars) * 2 > bin.length || !metaChars || metaChars > 500000) return empty;
    const metaText = Buffer.from(bin.buffer, bin.byteOffset + (base + sectionChars) * 2, metaChars * 2).toString("utf16le");
    const parsed = JSON.parse(metaText);
    return {
      mainHash: parsed && typeof parsed.mainHash === "string" && /^[0-9a-fA-F]{64}$/.test(parsed.mainHash) ? parsed.mainHash.toLowerCase() : "",
      pwgen: parsed && typeof parsed.pwgen === "number" && isFinite(parsed.pwgen) && parsed.pwgen >= 0 ? Math.floor(parsed.pwgen) : 0,
      prevHash: parsed && typeof parsed.prevHash === "string" && /^[0-9a-fA-F]{64}$/.test(parsed.prevHash) ? parsed.prevHash.toLowerCase() : "",
    };
  } catch { return empty; }
}

/* Password-proof builders (note 457): what the other copy verifies — the
   push proof binds the replaced password to that exact update, the pull
   proof names the password this copy holds now. Hash-only, never the
   password. Node crypto here; the server recomputes the same strings with
   its own pure-JS SHA-256. */
function syncProofPush(oldHash, gen, newHash) {
  return createHash("sha256").update(oldHash + "|pw-sync-v1|" + gen + "|" + newHash, "utf8").digest("hex");
}
function syncProofPull(heldHash) {
  return createHash("sha256").update(heldHash + "|pw-sync-v1|pull", "utf8").digest("hex");
}
/* The shipped default hash both copies know from source — usable as proof
   ONLY against a copy that still holds the default (public there, so nothing
   is conceded). Parsed from the server source so a future rotation stays in
   step; empty when unparseable. */
let shippedDefaultCache = { dir: "", hash: "" };
async function shippedDefaultHash(rootDir) {
  try {
    if (shippedDefaultCache.dir === rootDir && shippedDefaultCache.hash) return shippedDefaultCache.hash;
    const src = await readFile(path.join(rootDir, "scripts", "cms-server.js"), "utf8");
    const m = /var ADMIN_HASH = "([0-9a-f]{64})"/.exec(src);
    if (m) shippedDefaultCache = { dir: rootDir, hash: m[1] };
    return m ? m[1] : "";
  } catch { return ""; }
}
/* Diverged-password guidance prints at most once per half hour per outcome —
   the follow loop runs every minute and must not spam the terminal. */
let lastSyncWarn = { outcome: "", at: 0 };
function syncWarn(outcome, line) {
  try {
    const now = Date.now();
    if (lastSyncWarn.outcome === outcome && now - lastSyncWarn.at < 30 * 60 * 1000) return;
    lastSyncWarn = { outcome, at: now };
    console.warn(line);
  } catch { /* guidance never breaks the loop */ }
}
/* Reprint the terminal board + status.json + PDF after a synced departure or
   arrival (note 455's at-once refresh, extended to sync): best-effort, never
   throws, never slows the loop. */
async function boardNow(rootDir) {
  try {
    const m = await import("./refresh-board.mjs");
    if (m && typeof m.refreshBoardNow === "function") await m.refreshBoardNow({ rootDir });
  } catch { /* monitoring refreshes on its own cadence */ }
}

async function liveOriginForSync(rootDir) {
  try {
    const raw = await readFile(path.join(rootDir, "cms-server.txt"), "utf8");
    const origin = pickLiveOrigin(raw);
    if (origin) return origin;
  } catch { /* no setup file — the default answers */ }
  return DEFAULT_LIVE_ORIGIN;
}

async function postJson(origin, rpc, body, ms = 8000) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : 0;
  try {
    const res = await fetch(origin + "/__cms/" + rpc + "?conn=pwsync", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: ctrl ? ctrl.signal : undefined,
    });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  } catch { return null; }
  finally { if (timer) clearTimeout(timer); }
}

/* Push this copy's password to live right after a dashboard change (and on
   every follow round while ahead): proved with the replaced password,
   hash-only, never public. Only when a custom hash is stored here — a copy
   that never changed has nothing newer to teach. Never throws — a sleeping
   live box just retries next round. */
export async function pushPasswordToLive(rootDir) {
  try {
    const meta = await readLocalAuthMeta(rootDir);
    if (!meta.mainHash) return { ok: false, reason: "no-custom" };
    const origin = await liveOriginForSync(rootDir);
    if (!origin) return { ok: false, reason: "no-live" };
    /* Proof of the password this change replaced (the shipped default when
       nothing custom was stored before — that only convinces a copy still on
       the default, which concedes nothing). Falls back to the default when
       the previous hash predates this update. */
    const oldHash = meta.prevHash || (await shippedDefaultHash(rootDir));
    if (!oldHash) return { ok: false, reason: "no-proof" };
    const out = await postJson(origin, "pushAuth", { mainHash: meta.mainHash, pwgen: meta.pwgen, proof: syncProofPush(oldHash, meta.pwgen, meta.mainHash) });
    if (out && out.ok === true) {
      if (!out.kept) {
        console.log(`password sync: live now uses generation ${out.pwgen ?? meta.pwgen} (pushed from this copy)`);
        await boardNow(rootDir);
      }
      return { ok: true };
    }
    if (out && out.err === "denied") syncWarn("diverged", "password sync: live kept its password (it holds a different one) — set the SAME password on both copies once (Admin Security on each); from then on one change works everywhere by itself.");
    return { ok: false, reason: "live-kept" };
  } catch { return { ok: false, reason: "error" }; }
}

/* Pull live's newer password home (live changed while this copy was offline):
   prove this copy's password; live reveals its hash only to a copy that
   knows a recent one. The newer generation lands through this copy's own
   pushAuth door (same proof rules as a remote push), then the cache flushes
   like a dashboard change. Strictly newer generations only. Never throws. */
export async function pullPasswordFromLive(rootDir, rpcCall, livePwgen) {
  try {
    const meta = await readLocalAuthMeta(rootDir);
    if (!(typeof livePwgen === "number" && isFinite(livePwgen) && Math.floor(livePwgen) > meta.pwgen)) return { ok: false, reason: "not-newer" };
    const origin = await liveOriginForSync(rootDir);
    if (!origin) return { ok: false, reason: "no-live" };
    const held = meta.mainHash || (await shippedDefaultHash(rootDir));
    if (!held) return { ok: false, reason: "no-proof" };
    const got = await postJson(origin, "pullAuth", { proof: syncProofPull(held) });
    if (!got || got.ok !== true || typeof got.mainHash !== "string" || !/^[0-9a-fA-F]{64}$/.test(got.mainHash)) {
      if (got && got.err === "denied") syncWarn("diverged", "password sync: live holds a different password — set the SAME password on both copies once (Admin Security on each); from then on one change works everywhere by itself.");
      return { ok: false, reason: "no-hash" };
    }
    const gen = Math.floor(Number(got.pwgen));
    const newHash = String(got.mainHash).toLowerCase();
    if (!(gen > meta.pwgen)) return { ok: false, reason: "not-newer" };
    const applied = await rpcCall("pushAuth", "pwsync", JSON.stringify({ mainHash: newHash, pwgen: gen, proof: syncProofPush(held, gen, newHash) }));
    let out = null;
    try { out = JSON.parse(applied.body); } catch { return { ok: false, reason: "apply-failed" }; }
    if (out && out.ok === true && !out.kept) {
      try { await persistAdminHash(rootDir, JSON.stringify({ hash: newHash }), JSON.stringify({ pwgen: gen })); } catch {}
      console.log(`password sync: adopted generation ${gen} published on live — this copy uses it now`);
      await boardNow(rootDir);
      return { ok: true };
    }
    return { ok: false, reason: "apply-failed" };
  } catch { return { ok: false, reason: "error" }; }
}

export async function createCmsHost(rootDir, opts) {
  /* The site's own content server (sign-in, publishing, uploads, live
     updates): one plain code file, run here in Node for `npm run dev` and
     `npm start` alike. */
  const scriptSrc = await readFile(path.join(rootDir, "scripts", "cms-server.js"), "utf8");
  if (!scriptSrc.trim()) throw new Error("cms-local: scripts/cms-server.js is empty");

  /* Same-code attestation (office request: a Publish clears the notice on
     live AND local): the backend names the code word it runs, so an
     unstamped copy witnessing a publish can prove it came from its own
     running code. Read once per boot — a code update restarts the backend,
     so a stale word here is impossible while the process runs. Empty when
     unreadable: clients treat that as unattested, the old behavior. */
  let codeWord = "";
  try {
    const hooksSrc = await readFile(path.join(rootDir, "src", "lib", "hooks.ts"), "utf8");
    const word = /CODE_ID\s*=\s*"([A-Za-z0-9_-]{1,40})"/.exec(String(hooksSrc));
    if (word) codeWord = word[1];
  } catch { /* unattested — clients keep the old behavior */ }

  const dataDir = path.join(rootDir, "data");
  await mkdir(dataDir, { recursive: true });

  /* Clean-deploy mode (office request: every new deploy opens fresh —
     welcome-home slide only — until Recover + Publish): with
     clean-deploy.txt beside package.json this boot opens with no words.
     Administrator accounts are NOT code and are never reset by a deploy —
     the previous store still loads below, and the server's clean boot
     (see cms-server.js) clears only words, stamps, log, undo and history
     while the main-password override, sub-admin roster, invites,
     two-factor, main-off switch and password generation all survive, so no
     administrator ever has to register again after an update. The boot guard
     above already snapshotted the previous words; Recover restores them, and
     the first Publish saves its words normally (saveSoon below) and consumes
     the flag, so normal serving resumes by itself. */
  let cleanDeploy = false;
  try {
    await readFile(path.join(rootDir, "clean-deploy.txt"), "utf8");
    cleanDeploy = true;
  } catch { /* words ride as usual */ }

  /* The shipped code is the original state: when it changes (a fresh extract),
     the publish history is cleared while every published section is kept, so
     nothing old can override the new code yet no content is lost.
     Same-version restarts keep everything. */
  const scriptHash = hashText(scriptSrc);
  const versionPath = path.join(dataDir, "cms-version.txt");
  let prevHash = "";
  try {
    prevHash = (await readFile(versionPath, "utf8")).trim();
  } catch { /* first run */ }
  const statePath = path.join(dataDir, "cms-state.bin");
  const state = new Uint8Array(STATE_SIZE);
  let saveTimer = null;
  let saving = false;
  let dirtyAgain = false;
  /* Hash-guard for saveSoon (perf): the fingerprint of the last persisted
     bytes. Initialized from the loaded store so the first read-poll after
     boot is already a no-op instead of a full rewrite. */
  let lastSavedSum = "";
  try {
    lastSavedSum = createHash("sha256").update(state).digest("hex");
  } catch { /* first save fills it in */ }
  if (cleanDeploy) {
    console.log("cms backend: clean deploy (clean-deploy.txt) — opening with no words until Recover + Publish; administrator accounts are kept");
  }
  try {
    const prev = await readFile(statePath);
    state.set(prev.subarray(0, Math.min(prev.length, STATE_SIZE)));
    if (prev.length) console.log(`cms backend: loaded ${prev.length} bytes from data/cms-state.bin`);
  } catch {
    console.log("cms backend: fresh state (data/cms-state.bin will be created on first publish)");
  }
  if (prevHash && prevHash !== scriptHash) {
    if (clearPublishLog(state, scriptSrc)) {
      console.log("cms backend: new code version — publish history cleared, content kept");
      saveSoon();
    } else {
      console.log("cms backend: new code version — local content reset to the shipped state");
      state.fill(0);
    }
  }
  try {
    await writeFile(versionPath, scriptHash + "\n");
  } catch { /* best-effort */ }

  function saveSoon() {
    if (saveTimer) return;
    saveTimer = setTimeout(async () => {
      saveTimer = null;
      if (saving) {
        dirtyAgain = true;
        return;
      }
      saving = true;
      try {
        /* Perf: EVERY rpc (even read polls like getContent/contentRev from open
           tabs) schedules a save — but an unchanged store must cost one hash,
           not an 8MB disk write plus a repo-wide auto-push reschedule. The
           reschedule was the real publishing delay: each poll reset the
           60s deploy timer, so deploys waited out the last poll. Hash first;
           write + fingerprint + auto-push only when bytes actually moved. */
        let sum = "";
        try {
          sum = createHash("sha256").update(state).digest("hex");
        } catch { /* hash failed — save below as before */ }
        if (sum && sum === lastSavedSum) {
          /* unchanged read — no write, no push-timer reset */
        } else {
          await writeFile(statePath, state);
          if (sum) lastSavedSum = sum;
          /* Fingerprint every store this folder's own server writes, so the
             boot guard can tell our bytes from a zip's (see backup-data.mjs). */
          try {
            const short = (sum || createHash("sha256").update(state).digest("hex")).slice(0, 16);
            await recordSeen(rootDir, short);
          } catch { /* fingerprinting never breaks a save */ }
          /* The new words deploy themselves a couple of minutes later
             (see auto-push.mjs) — never blocks or breaks the save. */
          try {
            notePublished(rootDir);
          } catch { /* auto-deploy never breaks a save */ }
        }
      } catch (err) {
        console.error("cms backend: could not save state:", err?.message || err);
      }
      saving = false;
      if (dirtyAgain) {
        dirtyAgain = false;
        saveSoon();
      }
    }, 150);
  }

  /* Immediate flush (note 448): a dashboard password change must be visible to
     the very next `npm run security:report` — no 150ms debounce, no restart.
     Writes the store file now (it always carries the new MAIN_HASH/PWGEN),
     then lets the normal debounce timer (if any) become a no-op via the
     hash guard. Best-effort: never breaks the rpc. */
  async function saveNow() {
    try {
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      if (saving) {
        dirtyAgain = true;
        return;
      }
      saving = true;
      try {
        let sum = "";
        try {
          sum = createHash("sha256").update(state).digest("hex");
        } catch { /* hash failed — save below as before */ }
        if (!sum || sum !== lastSavedSum) {
          await writeFile(statePath, state);
          if (sum) lastSavedSum = sum;
          try {
            const short = (sum || createHash("sha256").update(state).digest("hex")).slice(0, 16);
            await recordSeen(rootDir, short);
          } catch { /* fingerprinting never breaks a save */ }
        }
      } catch (err) {
        console.error("cms backend: could not save state:", err?.message || err);
      }
      saving = false;
      if (dirtyAgain) {
        dirtyAgain = false;
        saveSoon();
      }
    } catch { /* an immediate flush must never break the change itself */ }
  }

  const senders = new Map();
  const conns = new Map();

  function getConn(id) {
    let c = conns.get(id);
    if (!c) {
      if (conns.size > 1000) conns.delete(conns.keys().next().value);
      const topics = new Set();
      c = {
        id,
        net: ["local", 0, 0],
        subscribe: (t) => {
          topics.add(String(t));
        },
        topics,
      };
      conns.set(id, c);
    }
    return c;
  }

  // Real per-network login throttling (cms-server.js allowAttempt keys the
  // network bucket off conn.net[2]). The http layers call this on every
  // request with a hash of the normalized client IP — previously every conn
  // carried net[2] = 0, so the "40 fails per network per 10 min" backstop was
  // effectively one GLOBAL bucket shared by all visitors. Now it is per IP.
  function setConnNet(id, netNum) {
    try {
      const c = getConn(String(id || "anon"));
      const n = Number(netNum) >>> 0;
      c.net = ["remote", 0, n];
    } catch {
      /* bookkeeping must never break serving */
    }
  }

  const pubsub = {
    publish(topic, msg) {
      const text = String(msg);
      const t = String(topic);
      for (const [id, sender] of senders) {
        const conn = conns.get(id);
        if (conn && conn.topics.has(t)) {
          try {
            sender(text);
          } catch { /* a dead tab is harmless */ }
        }
      }
    },
  };

  const selfObj = {};
  const sandbox = { state, pubsub, self: selfObj, console };
  /* Shared draft across admins (one admin's unsaved work is every admin's):
     staged sections persist beside the store, never inside it — drafts must
     never ride publishes, backups or deploys. Best-effort file, memory-first. */
  let draftShareTimer = null;
  let draftShareQueued = "";
  selfObj.__persistDraftShare = (json) => {
    try {
      const s = String(json || "");
      if (!s || s.length > 3 * 1024 * 1024) return;
      draftShareQueued = s;
      if (draftShareTimer) return;
      draftShareTimer = setTimeout(async () => {
        draftShareTimer = null;
        const out = draftShareQueued;
        draftShareQueued = "";
        try {
          await writeFile(path.join(dataDir, ".draft-share.json"), out);
        } catch { /* best-effort — memory still shares */ }
      }, 400);
    } catch { /* never breaks a stage */ }
  };
  try {
    const rawShareSeed = await readFile(path.join(dataDir, ".draft-share.json"), "utf8");
    if (rawShareSeed && rawShareSeed.length < 3 * 1024 * 1024) selfObj.__draftShareSeed = rawShareSeed;
  } catch { /* first stage creates it */ }
  vm.createContext(sandbox);
  // Admin-hash override from a protected environment variable (Render dashboard
  // > Environment, never committed): setup / recovery channel — the automated
  // path below (data/admin-hash.json, a LOCAL disk cache written on every
  // dashboard password change, git-ignored and never pushed) wins over it on
  // machines with a disk. On diskless hosts the env var is REQUIRED (the
  // cache wipes with the disk). The plaintext never appears anywhere; only
  // hashes ride either channel. Normal runs (and laptops) ignore this
  // entirely.
  let adminHashOverride = "";
  try {
    const raw = String(process.env.ADMIN_HASH_OVERRIDE || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(raw)) adminHashOverride = raw;
    else if (raw) console.warn("cms backend: ADMIN_HASH_OVERRIDE ignored (not 64-hex sha256)");
  } catch { /* env unreadable — shipped hash stands */ }
  /* Local office-password cache (note 446 — never committed): data/admin-hash.json
     holds the SHA-256 of the dashboard's password — written by persistAdminHash
     below on every setMainPassword and kept on this disk only, so office
     restarts recover it with no manual env var. Hash only, never the password.
     Best-effort read: a missing file just means no dashboard change has been
     saved yet (the shipped default or the live store still signs the office in). */
  let durableAdminHash = "";
  try {
    const rawDur = await readFile(path.join(dataDir, "admin-hash.json"), "utf8");
    const parsedDur = JSON.parse(rawDur);
    if (parsedDur && typeof parsedDur.sha256 === "string" && /^[0-9a-f]{64}$/.test(parsedDur.sha256)) durableAdminHash = parsedDur.sha256;
  } catch { /* first password change creates it */ }
  /* Live-follow token (note 344): minted fresh on every boot, handed to the
     server code through `self` — only this process's own minute loop below
     ever learns it (see the adoptLive rpc in cms-server.js). */
  const adoptToken = "adopt-" + createHash("sha256").update(String(Date.now()) + ":" + String(Math.random()) + ":" + String(process.pid || 0)).digest("hex");
  /* Clean-deploy flag (note 433): read by the server's boot block BEFORE any
     content loads, so it must ride ahead of the server source — appended
     assignments run after the boot blocks and would arrive too late. */
  // All host-provided flags ride AHEAD of the server source: the boot blocks
  // read them at load time (cleanDeploy clears the store on boot; the hashes
  // are consumed by the loadState-adjacent block). Runtime tokens
  // (adopt, code word) are appended after — handlers read them per call.
  vm.runInContext("self.__cleanDeploy = " + (cleanDeploy ? "true" : "false") + ";\nself.__adminHashOverride = " + JSON.stringify(adminHashOverride) + ";\nself.__durableAdminHash = " + JSON.stringify(durableAdminHash) + ";\n" + scriptSrc + "\nself.__adoptToken = " + JSON.stringify(adoptToken) + ";\nself.__codeWord = " + JSON.stringify(codeWord) + ";", sandbox, { filename: "cms-server.js" });
  const rpc = selfObj.rpc || {};
  console.log(`cms backend: running the site's own server code (${Object.keys(rpc).length} rpc methods)`);
  /* A publish tapped on live/admin reaches this copy by itself (note 344):
     about once a minute the loop reads the live site's published words and
     adopts them when strictly newer — with no browser tab open. The adopted
     save rides the normal auto-deploy out (bake, git push, redeploy), so a
     live publish becomes sleep-proof within minutes. Never on the live box
     itself (RENDER=true — it IS live), never without fetch, never across a
     newer update, never from a fallback bake onto used words (see
     live-follow.mjs). A missed round is harmless: the next minute retries,
     and any signed-in office tab pulls the same way in between. */
  /* The minute loop is a SERVING process's job (note 378): `npm start` and
     `npm run dev` opt in below. One-shot users of this host (bake-seed,
     bake-recent — and through them every static-host build) must never start
     it: its minute timer kept build processes alive forever, which is exactly
     how a Vercel deploy got stuck mid-build. */
  if (opts && opts.follow) {
    try {
      startLiveFollow({ rootDir, rpcCall: call, adoptToken, codeWord });
    } catch (err) {
      console.warn("live follow skipped:", err?.message || err);
    }
    /* The live box follows the office mirror the same guarded way
       (publish-at-once): a local/admin publish rides the feed out, and the
       live box adopts it within about a minute — no rebuild wait. RENDER-only
       (startFeedFollow self-skips anywhere else, where the minute loop above
       already owns this direction). Like all loops here, serving processes
       only (note 377) — never bakes or builds. */
    try {
      startFeedFollow({ rootDir, rpcCall: call, adoptToken, codeWord });
    } catch (err) {
      console.warn("feed follow skipped:", err?.message || err);
    }
  }

  function openConn(id) {
    const conn = getConn(id);
    try {
      if (typeof selfObj.onopen === "function") selfObj.onopen({ conn });
    } catch (err) {
      console.error("cms backend onopen:", err?.message || err);
    }
    return conn;
  }

  function closeConn(id) {
    const conn = conns.get(id);
    if (!conn) return;
    try {
      if (typeof selfObj.onclose === "function") selfObj.onclose({ conn });
    } catch { /* best-effort */ }
  }

  async function call(method, id, raw) {
    /* Security hook (WAF/anomaly): the http layers pass onRpc to observe
       privilege/volume signals. Best-effort — never breaks the rpc. */
    const emitRpc = (status, body) => {
      try {
        if (opts && typeof opts.onRpc === "function") opts.onRpc({ method, id, rawLength: typeof raw === "string" ? raw.length : 0, status, body });
      } catch {
        /* observation never breaks serving */
      }
    };
    const fn = rpc[method];
    if (typeof fn !== "function") {
      const res = { status: 404, body: JSON.stringify({ ok: false, err: "unknown-method" }) };
      emitRpc(res.status, res.body);
      return res;
    }
    const conn = getConn(id);
    let out;
    try {
      out = await fn({ conn }, raw);
    } catch (err) {
      console.error(`cms backend rpc ${method}:`, err?.message || err);
      const res = { status: 500, body: JSON.stringify({ ok: false, err: "error" }) };
      emitRpc(res.status, res.body);
      return res;
    }
    /* Shared-draft staging never touches `state` (separate best-effort file
       above) — saving here would rewrite the store and re-fingerprint on
       every keystroke-batched stage. */
    if (method !== "stageDraft" && method !== "getSharedDraft") saveSoon();
    /* A publish moves the words — the recents follow the channel on the same
       cycle (note 346): without this the new channel's services took up to
       the 20-minute loop plus a deploy to appear. Only real publishes
       (never reads) schedule it, debounced well past the auto-push delay so
       words and recents ride one commit. Peek calls (`peek:true`: staged
       rollback/undo reads) move nothing and schedule nothing. */
    var isPeekCall = false;
    try {
      isPeekCall = !!JSON.parse(String(raw || "")).peek;
    } catch (e) {}
    try {
      if ((method === "publish" || method === "adoptLive" || method === "undoPublish" || method === "rollback") && !isPeekCall) noteRecentsDirty(rootDir);
    } catch {
      /* the publish itself already landed */
    }
    /* A real publish pushes itself out seconds later (never a mere save):
       one Publish lifts every copy — incognito, fresh profiles, new devices
       and late returns — on their next mirror read. The batching minute
       above still covers saves. */
    try {
      if ((method === "publish" || method === "adoptLive" || method === "undoPublish" || method === "rollback") && !isPeekCall) notePublishFast(rootDir);
    } catch {
      /* the publish itself already landed */
    }
    const res = { status: 200, body: typeof out === "string" ? out : JSON.stringify(out === undefined ? { ok: true } : out) };
    emitRpc(res.status, res.body);
    /* Office-password local cache (note 448): a successful dashboard password
       change is mirrored to data/admin-hash.json AND flushed to the store file
       at once — hash only, never the password — so office restarts recover it
       with no manual env var AND the very next security report already sees
       the new hash (no debounce wait, no restart). The file stays on this disk
       (git-ignored, unstaged defensively by auto-push). Immediate authority is
       unchanged (the server already holds the new hash in memory and in the
       store); this only makes it survive + visible. Never breaks. */
    try {
      if ((method === "setMainPassword" || method === "pushAuth") && res.status === 200 && /"ok"\s*:\s*true/.test(res.body)) {
        await persistAdminHash(rootDir, raw, res.body);
        await saveNow();
        try { notePublishFast(rootDir); } catch { /* the change itself already landed */ }
        /* One password everywhere (note 457 — AUTOMATIC): the new hash rides
           to the live box by itself — proved with the replaced password,
           hash-only, never public. A sleeping live box just takes it on the
           next follow round; a diverged live box keeps its own and the
           terminal says the one-time fix. */
        try { if (method === "setMainPassword") await pushPasswordToLive(rootDir); } catch { /* the retry loop below carries it */ }
      }
    } catch {
      /* the password change itself already landed */
    }
    return res;
  }

  function attachSender(id, send) {
    senders.set(id, send);
  }

  function detachSender(id) {
    senders.delete(id);
  }

  return { openConn, closeConn, setConnNet, attachSender, detachSender, call };
}

/* This folder's own update number (BUILD_NOTES in src/lib/hooks.ts) — the
   follow never adopts across a newer update. Read fresh each round: the
   folder can be re-extracted under a running server. */
async function folderBuildNotes(rootDir) {
  try {
    const src = await readFile(path.join(rootDir, "src", "lib", "hooks.ts"), "utf8");
    return Number((src.match(/BUILD_NOTES = (\d+)/) || [])[1]) || 0;
  } catch {
    return 0;
  }
}

/* Last-publish upload backfill (office request: the last publish saves its
   photos, not just its words — for live AND local): after a follow loop
   adopts sections, every upload file they point at but this folder lacks is
   fetched home into data/uploads/, so a later sleep-wipe restores the last
   publish instead of dropping to the welcome photo. Only newly adopted
   sections are ever read, so a new clean deploy (no adopts) resurrects
   nothing. baseUrls are tried in order, first good answer wins; app-fallback
   HTML and oversize files are refused with a log line instead of breaking
   the push that carries the words. Never throws out. */
async function backfillUploadFiles(rootDir, names, baseUrls, where) {
  const list = Array.isArray(names) ? [...new Set(names)] : [];
  const bases = Array.isArray(baseUrls) ? baseUrls.filter(Boolean) : [];
  if (!list.length || !bases.length) return { fetched: 0 };
  let fetched = 0;
  try {
    await mkdir(path.join(rootDir, "data", "uploads"), { recursive: true });
  } catch { return { fetched: 0 }; }
  for (const name of list) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(name || ""))) continue;
    try {
      const st = await stat(path.join(rootDir, "data", "uploads", name)).catch(() => null);
      if (st && st.isFile() && st.size > 0) continue;
    } catch { /* missing — fetch it home */ }
    for (const base of bases) {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
      try {
        const res = await fetch(String(base) + encodeURIComponent(name), { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
        if (!res || !res.ok) continue;
        const type = String((res.headers && res.headers.get("content-type")) || "").toLowerCase();
        if (type.includes("text/html")) continue;
        /* Videos announce their size up front: skip the download when the
           header already says over the cap, instead of fetching hundreds of
           megabytes just to refuse them. */
        const announced = Number((res.headers && res.headers.get("content-length")) || 0);
        if (announced > BACKFILL_MAX_BYTES) {
          console.log(`upload backfill: ${name} announces ${(announced / 1048576).toFixed(0)} MB — over the backfill cap, left where published (upload it on the office copy, under 100 MB, so it rides git)`);
          break;
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) continue;
        if (buf.length > BACKFILL_MAX_BYTES) {
          console.log(`upload backfill: ${name} is ${(buf.length / 1048576).toFixed(0)} MB — over the backfill cap, left where published (upload it on the office copy, under 100 MB, so it rides git)`);
          break;
        }
        await writeFile(path.join(rootDir, "data", "uploads", name), buf);
        fetched++;
        break;
      } catch {
        /* unreachable for this base — try the next one */
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }
  if (fetched) console.log(`upload backfill (${where}): ${fetched} file${fetched === 1 ? "" : "s"} from the last publish saved home`);
  return { fetched };
}
/* The office backend's follow loop (note 344): read the live site's
   published words, adopt them when strictly newer. All decisions in
   live-follow.mjs; this only moves bytes. The event stream below hears a
   live publish in about a second; the tiny stamp round beside it lands one
   within seconds even with the stream down; the half-minute full round is
   the backstop for old hosts without the stamp answer. Never throws out. */
const FOLLOW_MS = 5 * 1000;let followStarted = false;
function startLiveFollow({ rootDir, rpcCall, adoptToken, codeWord }) {
  if (followStarted) return;
  followStarted = true;
  if (process.env.RENDER) return; // the live box IS live — never follows
  if (typeof fetch !== "function") {
    console.log("live follow off (no fetch in this Node)");
    return;
  }
  let running = false;
  const round = async () => {
    if (running) return;
    running = true;
    try {
      /* Clean-deploy mode (office request: every new deploy opens fresh):
         while clean-deploy.txt is present only a fallback bake is held — with
         no real publish behind it, retired live words stay where they are
         until Recover + Publish. A strictly newer live publish (same guards
         below: never across updates, never ties) still adopts, so a
         live/admin publish reaches local with no local click. */
      let cleanFlag = false;
      try {
        await readFile(path.join(rootDir, "clean-deploy.txt"), "utf8");
        cleanFlag = true;
      } catch {
        /* no flag — follow as usual */
      }
      let fileText = "";
      try {
        fileText = await readFile(path.join(rootDir, "cms-server.txt"), "utf8");
      } catch {
        /* no setup file — the default address answers (note 344) */
      }
      const origin = pickLiveOrigin(fileText) || DEFAULT_LIVE_ORIGIN;
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
      let live = null;
      try {
        const res = await fetch(origin + "/__cms/getContent?conn=livefollow", {
          method: "POST",
          headers: { "content-type": "text/plain;charset=utf-8" },
          body: "",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (res.ok) live = await res.json().catch(() => null);
      } catch {
        /* live unreachable (offline, asleep, sleeping DNS) — next round */
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!live || live.ok !== true) return;
      const here = await rpcCall("getContent", "livefollow", "");
      let local = null;
      try {
        local = JSON.parse(here.body);
      } catch {
        return;
      }
      if (!local || local.ok !== true) return;
      /* One password everywhere (note 457 — AUTOMATIC): generations ride the
         public getContent answer (a number, no secret). A newer generation
         either way syncs itself over the password-proof doors — no dashboard
         click, no card, no code, and it runs even when the words need nothing
         (a password-only change) or the updates differ (passwords are not
         code). */
      try {
        const liveGen = typeof live.pwgen === "number" && isFinite(live.pwgen) ? Math.floor(live.pwgen) : 0;
        const localGen = typeof local.pwgen === "number" && isFinite(local.pwgen) ? Math.floor(local.pwgen) : 0;
        if (liveGen > localGen) {
          await pullPasswordFromLive(rootDir, rpcCall, liveGen);
        } else if (localGen > liveGen) {
          await pushPasswordToLive(rootDir);
        }
      } catch { /* words below still adopt; passwords retry next round */ }
      let localSections = {};
      try {
        localSections = local.sections ? JSON.parse(local.sections) : {};
      } catch {
        return;
      }
      const fresh = !localSections || !Object.keys(localSections).length;
      const buildNotes = await folderBuildNotes(rootDir);
      const verdict = shouldAdoptLive(local, live, buildNotes, fresh);
      if (verdict === "newer-update") {
        if (!round.warnedNewer) {
          round.warnedNewer = true;
          console.log(`live follow: the live site is on a newer update — apply it on this copy first`);
        }
        return;
      }
      round.warnedNewer = false;
      if (verdict !== "adopt") return;
      /* Flagged clean deploys still hold on a fallback bake (no real publish
         behind it — retired words stay until Recover + Publish). Anything
         else adopted above is a real, strictly newer live publish. */
      if (cleanFlag && live && live.seeded === true) {
        if (!round.warnedClean) {
          round.warnedClean = true;
          console.log("live follow: clean deploy (clean-deploy.txt) — holding on a fallback bake until Recover + Publish, retired live words stay where they are");
        }
        return;
      }
      round.warnedClean = false;
      const patch = adoptPatch(live.sections);
      const ids = Object.keys(patch);
      if (!ids.length) return;
      /* The relay (office -> live in seconds) lands the same words both
         stores already hold with only the clocks apart: adopting identical
         words would bump the revision and log "from the live site" for
         nothing, and invite the other loop to answer in kind. Same words
         mean nothing to write — the publish already reflects everywhere. */
      try {
        let same = true;
        for (const id of ids) {
          if (JSON.stringify(localSections[id]) !== patch[id]) {
            same = false;
            break;
          }
        }
        if (same) return;
      } catch {
        /* unclear — adopt below as before */
      }
      const res = await rpcCall(
        "adoptLive",
        "livefollow",
        JSON.stringify({ token: adoptToken, sections: patch, notes: live.notes, by: typeof live.by === "string" ? live.by : "", deploy: typeof live.publishDeploy === "string" ? live.publishDeploy : "", code: typeof codeWord === "string" ? codeWord : "" })
      );
      let out = null;
      try {
        out = JSON.parse(res.body);
      } catch {
        return;
      }
      if (out && out.ok === true) {
        console.log(`live follow: adopted ${ids.length} section${ids.length === 1 ? "" : "s"} published on live/admin (${ids.slice(0, 4).join(", ")}${ids.length > 4 ? "…" : ""}) — riding auto-deploy out`);
        /* The last publish saves its photos too (not just its words): fetch
           adopted uploads home so they ride git out and survive the next
           wipe on live AND local — then re-arm the push so bytes and words
           ride one commit. */
        try {
          const got = await backfillUploadFiles(rootDir, referencedUploads(patch), [origin + "/data/uploads/"], "live follow");
          if (got && got.fetched) notePublished(rootDir);
        } catch { /* words already adopted above */ }
      }
    } finally {
      running = false;
    }
  };
  setTimeout(() => round().catch(() => {}), 5000);
  /* Seconds-fast lane (office request: local follows live in seconds, not
     minutes): the tiny public stamp is asked every few seconds and the full
     guarded round above runs only when it moved — a live/admin publish lands
     here within seconds even with the event stream down. Old hosts without
     the stamp answer stay on the half-minute full round below. */
  const STAMP_MS = 5 * 1000;
  let stamping = false;
  let lastStamp = "";
  const stampRound = async () => {
    if (stamping || running) return;
    stamping = true;
    try {
      let fileText = "";
      try {
        fileText = await readFile(path.join(rootDir, "cms-server.txt"), "utf8");
      } catch {
        /* no setup file — the default address answers (note 344) */
      }
      const origin = pickLiveOrigin(fileText) || DEFAULT_LIVE_ORIGIN;
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : 0;
      let stamp = null;
      try {
        const res = await fetch(origin + "/__cms/contentRev?conn=livefollow-stamp", {
          method: "POST",
          headers: { "content-type": "text/plain;charset=utf-8" },
          body: "",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (res.ok) stamp = await res.json().catch(() => null);
      } catch {
        /* live unreachable (offline, asleep, sleeping DNS) — next stamp */
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!stamp || stamp.ok !== true) return;
      /* Every real publish moves the stamp (the server bumps its revision
         and clock on each one), so an unchanged stamp means unchanged words
         and the full round above stays asleep. */
      const key = [stamp.rev, stamp.notes, stamp.at, stamp.publishDeploy].join("|");
      if (key === lastStamp) return;
      lastStamp = key;
      round().catch(() => {});
    } finally {
      stamping = false;
    }
  };
  setTimeout(() => stampRound().catch(() => {}), 3000);
  setInterval(() => stampRound().catch(() => {}), STAMP_MS);
  setInterval(() => round().catch(() => {}), FOLLOW_MS);
  /* Instant lane (publish-at-once): hear the live box's publish shouts in
     about a second over its event stream instead of on the next poll — the
     same round runs above, so the same guards decide. The stamp lane and the
     half-minute poll stay as the backstop; a host without the stream simply
     retries its backoff. */
  try {
    openInstantPush({
      originFor: async () => {
        let fileText = "";
        try {
          fileText = await readFile(path.join(rootDir, "cms-server.txt"), "utf8");
        } catch {
          /* no setup file — the default address answers (note 343) */
        }
        return pickLiveOrigin(fileText) || DEFAULT_LIVE_ORIGIN;
      },
      connId: "officefollow",
      onContent: () => {
        round().catch(() => {});
      },
      log: (msg) => console.log(`live follow: ${msg}`),
    });
  } catch {
    /* the minute poll above still brings every publish home */
  }
}

/* The live box follows the office mirror (publish-at-once): about twice a
   minute it reads the baked feed's seed and adopts it when strictly newer —
   same guards as the office loop (never across a newer update, never from an
   empty answer, the wall clock arbitrates). Adoption goes through adoptFeed
   (see cms-server.js), which never bumps the revision or the clock: the stamp
   stays the feed's own, so the office never re-adopts what it just published
   and the two loops cannot chase each other. RENDER-only: anywhere else the
   office minute loop above already owns this direction. Never throws out. */
const FEED_FOLLOW_MS = 5 * 1000;
let feedFollowStarted = false;
function startFeedFollow({ rootDir, rpcCall, adoptToken, codeWord }) {
  if (feedFollowStarted) return;
  feedFollowStarted = true;
  if (!process.env.RENDER) return; // the live box only — it IS live
  if (typeof fetch !== "function") {
    console.log("feed follow off (no fetch in this Node)");
    return;
  }
  let running = false;
  const round = async () => {
    if (running) return;
    running = true;
    try {
      let spec = null;
      try {
        const raw = await readFile(path.join(rootDir, "dist", "feed.json"), "utf8");
        spec = parseFeedSpec(JSON.parse(raw).feed);
      } catch {
        /* standalone box (no baked feed) — nothing to follow */
      }
      if (!spec) return;
      const seed = await peekFeedSeed(spec);
      if (!seed || typeof seed !== "object") return;
      const here = await rpcCall("getContent", "feedfollow", "");
      let local = null;
      try {
        local = JSON.parse(here.body);
      } catch {
        return;
      }
      if (!local || local.ok !== true) return;
      let localSections = {};
      try {
        localSections = local.sections ? JSON.parse(local.sections) : {};
      } catch {
        return;
      }
      const fresh = !localSections || !Object.keys(localSections).length;
      const buildNotes = await folderBuildNotes(rootDir);
      /* Clean-deploy guard (office request: every new deploy opens clean): on
         an empty store the wall clock cannot arbitrate, so a retired mirror
         would resurrect old words onto a clean deploy within seconds of boot.
         When the deploy bake itself is empty, a fresh mirror is adopted ONLY
         as this deploy's own first publish (same-deploy witness on the
         running update or older) — the sleep-wake that serves the first
         publish. Anything else waits for the rebuild that carries the
         publish. Bakes carrying words keep the old path untouched. */
      if (fresh) {
        let bakeEmpty = false;
        try {
          const rawBake = await readFile(path.join(rootDir, "dist", "seed.json"), "utf8");
          const parsed = JSON.parse(rawBake);
          bakeEmpty = !parsed || !parsed.sections || typeof parsed.sections !== "object" || !Object.keys(parsed.sections).length;
        } catch { bakeEmpty = false; }
        if (bakeEmpty) {
          let myDeploy = "";
          try {
            myDeploy = String(JSON.parse(await readFile(path.join(rootDir, "dist", "version.json"), "utf8")).deployId || "");
          } catch { /* unknown deploy — stay clean */ }
          const seedDeploy = seed && typeof seed.publishedDeploy === "string" ? seed.publishedDeploy : "";
          const seedNotes = seed && typeof seed.notes === "number" && isFinite(seed.notes) ? Math.floor(seed.notes) : 0;
          if (!myDeploy || seedDeploy !== myDeploy || !(seedNotes > 0 && buildNotes > 0 && seedNotes <= buildNotes)) return;
        }
      }
      const verdict = shouldAdoptLive(local, seed, buildNotes, fresh);
      if (verdict !== "adopt") return;
      const patch = adoptPatch(seed.sections);
      const ids = Object.keys(patch);
      if (!ids.length) return;
      /* Same-words guard like the office loop above: the relay already lands
         identical words on both stores with only the clocks apart, so there
         is nothing to write and no revision to bump. */
      try {
        let same = true;
        for (const id of ids) {
          if (JSON.stringify(localSections[id]) !== patch[id]) {
            same = false;
            break;
          }
        }
        if (same) return;
      } catch {
        /* unclear — adopt below as before */
      }
      const res = await rpcCall(
        "adoptFeed",
        "feedfollow",
        JSON.stringify({ token: adoptToken, sections: patch, notes: seed.notes, at: seed.at, by: typeof seed.by === "string" ? seed.by : "", deploy: typeof seed.publishedDeploy === "string" ? seed.publishedDeploy : "", code: typeof codeWord === "string" ? codeWord : "" })
      );
      let out = null;
      try {
        out = JSON.parse(res.body);
      } catch {
        return;
      }
      if (out && out.ok === true) {
        console.log(`feed follow: adopted ${ids.length} section${ids.length === 1 ? "" : "s"} published on local/admin (${ids.slice(0, 4).join(", ")}${ids.length > 4 ? "…" : ""}) — live without a rebuild`);
        /* The last publish saves its photos on live too: fetch adopted
           uploads off the mirror into this box's disk, so a later wipe
           restores them instead of dropping to the welcome photo. Mirror
           layout first, public-source layout second, fastest host first. */
        try {
          const base = `${spec.owner}/${spec.repo}`;
          await backfillUploadFiles(rootDir, referencedUploads(patch), [
            `https://raw.githubusercontent.com/${base}/${spec.branch}/uploads/`,
            `https://cdn.jsdelivr.net/gh/${base}@${spec.branch}/uploads/`,
            `https://raw.githubusercontent.com/${base}/${spec.branch}/data/uploads/`,
            `https://cdn.jsdelivr.net/gh/${base}@${spec.branch}/data/uploads/`,
          ], "feed follow");
        } catch { /* words already adopted above */ }
      }
    } finally {
      running = false;
    }
  };
  setTimeout(() => round().catch(() => {}), 10000);
  setInterval(() => round().catch(() => {}), FEED_FOLLOW_MS);
}

/* Recents follow the published channel on the same cycle (note 346): after
   a real publish, re-bake the recent-services list from the newly published
   channel, debounced well past the auto-push delay so words and recents
   ride one commit out (12s batch, 10s recents — seconds, not minutes). Never on the live box (its own 20-minute loop owns
   recents there, and a datacenter read of YouTube is walled anyway). Never
   wipes: bakeRecent keeps the previous list on any failure. Never throws. */
let recentsTimer = null;
function noteRecentsDirty(rootDir) {
  if (process.env.RENDER) return;
  if (recentsTimer) clearTimeout(recentsTimer);
  recentsTimer = setTimeout(async () => {
    recentsTimer = null;
    try {
      const { bakeRecent } = await import("./bake-recent.mjs");
      const r = await bakeRecent(rootDir);
      if (r && r.changed) {
        console.log(`recent services refreshed after publish (${r.count} services from ${r.channelId}) — riding auto-deploy out`);
        notePublished(rootDir);
      }
    } catch (err) {
      console.warn("recent services refresh skipped:", err?.message || err);
    }
  }, 10000);
}
