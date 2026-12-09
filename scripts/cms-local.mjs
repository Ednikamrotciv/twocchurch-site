import vm from "node:vm";
import { readFile, writeFile, mkdir, stat, unlink, rename } from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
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

/* Pull the live Render token home (render-token-only sync): when this copy
   holds no token file, ask the live backend for its token so every terminal
   and every PDF shows the SAME code. Best-effort with a short timeout — any
   failure falls back to a locally minted token, so boot never stalls. Only
   attempted from a real project folder (package.json present), so one-shot
   test sandboxes keep minting locally without touching the network. */
async function fetchRenderToken(rootDir) {
  try {
    if (typeof fetch !== "function") return "";
    let looksLikeProject = false;
    try {
      await readFile(path.join(rootDir, "package.json"), "utf8");
      looksLikeProject = true;
    } catch { /* test sandbox or bare folder — never fetch */ }
    if (!looksLikeProject) return "";
    let fileText = "";
    try {
      fileText = await readFile(path.join(rootDir, "cms-server.txt"), "utf8");
    } catch { /* default live origin answers */ }
    const origin = pickLiveOrigin(fileText) || "";
    if (!origin || !/^https?:\/\/[^/\s]+$/i.test(origin)) return "";
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch {} }, 8000) : 0;
    try {
      const res = await fetch(origin.replace(/\/+$/, "") + "/__setup-token", { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
      if (!res || !res.ok) return "";
      const data = await res.json().catch(() => null);
      const t = String((data && data.token) || "").trim().toLowerCase();
      return /^[0-9a-f]{32}$/.test(t) ? t : "";
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch { return ""; }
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
        await writeFile(statePath, state);
        /* The dashboard-changed office hash rides data/auth.json beside the
           store (see above) — written on the same save so file and store
           never drift, then committed by auto-push below. */
        try {
          await persistAuthFile();
        } catch { /* the next save retries */ }
        /* Fingerprint every store this folder's own server writes, so the
           boot guard can tell our bytes from a zip's (see backup-data.mjs). */
        try {
          const sum = createHash("sha256").update(state).digest("hex").slice(0, 16);
          await recordSeen(rootDir, sum);
        } catch { /* fingerprinting never breaks a save */ }
        /* The new words deploy themselves a couple of minutes later
           (see auto-push.mjs) — never blocks or breaks the save. */
        try {
          notePublished(rootDir);
        } catch { /* auto-deploy never breaks a save */ }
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

  /* Auth changes must outlive the process (and the board/PDF refresh below
     reads them from disk): flush the store + auth file NOW, not on the 150ms
     debounce. A restart/exit before the timer would otherwise lose the new
     password entirely — and the auto-regenerated PDF raced the debounce and
     kept baking the stale NOTICE into the report. Best-effort; the debounced
     saveSoon above still runs as usual (harmless duplicate). */
  async function flushAuthNow() {
    try {
      await writeFile(statePath, state);
      try {
        await persistAuthFile();
      } catch { /* the next save retries */ }
    } catch { /* the debounced save retries */ }
  }

  /* Re-run the 7-area board after an auth change so THIS terminal narrates
     the NOTICE -> SECURE transition at once. Previously the boot-time NOTICE
     stayed on screen until the next restart (nothing ever re-printed it), so
     a successful setup looked stuck. Fire-and-forget: never delays the RPC
     answer. Runs only on serving hosts (follow), never in tests/bakes. */
  function refreshAdminBoard() {
    try {
      if (!opts || !opts.follow) return;
      import("./security-checks.mjs").then(({ runSecurityChecks }) => runSecurityChecks(rootDir)).then((rows) => {
        try {
          const admin = (rows || []).find((r) => r.area === "Admin login and password protection");
          if (admin) console.log(`cms backend: admin login posture now: ${admin.status} — ${admin.detail}`);
        } catch {}
      }).catch(() => {});
    } catch {}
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
  /* Durable auth seed (zero-manual-step password carry): data/auth.json holds
     the dashboard-changed office hash + generation (hash only — no password,
     no TOTP, no roster). Written on every password change below, committed by
     auto-push, so the next deploy and every restart read it back with nobody
     typing a hash or editing env vars. Validated here; the server merges it
     with the store at boot (newer generation wins). */
  try {
    const rawAuth = await readFile(path.join(dataDir, "auth.json"), "utf8");
    const parsed = JSON.parse(rawAuth);
    const h = String((parsed && parsed.mainHash) || "").toLowerCase();
    const g = parsed && typeof parsed.pwgen === "number" && parsed.pwgen >= 0 ? Math.floor(parsed.pwgen) : 0;
    if (/^[0-9a-f]{64}$/.test(h)) selfObj.__authSeed = { mainHash: h, pwgen: g };
  } catch { /* first run — the store stands alone until first-run setup */ }
  /* Keep data/auth.json matching the live store: after boot the server has
     merged seed and store (newer generation wins) and published
     self.__authFile; after every password change it publishes again. The file
     is tiny, hash-only, and committed by auto-push — it is what the next
     deploy boots from. Never throws; a failed write just retries on the next
     save. */
  async function persistAuthFile() {
    try {
      const raw = selfObj.__authFile;
      if (!raw) return false;
      const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
      const h = String((parsed && parsed.mainHash) || "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(h)) return false;
      const g = parsed && typeof parsed.pwgen === "number" && parsed.pwgen >= 0 ? Math.floor(parsed.pwgen) : 0;
      const next = JSON.stringify({ mainHash: h, pwgen: g });
      let prev = "";
      try {
        prev = (await readFile(path.join(dataDir, "auth.json"), "utf8")).trim();
      } catch { /* first password change creates it */ }
      if (prev !== next) {
        /* Atomic write (tmp + rename): a crash mid-write must never leave a
           torn data/auth.json behind — a truncated file fails JSON.parse and
           the board would report NOTICE ("no office password") forever even
           though the password works in memory. Readers only ever see the old
           file or the new file, never half of one. */
        const tmp = path.join(dataDir, "auth.json.tmp");
        await writeFile(tmp, next + "\n");
        await rename(tmp, path.join(dataDir, "auth.json"));
        return true;
      }
      return false;
    } catch { /* persistence never breaks serving */ }
    return false;
  }
  vm.createContext(sandbox);
  // Legacy admin-hash override (Render dashboard > Environment, never
  // committed): still honoured as a fallback when neither the store nor
  // data/auth.json holds a dashboard-changed hash. Nobody needs to set it —
  // the dashboard change persists itself via data/auth.json + auto-push now.
  // The plaintext never appears anywhere; only the hash rides the env.
  // Normal runs (and laptops) ignore this entirely.
  // First-run setup token (no shipped credential anymore): ONE token, the
  // Render token. Render mints it when it holds none; the office copy pulls
  // it home on boot (see fetchRenderToken) and keeps it in data/.setup-token,
  // which rides git like auth.json (never in source, never served) — so every
  // terminal and every PDF shows the SAME code. A local mint happens only as
  // a fallback when the live box is unreachable; the office push converges
  // copies onto one file afterwards. Always use a terminal's token on THAT
  // SAME copy's /admin. A sleep or reboot never invalidates the token sitting
  // in older logs. The server burns it on first successful claim (file deleted
  // below, deletion pushed out); the office types it into the dashboard setup
  // screen once (see the boot banner). Claim ONCE on the office copy — a live-
  // box claim lives on the ephemeral disk only, so always repeat the same
  // password on the office copy and push.
  const setupTokenPath = path.join(dataDir, ".setup-token");
  const isRender = !!process.env.RENDER;
  // Cheap pre-check: when an office password is already configured (env
  // override or the persisted auth file), setup is closed — skip the sync
  // AND the mint entirely, so no decoy token is ever printed, saved, or
  // baked into a PDF. The VM's setupStatus stays authoritative (banner below).
  let adminHashOverride = "";
  try {
    const raw = String(process.env.ADMIN_HASH_OVERRIDE || "").trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(raw)) adminHashOverride = raw;
    else if (raw) console.warn("cms backend: ADMIN_HASH_OVERRIDE ignored (not 64-hex sha256)");
  } catch { /* env unreadable — no credential from env */ }
  let passwordKnown = !!adminHashOverride;
  if (!passwordKnown) {
    try {
      const rawAuth = await readFile(path.join(dataDir, "auth.json"), "utf8");
      if (/^[0-9a-f]{64}$/.test(String((JSON.parse(rawAuth) || {}).mainHash || "").toLowerCase())) passwordKnown = true;
    } catch { /* no auth file yet — setup may still be open */ }
  }
  let setupToken = "";
  let setupTokenSource = "";
  if (!passwordKnown) {
    try {
      const saved = String(await readFile(setupTokenPath, "utf8")).trim().toLowerCase();
      if (/^[0-9a-f]{32}$/.test(saved)) {
        setupToken = saved;
        setupTokenSource = "file";
      }
    } catch { /* first run — sync or mint below */ }
    if (!setupToken && !isRender) {
      // No token on disk: pull the live Render token first, so this terminal
      // and its PDF show the same code as the Render logs (render token only).
      const synced = await fetchRenderToken(rootDir);
      if (synced) {
        setupToken = synced;
        setupTokenSource = "render";
        try { await writeFile(setupTokenPath, setupToken + "\n", "utf8"); } catch { /* memory-only fallback */ }
        console.log("cms backend: using the live Render token (synced from the live backend).");
      }
    }
    if (!setupToken) {
      // Fallback only (live unreachable, or this IS the live box minting its
      // own): mint here so setup can never dead-end with no token. The office
      // push converges copies onto one file afterwards.
      setupToken = randomBytes(16).toString("hex");
      setupTokenSource = isRender ? "render-minted" : "local-minted";
      try { await writeFile(setupTokenPath, setupToken + "\n", "utf8"); } catch { /* memory-only fallback */ }
      if (!isRender) console.log("cms backend: live unreachable — minted a local token instead (claim here, or sync again on next boot).");
    }
  }
  /* Live-follow token (note 344): minted fresh on every boot, handed to the
     server code through `self` — only this process's own minute loop below
     ever learns it (see the adoptLive rpc in cms-server.js). */
  const adoptToken = "adopt-" + createHash("sha256").update(String(Date.now()) + ":" + String(Math.random()) + ":" + String(process.pid || 0)).digest("hex");
  /* Clean-deploy flag (note 433): read by the server's boot block BEFORE any
     content loads, so it must ride ahead of the server source — appended
     assignments run after the boot blocks and would arrive too late. */
  // All host-provided flags ride AHEAD of the server source: the boot blocks
  // read them at load time (cleanDeploy clears the store on boot; the hash
  // override, the durable auth seed and the setup token are consumed by the
  // loadState-adjacent block). Runtime tokens (adopt, code word) are appended
  // after — handlers read them per call.
  let authSeedJs = "null";
  try {
    authSeedJs = selfObj.__authSeed ? JSON.stringify(selfObj.__authSeed) : "null";
  } catch { authSeedJs = "null"; }
  vm.runInContext("self.__cleanDeploy = " + (cleanDeploy ? "true" : "false") + ";\nself.__adminHashOverride = " + JSON.stringify(adminHashOverride) + ";\nself.__authSeed = " + authSeedJs + ";\nself.__setupToken = " + JSON.stringify(setupToken) + ";\n" + scriptSrc + "\nself.__adoptToken = " + JSON.stringify(adoptToken) + ";\nself.__codeWord = " + JSON.stringify(codeWord) + ";", sandbox, { filename: "cms-server.js" });
  const rpc = selfObj.rpc || {};
  console.log(`cms backend: running the site's own server code (${Object.keys(rpc).length} rpc methods)`);
  /* First-run setup banner (no password configured anywhere yet): the office
     types this token into the dashboard setup screen once, with a new
     password — then it burns and never prints again. This printed value IS
     the Render token (the single data/.setup-token file Render boots from) —
     local `npm run dev` prints the Render token. Never in source; served only
     through the needsSetup-gated /__setup-token sync door. */
  try {
    const st = selfObj.rpc && selfObj.rpc.setupStatus
      ? JSON.parse(selfObj.rpc.setupStatus({ conn: { id: "boot-setup-check", net: ["local", 0, 0] } }, ""))
      : null;
    if (st && st.ok && st.needsSetup) {
      if (setupToken) {
        console.log("cms backend: NO OFFICE PASSWORD YET — first-run setup needed (no default password ships).");
        console.log(`cms backend: RENDER SETUP TOKEN (only token — same on local + Render): ${setupToken}`);
        console.log(`cms backend: copy-paste line (token only): ${setupToken}`);
        console.log(isRender
          ? "cms backend: open the LIVE /admin in a browser, choose first-run setup, and enter the Render setup token above"
          : "cms backend: open the /admin served by THIS backend (http://localhost:5173/admin), choose first-run setup, and enter the Render setup token above");
        console.log("cms backend: then set a password of 8+ characters. It carries to every deploy by itself — set it ONCE here, never on two copies.");
      } else if (isRender) {
        // Almost unreachable (Render mints like any copy) — only when the
        // disk write failed AND no file existed. Setup stays closed
        // (claimSetup answers "no-token") until the rebuild that carries
        // data/.setup-token lands.
        console.log("cms backend: NO OFFICE PASSWORD YET — and no setup token on this copy (minting failed).");
        console.log("cms backend: run `npm run dev` locally once (it mints + prints the setup token), push, and rebuild — then claim setup once on the office copy.");
      } else {
        console.log("cms backend: NO OFFICE PASSWORD YET — setup token unavailable (data/.setup-token unreadable and minting failed).");
      }
      /* One token for every copy: the office-minted file rides the normal
         auto-push lane, so Render boots with this same token instead of
         minting its own (Render never mints). One-shot builds/bakes (no
         follow flag) schedule nothing — a stray timer here once held a build
         open. */
      if (opts && opts.follow) {
        try { notePublished(rootDir); } catch { /* serving never waits on git */ }
      }
    } else if (st && st.ok && !st.needsSetup) {
      /* A password exists (setup claimed, or a dashboard change landed):
         the stable token is dead weight — drop it so no old log line can
         confuse anyone later. */
      try { await unlink(setupTokenPath); } catch { /* already gone */ }
    }
  } catch { /* the dashboard setup screen says the same thing */ }
  /* The store may be newer than the file (a password change since the last
     push): sync the file up at once so the next deploy carries it. A file
     updated here schedules its own commit — a disk ahead of git heals the
     repo without another password change. */
  try {
    if (await persistAuthFile()) {
      try {
        notePublished(rootDir);
      } catch { /* the next save retries */ }
    }
  } catch { /* the next save retries */ }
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
       above still covers saves. A first-run setup or dashboard password
       change rides the same fast lane: the auth file commits within seconds
       so the next deploy carries the hash with no manual step. */
    try {
      if ((method === "publish" || method === "adoptLive" || method === "undoPublish" || method === "rollback") && !isPeekCall) notePublishFast(rootDir);
      else if (method === "setMainPassword" || method === "claimSetup") notePublishFast(rootDir);
    } catch {
      /* the publish itself already landed */
    }
    /* A successful setup claim burns the stable token file too: the next boot
       mints a fresh token that the server refuses (already-set) instead of
       re-offering a dead one. A denied claim keeps the file — retry with it.
       Every outcome is logged here so the terminal says WHY a pasted token
       failed (wrong copy, already claimed, throttled) instead of only the
       browser error. Never logs the token itself. */
    if (method === "claimSetup") {
      try {
        const done = JSON.parse(typeof out === "string" ? out : JSON.stringify(out === undefined ? { ok: true } : out));
        if (done && done.ok === true) {
          /* Flush BEFORE the token unlink + PDF regen below: the report
             reader (and a fast restart/exit) must see the new password on
             disk, not the pre-claim files. */
          await flushAuthNow();
          console.log("cms backend: first-run setup claimed — office password set.");
          try { await unlink(setupTokenPath); } catch { /* already gone */ }
          refreshAdminBoard();
        } else {
          const err = (done && done.err) || "error";
          if (err === "bad-token") console.log("cms backend: setup claim denied (bad-token) — the pasted code does not match the RENDER SETUP TOKEN printed above. Use THIS backend's /admin with the token from THIS terminal; a restart prints the same one.");
          else if (err === "no-token") console.log("cms backend: setup claim denied (no-token) — this copy holds no setup token (already claimed here, or minting failed; a restart prints the token).");
          else if (err === "already-set") console.log("cms backend: setup claim denied (already-set) — an office password already exists; sign in with it instead of claiming again.");
          else if (err === "rate") console.log("cms backend: setup claim throttled (rate) — too many tries from that connection; wait ten minutes and try once with the token above.");
          else console.log(`cms backend: setup claim denied (${err}).`);
        }
      } catch { /* unparsable answer — keep the token, the office retries */ }
    }
    /* A dashboard password change is the same kind of auth event as a setup
       claim: persist it to disk before anything reads the board (the PDF
       regen in the http layers fires right after this returns), then narrate
       the posture on this terminal too. */
    if (method === "setMainPassword") {
      try {
        const done = JSON.parse(typeof out === "string" ? out : JSON.stringify(out === undefined ? { ok: true } : out));
        if (done && done.ok === true) {
          await flushAuthNow();
          console.log("cms backend: office password changed — new hash persisted (rides the next deploy by itself).");
          refreshAdminBoard();
        }
      } catch { /* persistence retries on the next save */ }
    }
    const res = { status: 200, body: typeof out === "string" ? out : JSON.stringify(out === undefined ? { ok: true } : out) };
    emitRpc(res.status, res.body);
    return res;
  }

  function attachSender(id, send) {
    senders.set(id, send);
  }

  function detachSender(id) {
    senders.delete(id);
  }

  /* Render-token sync door (GET /__setup-token): hands this copy's live token
     to a syncing office copy that holds no file yet. Returns "" unless setup
     is still open AND a token is live — so the door self-closes the moment
     the password is claimed (callers then get {ok:false}, same as a copy
     that never minted). Read-only: setupStatus never burns the rate limiter. */
  async function getSetupTokenForSync() {
    try {
      const fn = selfObj.rpc && selfObj.rpc.setupStatus;
      if (typeof fn !== "function") return "";
      const st = JSON.parse(await fn({ conn: { id: "token-sync", net: ["local", 0, 0] } }, ""));
      if (st && st.ok && st.needsSetup && /^[0-9a-f]{32}$/.test(setupToken)) return setupToken;
    } catch { /* never break serving */ }
    return "";
  }

  /* setupToken rides the return for tests (security-test.mjs claims setup
     with it) — never in source (it also rests in data/.setup-token, which
     rides git like auth.json until claimed). Served ONLY through the
     needsSetup-gated /__setup-token sync door above — never in pages. */
  return { openConn, closeConn, setConnNet, attachSender, detachSender, call, setupToken, getSetupTokenForSync };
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
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : 0;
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
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 20000) : 0;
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
   ride one commit out. Never on the live box (its own 20-minute loop owns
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
  }, 90000);
}
