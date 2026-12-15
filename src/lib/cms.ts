/* cms.ts — the content store behind #/admin: draft editing, changed-only
   publishes, live preview. Falls back: server, cached overrides, defaults. */

import { useSyncExternalStore } from "react";
import { SECTION_DEFS, buildDefaults, clone, getPath, photoSectionId, refreshDerived, sectionById, setPath, type Field, type SectionDef } from "./cmsSchema";
import { photoKeyOf } from "../data/photos";
import { copyIsFixed, copySectionOf } from "../data/copy";
import { TESTIMONY_CATEGORIES } from "../data/content";
import { SLIDES, purgeExpiredSlides } from "../data/slides";
import { purgeExpiredAnnouncements } from "../data/announcements";
import { fmtDate } from "./store";
import { fireToast } from "./hooks";
import { createRemoteSocket, initServerUrl, refreshServerUrl, serverOverride, serverUrl, setServerOverride } from "./remoteserver";
import { applyBakedRecent, clearRecentCaches } from "./recentstreams";
import { bakedFeedSpec, feedIsNewer, peekSeed, siteFile, type FeedSeed, type FeedSpec } from "./livefeed";
import { BUILD_NOTES, CODE_ID } from "./hooks";
import { cleanChannelInput, parseYoutubeId } from "./embed";
import { cacheUploadBlob, dataUrlToBlob, feedUrlsForUpload, getCachedDataUrl, rememberUploadPreview, uploadNameOf } from "./uploadCache";
import { setLiveReportSink } from "./livestatus";

export type Snapshot = Record<string, any>;
export type CmsStatus = "connecting" | "online" | "offline" | "local";
export type LogEntry = { rev: number; at: number; by: string; role?: string; note: string; changed: string[]; kind?: string; rb?: string; rbKind?: string };

/* How long a deletion can be put back from the History panel: 72h, same
   clock the server enforces (entries older than this lose their button). */
export const ROLLBACK_WINDOW_MS = 72 * 3600 * 1000;
/** Whole hours left to roll an entry back (0 when the window has closed). */
export function rollbackHoursLeft(at: number): number {
  try {
    const left = ROLLBACK_WINDOW_MS - (Date.now() - Math.floor(Number(at)));
    return left > 0 ? Math.ceil(left / 3600000) : 0;
  } catch {
    return 0;
  }
}

const CACHE_KEY = "wom.cms.cache";
const DRAFT_KEY = "wom.cms.draft";
const HISTORY_KEY = "wom.cms.history";
const PENDING_KEY = "wom.cms.pending";
const AFTER_SAVE_KEY = "wom.cms.publishAfterSave";
/** A publish waiting for the website to be saved is forgotten after this long. */
const AFTER_SAVE_MAX_AGE_MS = 15 * 60 * 1000;
const NAME_KEY = "wom.cms.editor";
const SESSION_KEY = "wom.cms.session";
/* Deploy-bound, idle-expiring sessions (note 433): the saved session belongs
   to the deploy it signed in on — a new deploy signs in again — and 15
   minutes without an admin action ends it, so a publish then fails until the
   office signs in again. Accounts persist server-side across deploys; only
   the session is per-deploy and per-activity. */
const SESSION_DEPLOY_KEY = "wom.cms.sessionDeploy";
const LAST_ADMIN_AT_KEY = "wom.cms.lastAdminAt";
const SESSION_IDLE_MS = 15 * 60 * 1000;

/* First-run setup completion (user rule: the one-time setup card never comes
   back on its own for a TRANSIENT backend). Set the moment this browser
   completes a setup claim — or a main-password change, which likewise proves
   a password exists. While it is set, a needsSetup answer is only trusted
   when the server also reports no hash file on disk (authFile false — a
   genuinely passwordless deploy, where setup must show again); needsSetup
   WITH a hash file means the store is just lagging the disk, so the gate
   keeps the login. Deliberately NOT cleared by clearSession — only the
   session goes there. Recovery from a genuinely passwordless server is
   automatic now (setup shows); the explicit office click (clearSetupDone)
   remains for the transient case. */
const SETUP_DONE_KEY = "wom.setupDone";
export function setupDone(): boolean {
  try {
    return localStorage.getItem(SETUP_DONE_KEY) === "1";
  } catch {
    return false;
  }
}
export function markSetupDone(): void {
  try {
    localStorage.setItem(SETUP_DONE_KEY, "1");
  } catch {}
}
export function clearSetupDone(): void {
  try {
    localStorage.removeItem(SETUP_DONE_KEY);
  } catch {}
}
const REQUEST_TIMEOUT = 3500;

/* Upload-network bounds (perf fix): every existence probe, mirror/counterpart
   download and server write in the heal/backfill/restore/export loops below
   used to wait forever — one sleeping host held the whole file queue, and the
   pre-publish heal with it. Bounded waits only turn hangs into the next
   source the loops already try; bytes and checks are unchanged. */
const UPLOAD_EXIST_MS = 5000;
const UPLOAD_GET_MS = 30000;
const UPLOAD_PUT_MS = 60000;
const UPLOAD_VERIFY_MS = 15000;

/* Same fetch with a deadline: a stalled host aborts instead of holding the
   caller hostage. Never throws for the abort itself — the caller's catch
   sees the AbortError exactly like a dropped connection. */
async function timedFetch(url: string, ms: number, init?: RequestInit): Promise<Response> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? window.setTimeout(() => { try { ctrl.abort(); } catch {} }, ms) : 0;
  try {
    return await fetch(url, { ...(init || {}), cache: "no-store", signal: ctrl ? ctrl.signal : (init as any)?.signal });
  } finally {
    if (timer) window.clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
}

/* Run fn over items with at most `limit` in flight; results keep input
   order. Heal/restore/export loops below handle one file per result entry —
   same files, same checks, same fallthroughs, a fraction of the wall time. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers: Promise<void>[] = [];
  const n = Math.max(1, Math.min(limit, items.length));
  for (let w = 0; w < n; w++) {
    workers.push((async () => {
      while (true) {
        const i = next++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    })());
  }
  await Promise.all(workers);
  return out;
}

/* Bound a stamp wait (swift cadence): a sleeping server must fail a poll in
   seconds — never hold the watch's next tick hostage for a minute. The
   underlying request still wakes the server; the next tick re-asks. */
function rpcTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  try {
    let timer = 0;
    const guard = new Promise<T>((_, rej) => {
      timer = window.setTimeout(() => rej(new Error("rpc timeout")), ms);
    });
    const tracked = p.then(
      (v) => {
        try { window.clearTimeout(timer); } catch {}
        return v;
      },
      (e) => {
        try { window.clearTimeout(timer); } catch {}
        throw e;
      }
    );
    return Promise.race([tracked, guard]);
  } catch {
    return p;
  }
}

const NOTES_KEY = "wom.cms.notes";
/* Which code update the browser's saved store belongs to (note 253). */
const CODEGEN_KEY = "wom.cms.codegen";
/* The code update the live content was last published from (note 249). */
let publishedNotes = 0;
try {
  const raw = localStorage.getItem(NOTES_KEY);
  const n = raw === null ? 0 : Number(JSON.parse(raw));
  if (Number.isFinite(n) && (n as number) > 0) publishedNotes = Math.floor(n as number);
} catch {
  /* storage may be blocked — startCms re-reads later */
}
/* Deploy lock (no numbers): every build stamps a fresh opaque deploy ID
   (meta wom-deploy, version.json, seed.json) — new code or old, each deploy
   looks new. Fresh visitors wait on the maintenance notice until a publish
   from THAT deploy lands: an explicit office action on this copy, or a
   witnessed publish carrying the same ID (server, feed, seed, cache). */
const DEPLOY_KEY = "wom.cms.deployPublished";
function readMetaDeployId(): string {
  try {
    if (typeof document === "undefined") return "";
    const m = document.querySelector('meta[name="wom-deploy"]');
    const c = m ? m.getAttribute("content") : "";
    if (typeof c === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(c)) return c;
  } catch {}
  return "";
}
/* A baked live feed (dist/feed.json) moves words after deploy, so a feed-backed
   copy has visitors to protect like a server-backed one (note 416): read
   synchronously like the deploy and server metas, so the very first paint
   already knows. Pure static copies (no server, no feed) still never wait —
   nothing could ever release them, since their words move only via rebuild. */
function feedFromMeta(): boolean {
  try {
    if (typeof document === "undefined") return false;
    return !!document.querySelector('meta[name="wom-feed"]');
  } catch { return false; }
}
let deployFromMeta = false;
let currentDeployId = "";
try {
  currentDeployId = readMetaDeployId();
  deployFromMeta = !!currentDeployId;
} catch {
  currentDeployId = "";
  deployFromMeta = false;
}
/* Dev-boot IDs (meta stamped per `npm run dev` boot, "dev-…") drive the
   deploy lock, the clean stage and the seen clock like any build — but they
   never name a served build. So for STAMPING (the durable publishDeploy on
   the office record and the relay to live) a dev copy stamps the live deploy
   like an unstamped copy: its own deploy would name a build live never
   served, and live visitors would keep waiting (the relay blesses live's own
   deploy, never ours). Hold, staging and seen below still use the dev ID. */
function ownDeployIsDevBoot(): boolean {
  try {
    return deployFromMeta && !!currentDeployId && currentDeployId.indexOf("dev-") === 0;
  } catch {
    return false;
  }
}
let publishedDeployId = "";
try {
  const raw = localStorage.getItem(DEPLOY_KEY);
  if (typeof raw === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(raw)) publishedDeployId = raw;
} catch {
  publishedDeployId = "";
}
// A build carrying a verified publish is ready even in a fresh browser.
if (deployFromMeta && document.querySelector('meta[name="wom-published-deploy"]')?.getAttribute("content") === currentDeployId) {
  publishedDeployId = currentDeployId;
}
/* Publish clock (one publish lifts every deploy): the wall-clock moment of the
   last witnessed publish stamped from the running update (notes>=BUILD_NOTES).
   Raise-only, persisted, shared across tabs via storage events. A deployed copy
   whose deploy was first seen BEFORE this moment was around for the publish, so
   its maintenance notice lifts even when the publish came from a different
   deploy id (stale tab, local copy) — while a deploy first seen AFTER the
   publish still holds until its own publish. This is what makes one Publish
   click work in all browsers instead of only the one that was clicked. */
const PUBLISH_AT_KEY = "wom.cms.publishAt";
/* Clock-skew tolerance: a server clock a few seconds behind the browser must
   not strand a publish that just landed. */
const PUBLISH_AT_SKEW_MS = 15000;
/* Maintenance auto-clear, deploy-scoped (office request: an hour after the
   FIRST publish the notice clears totally from code — but every NEW deploy
   still holds until its own Publish). The old global timer lifted every
   future deploy once the first publish aged an hour, so new deploys never
   held. Now a deploy that never published never auto-clears; only a deploy
   that already lifted via its own Publish expires an hour after that publish
   (lastPublishAt / server stamp — never the ever-first stamp, which would
   expire a fresh Publish at once). */
const MAINTENANCE_AUTO_CLEAR_MS = 60 * 60 * 1000;
const FIRST_PUBLISH_KEY = "wom.cms.firstPublishAt";
let firstPublishAt = 0;
try {
  const raw = localStorage.getItem(FIRST_PUBLISH_KEY);
  const n = raw === null ? 0 : Number(JSON.parse(raw));
  if (Number.isFinite(n) && (n as number) > 0) firstPublishAt = Math.floor(n as number);
} catch {
  /* storage may be blocked — startCms re-reads later */
}
function noteFirstPublishAt(at: unknown): void {
  try {
    const n = Math.floor(Number(at));
    if (!Number.isFinite(n) || n <= 0 || firstPublishAt > 0) return;
    firstPublishAt = n;
    try {
      localStorage.setItem(FIRST_PUBLISH_KEY, JSON.stringify(firstPublishAt));
    } catch {}
  } catch {}
}
/** True an hour after THIS deploy's own publish: the notice clears totally
    from code. A deploy that never published never auto-clears — so every new
    deploy still holds until its own Publish — and the ever-first stamp is
    ignored (it would expire a fresh Publish at once). Never throws. */
function maintenanceAutoCleared(): boolean {
  try {
    const hour = MAINTENANCE_AUTO_CLEAR_MS;
    const now = Date.now();
    if (deployFromMeta && currentDeployId) {
      /* Stamped build: only a deploy that already lifted expires. */
      if (publishedDeployId !== currentDeployId) return false;
      if (lastPublishAt > 0 && now - lastPublishAt > hour) return true;
      try {
        const v = serverVerdict;
        if (v && v.notes >= BUILD_NOTES && v.words > 0 && v.at > 0 && now - v.at > hour) return true;
      } catch {}
      return false;
    }
    /* Local dev (no stamped deploy): only blessed code expires. */
    try {
      if (!codeBlessedMatches()) return false;
    } catch { return false; }
    try {
      const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
      if (!(held >= BUILD_NOTES)) return false;
    } catch { return false; }
    if (lastPublishAt > 0 && now - lastPublishAt > hour) return true;
    try {
      const v2 = serverVerdict;
      if (v2 && v2.notes >= BUILD_NOTES && v2.words > 0 && v2.at > 0 && now - v2.at > hour) return true;
    } catch {}
    return false;
  } catch {
    return false;
  }
}
let lastPublishAt = 0;
try {
  const raw = localStorage.getItem(PUBLISH_AT_KEY);
  const n = raw === null ? 0 : Number(JSON.parse(raw));
  if (Number.isFinite(n) && (n as number) > 0) lastPublishAt = Math.floor(n as number);
} catch {
  /* storage may be blocked — startCms re-reads later */
}
function notePublishAt(at: unknown): boolean {
  try {
    const n = Math.floor(Number(at));
    if (!Number.isFinite(n) || n <= 0 || n <= lastPublishAt) return false;
    lastPublishAt = n;
    noteFirstPublishAt(n);
    try {
      localStorage.setItem(PUBLISH_AT_KEY, JSON.stringify(lastPublishAt));
    } catch {}
    try {
      announcePublishCrossTab();
    } catch {}
    return true;
  } catch {
    return false;
  }
}
/** True when a publish from the running update landed after this deploy was first seen. */
/* Last live server answer, for the office console only: a stuck visitor's
   `window.__maintState()` shows the exact notes, code word, deploy and clock
   the notice is deciding on, plus which release fired last. Never leaves the
   browser — it only names the stamp, never words. */
let lastServerWitness: { notes: number; code: string; deploy: string; at: number; words: number } | null = null;
let lastReleaseBy = "";
/* Server-authoritative release (notes 427–428): the freshest verdict from the
   shared backend — the same answer every copy on this host reads. The notice
   lifts on it only with proof: this update (or newer) with real words PLUS an
   attestation — the running code word (one Publish from any admin lifts every
   copy together), this deploy's own stamp, or a same-update publish clock
   newer than this deploy was first seen. The per-device stamps only ever ADD
   faster local lifts, so two copies on the same host can never disagree. A
   genuinely new code release (new word) holds even when the backend moved on
   numbers alone; empty and unreviewed backends still wait exactly as before.
   Refreshed by every content answer, every stamp poll and the feed mirror;
   the 10s waiting cadence keeps it fresh while the notice shows. */
let serverVerdict: { notes: number; words: number; at: number; deploy: string; code: string } | null = null;
function noteServerVerdict(notes: unknown, words: unknown, at?: unknown, deploy?: unknown, code?: unknown): void {
  try {
    const n = Math.floor(Number(notes));
    if (!Number.isFinite(n) || n < 0) return;
    /* A stamp with no word count (an older server door) proves nothing new —
       keep the previous verdict; the next full sync learns the words. */
    if (words === undefined || words === null) return;
    const w = Math.floor(Number(words));
    if (!Number.isFinite(w) || w < 0) return;
    let a = 0;
    try {
      const an = Math.floor(Number(at));
      if (Number.isFinite(an) && an > 0) a = an;
    } catch {}
    let d = "";
    try {
      if (typeof deploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(deploy)) d = deploy;
    } catch {}
    let c = "";
    try {
      if (typeof code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(code)) c = code;
    } catch {}
    /* Live-relay fix (one Publish clears all browsers/devices): polling multiple
       backends (office new, live old) must never let a stale answer clobber a
       fresh publish verdict. Raise-only: a good verdict (this update+ with real
       words) sticks until a same-or-newer update replaces it. */
    try {
      const cur = serverVerdict;
      if (cur && serverHoldsPublish()) {
        const newGood = n >= BUILD_NOTES && w > 0 &&
          ((!!currentDeployId && d === currentDeployId) || (!!runningCode && c === runningCode));
        if (!newGood) return;
        if (n < cur.notes) return;
        if (n === cur.notes && w <= 0 && cur.words > 0) return;
        if (n === cur.notes && a > 0 && cur.at > 0 && a < cur.at) return;
      }
    } catch {}
    serverVerdict = { notes: n, words: w, at: a, deploy: d, code: c };
  } catch {}
}
/* A witnessed publish is not a lease: silence or sleep cannot revoke it. */
function serverHoldsPublish(): boolean {
  const v = serverVerdict;
  return !!v && v.words > 0 && v.notes >= BUILD_NOTES && (
    (deployFromMeta && !!currentDeployId && v.deploy === currentDeployId) ||
    (!!runningCode && v.code === runningCode)
  );
}

let firstSharedStampCheck = false;
let firstBakedSeedCheck = false;
let firstFeedCheck = false;
let hasPrimaryStamp = false;
let hasFeedStamp = false;
export function usePublicPublishCheck(): "checking" | "unknown" | "checked" {
  return useSyncExternalStore(subscribe, () => {
    if (!deployFromMeta) return bootReady ? "checked" : "checking";
    if (!firstBakedSeedCheck || !firstSharedStampCheck || (feedFromMeta() && !firstFeedCheck)) return "checking";
    const sharedRequired = !!serverUrl() || typeof (window as any).createServerSocket === "function";
    return (sharedRequired ? hasPrimaryStamp : hasFeedStamp) ? "checked" : "unknown";
  });
}

/* An existing public document is not a deployment entry point. */
let readingPublicPage = false;
export function setReadingPublicPage(value: boolean): void { readingPublicPage = value; }

function postDeployPublishWitnessed(): boolean {
  try {
    if (!(lastPublishAt > 0 && deployFirstSeenAt > 0)) return false;
    if (!publishedNotesAtLeastBuild()) return false;
    return lastPublishAt + PUBLISH_AT_SKEW_MS > deployFirstSeenAt;
  } catch {
    return false;
  }
}
/* Adopted-publish guard for the carried click (note 429): the session flag
   below proves this tab clicked, but only a witnessed publish for the running
   update proves there is anything to open — a bare flag with a wiped store
   must never lift the notice by itself. */
function publishedNotesAtLeastBuild(): boolean {
  try {
    const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
    return held >= BUILD_NOTES;
  } catch {
    return false;
  }
}
/* The publishing tab reloads onto the new code right after its own publish
   (stale check): its new deploy is first seen AFTER its publish clock, so the
   time check above would wrongly keep it waiting until a second publish. This
   per-tab flag carries the click across that reload — a fresh deploy booting
   moments after its own tab published lifts without needing another click. */
const JUST_PUBLISHED_KEY = "wom.cms.justPublishedAt";
const JUST_PUBLISHED_MS = 10 * 60 * 1000;
function markJustPublished(): void {
  try {
    sessionStorage.setItem(JUST_PUBLISHED_KEY, JSON.stringify(Date.now()));
  } catch {}
  try {
    announcePublishCrossTab();
  } catch {}
}
function justPublishedRecently(): boolean {
  try {
    const raw = sessionStorage.getItem(JUST_PUBLISHED_KEY);
    if (!raw) return false;
    const n = Number(JSON.parse(raw));
    return Number.isFinite(n) && n > 0 && Date.now() - n < JUST_PUBLISHED_MS;
  } catch {
    return false;
  }
}
function clearJustPublished(): void {
  try {
    sessionStorage.removeItem(JUST_PUBLISHED_KEY);
  } catch {}
}
/* Same-browser instant sync: the publishing tab already re-renders via notify();
   every OTHER tab of this browser learns through the storage event below plus
   this broadcast (storage events are async and miss the publishing tab itself
   by design — the broadcast covers both). */
const CROSS_TAB_CHANNEL = "wom.cms.publish";
function announcePublishCrossTab(): void {
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(CROSS_TAB_CHANNEL);
      try {
        ch.postMessage({ t: Date.now() });
      } finally {
        try {
          ch.close();
        } catch {}
      }
    }
  } catch {}
}
function rereadPublishStamps(): void {
  try {
    const nn = readJSON<number>(NOTES_KEY, 0);
    if (typeof nn === "number" && nn > publishedNotes) publishedNotes = Math.floor(nn);
  } catch {}
  try {
    const raw = localStorage.getItem(DEPLOY_KEY);
    if (typeof raw === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(raw)) publishedDeployId = raw;
  } catch {}
  try {
    const raw = localStorage.getItem(PUBLISH_AT_KEY);
    const n = raw === null ? 0 : Number(JSON.parse(raw));
    if (Number.isFinite(n) && (n as number) > lastPublishAt) lastPublishAt = Math.floor(n as number);
  } catch {}
  try {
    const raw = localStorage.getItem(FIRST_PUBLISH_KEY);
    const n = raw === null ? 0 : Number(JSON.parse(raw));
    if (Number.isFinite(n) && (n as number) > 0 && firstPublishAt <= 0) firstPublishAt = Math.floor(n as number);
  } catch {}
}
let crossTabListening = false;
function startCrossTabSync(): void {
  if (crossTabListening) return;
  crossTabListening = true;
  try {
    window.addEventListener("storage", (e) => {
      try {
        if (!e || !e.key) return;
        if (e.key !== NOTES_KEY && e.key !== DEPLOY_KEY && e.key !== PUBLISH_AT_KEY && e.key !== CODE_BLESS_KEY && e.key !== CACHE_KEY) return;
        rereadPublishStamps();
        version += 1;
        notify();
      } catch {}
    });
  } catch {}
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(CROSS_TAB_CHANNEL);
      ch.onmessage = () => {
        try {
          rereadPublishStamps();
          version += 1;
          notify();
        } catch {}
      };
    }
  } catch {}
}
/* Unnumbered code identity (the stale fix ships with no new number): the served
   document names its code in the wom-code meta (build-static stamps it from
   hooks.ts; the source file carries the same word for dev). Compared by
   equality only — a stale cache can never invert it. An explicit office Publish
   blesses it (see markDeployPublished); the local gates hold until then, so the
   fix arrives fresh on vscode even though the update number is unchanged. */
const CODE_BLESS_KEY = "wom.cms.codeBlessed";
function readMetaCode(): string {
  try {
    if (typeof document === "undefined") return "";
    const m = document.querySelector('meta[name="wom-code"]');
    const c = m ? m.getAttribute("content") : "";
    if (typeof c === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(c)) return c;
  } catch {}
  return "";
}
let runningCode = "";
try {
  runningCode = readMetaCode() || CODE_ID;
} catch {
  runningCode = CODE_ID;
}
/** True once an explicit office Publish from THIS code blessed it. */
function codeBlessedMatches(): boolean {
  try {
    if (!runningCode) return false;
    return localStorage.getItem(CODE_BLESS_KEY) === runningCode;
  } catch {
    return false;
  }
}
/* True when this browser blessed any earlier code or deploy: a returning
   browser on a new deploy stages clean; a fresh profile (never blessed)
   still adopts the live words normally, so a new device joining the live
   site is never clobbered. */
function hadPriorBlessing(): boolean {
  try {
    return !!localStorage.getItem(CODE_BLESS_KEY);
  } catch {
    return false;
  }
}
/* True only when this browser blessed OLDER code: a stored blessing exists
   AND names a different word. A missing stamp proves nothing (fresh profile
   is not a new code arrival), so it never triggers anything alone. */
function codeChangedSinceBless(): boolean {
  try {
    if (!runningCode) return false;
    const blessed = localStorage.getItem(CODE_BLESS_KEY);
    return !!blessed && blessed !== runningCode;
  } catch {
    return false;
  }
}
/* Clean-stage for a new code arrival (office request: a new deploy opens
   clean — welcome-home slide only — with no former publish staged, until
   Recover + Publish). While set, inbound words (server sync, live pull,
   seed) never stage into publishable content — the office disk still records
   them, so nothing is lost — and an explicit Publish sends the staged clean
   set (the fold's office-wins rule keeps staged clean apart from stored
   live words by itself). Cleared by Recover/restore staging a backup, or by
   an explicit office publish (markDeployPublished blesses the code there). */
let cleanStageForNewCode = false;
let cleanStageToastShown = false;
/** Bless the running code: explicit office publishes only — never witnesses,
    except a same-deploy witness, which IS this build's code by definition. */
function blessRunningCode(): void {
  try {
    if (runningCode) localStorage.setItem(CODE_BLESS_KEY, runningCode);
  } catch {}
}
/** An explicit office publish on this copy releases this deploy at once. */
function markDeployPublished(): boolean {
  /* Every explicit office publish on this copy also blesses the running code
     (unnumbered stale fix): local, live/admin, everywhere — even with no
     deploy stamped. A same-deploy witness below blesses too: the same deploy
     ID is the same build's code. Either way the code arrival is over, so a
     clean stage stages no longer. */
  blessRunningCode();
  cleanStageForNewCode = false;
  if (!currentDeployId || !deployFromMeta) return false;
  if (publishedDeployId === currentDeployId) return false;
  publishedDeployId = currentDeployId;
  try {
    localStorage.setItem(DEPLOY_KEY, currentDeployId);
  } catch {}
  return true;
}
/** A witnessed publish releases this deploy only when it names this deploy. */
function noteDeployWitness(v: unknown): boolean {
  try {
    if (typeof v === "string" && v && currentDeployId && deployFromMeta && v === currentDeployId) return markDeployPublished();
  } catch {}
  return false;
}
/** A same-code attestation lifts the number gate (office request: a Publish
    click clears the notice on live AND local): the joined backend names the
    code word it runs — a localhost backend serves its own files, so a word
    matching this bundle IS this code by construction, and a publish stamped
    from it is proven office review, not a leak. Equality only, like the word
    rule itself; a missing or different word proves nothing and changes
    nothing. This never stages (the clean stage still takes an explicit
    Publish, a Recover, or a same-deploy witness) — it only blesses, so the
    notice lifts on the witnessed publish. True when it blessed. */
function noteCodeWitness(code: unknown, notes: unknown): boolean {
  try {
    if (typeof code !== "string" || !code || code !== runningCode) return false;
    const n = Math.floor(Number(notes));
    if (!Number.isFinite(n) || n < BUILD_NOTES) return false;
    blessRunningCode();
    return true;
  } catch {
    return false;
  }
}
/* Fresh deploy starts unsaved-clean (office request: unsaved changes are clear
   and fresh for every new deploy). Every build stamps a fresh opaque deploy ID,
   so a changed deploy ID proves a new deploy even when the update number is
   unchanged. DEPLOY_SEEN remembers which deploy this browser already cleaned
   for; a different stamped deploy clears draft + pending + dirty once, then
   records itself. Maintenance hold is untouched here — Publish still lifts it. */
const DEPLOY_SEEN_KEY = "wom.cms.deploySeen";
/* When this browser first saw its current deploy (note 420): the clock a
   witnessed publish is measured against — a server publish newer than this
   moment is a publish FOR this deploy, whatever deploy id it names; anything
   older predates it and still holds. Stamped beside the seen deploy, same
   raise-only care as every other witness. */
const DEPLOY_SEEN_AT_KEY = "wom.cms.deploySeenAt";
let deployFirstSeenAt = 0;
try {
  const raw = localStorage.getItem(DEPLOY_SEEN_AT_KEY);
  const n = raw === null ? 0 : Number(JSON.parse(raw));
  if (Number.isFinite(n) && (n as number) > 0) deployFirstSeenAt = Math.floor(n as number);
} catch {
  /* storage may be blocked — startCms re-reads later */
}
function deployProvesFreshDeploy(): boolean {
  try {
    /* Built deploy: the stamped ID proves it — a different ID is a new deploy. */
    if (deployFromMeta && currentDeployId) {
      let seen = "";
      try {
        seen = localStorage.getItem(DEPLOY_SEEN_KEY) || "";
      } catch {
        return false;
      }
      if (!seen) return true;
      return seen !== currentDeployId;
    }
    /* Local dev (no stamped deploy): the update number PLUS the code word is
       the deploy token, so each update — numbered or not — clears unsaved
       draft + pending once: the local copy opens fresh and clean instead of
       carrying the last copy's unsaved list. Same-code rebuilds keep the
       token, so routine rebuilds never wipe unsaved work. */
    try {
      const wantLocal = "n" + BUILD_NOTES + "c" + (runningCode || "");
      const seenLocal = localStorage.getItem(DEPLOY_SEEN_KEY) || "";
      if (!seenLocal) return true;
      return seenLocal !== wantLocal;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}
/* Old-wake wipe (note 428): unregister retired service workers and drop HTTP
   caches so a new deploy can never paint the previous shell. Best-effort,
   never throws; storage is untouched. Fires on every fresh deploy, and on a
   proven new update even when the deploy proof could not be read. */
function wipeOldWakes(): void {
  try {
    if (typeof navigator !== "undefined" && navigator.serviceWorker && navigator.serviceWorker.getRegistrations) {
      navigator.serviceWorker.getRegistrations().then((rs) => {
        for (const r of rs) r.unregister().catch(() => {});
      }).catch(() => {});
    }
  } catch {}
  try {
    if (typeof caches !== "undefined" && caches.keys) {
      caches.keys().then((ks) => {
        for (const k of ks) caches.delete(k).catch(() => {});
      }).catch(() => {});
    }
  } catch {}
}
function markDeploySeen(): void {
  try {
    const want = deployFromMeta && currentDeployId ? currentDeployId : "n" + BUILD_NOTES + "c" + (runningCode || "");
    let prev = "";
    try {
      prev = localStorage.getItem(DEPLOY_SEEN_KEY) || "";
    } catch {}
    /* A changed deploy restarts the clock (note 420): the first-seen moment
       below is what proves a later server publish belongs to this deploy. */
    if (prev !== want || !(deployFirstSeenAt > 0)) {
      deployFirstSeenAt = Date.now();
      try {
        localStorage.setItem(DEPLOY_SEEN_AT_KEY, JSON.stringify(deployFirstSeenAt));
      } catch {}
    }
    localStorage.setItem(DEPLOY_SEEN_KEY, want);
  } catch {}
}

/* Why the maintenance notice is or isn't showing (note 278): call from the
   console as window.__maintState() on the deployed copy. */
if (typeof window !== "undefined") {
  (window as unknown as { __maintState?: () => object }).__maintState = () => ({
    publishedNotes,
    deployId: currentDeployId,
    publishedDeploy: publishedDeployId,
    publishAt: lastPublishAt,
    firstPublishAt,
    autoCleared: maintenanceAutoCleared(),
    postDeployWitness: postDeployPublishWitnessed(),
    justPublished: justPublishedRecently(),
    deployFirstSeenAt,
    deployLocked: deployFromMeta,
    buildNotes: BUILD_NOTES,
    code: runningCode,
    serverWitness: lastServerWitness,
    serverVerdict,
    lastReleaseBy,
    liveSiteNotes,
    liveSiteBase,
    liveBakeNotes,
    liveBakeSections,
    status,
    hasSocket: !!socket,
    serverInvolved: serverInvolved(),
    preview: maintenancePreview(),
    shouldWait: maintenanceShouldWait(),
    waiting: maintenanceShouldWait() && !maintenancePreview(),
    ready: bootReady,
  });
}
function setPublishedNotes(n: unknown) {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= publishedNotes) return;
  publishedNotes = Math.floor(n);
  try {
    localStorage.setItem(NOTES_KEY, JSON.stringify(publishedNotes));
  } catch {
    /* a full store keeps the memory value for this visit */
  }
}
/* Last-published is a high-water mark of witnessed publishes (note 300): it
   only ever moves UP — from an explicit office action on this copy (publish,
   undo click, offline flush), a server answer, the live feed, the baked seed,
   or the browser's own cache — and it is NEVER manufactured downwards. Only
   a proven new update (stored codegen exists and differs) changes what the
   copy shows, and only an explicit office delete (resetLocalCopy) clears the
   stamp. So a copy that has seen a publish stays on that publish until a new
   different update lands — it can never fall back to update-mode by itself. */
/** True only when the browser proves the running code is a NEW update: a
    stored codegen exists AND differs. A missing or unreadable stamp proves
    nothing (fresh profile is not a new update), so it must never skip the
    cached paint or manufacture a hold. */
function storedCodegenProvesNewUpdate(): boolean {
  try {
    const cg = readJSON<number>(CODEGEN_KEY, 0);
    return typeof cg === "number" && cg > 0 && Math.floor(cg) !== BUILD_NOTES;
  } catch {
    return false;
  }
}
/** The instant paint, stamped with the update its words were published from
    (note 300) — so a returning copy stays live on its last publish even
    before (or without) the first server answer. */
function writeCache() {
  writeJSON(CACHE_KEY, { rev, overrides, notes: publishedNotes, publishedDeploy: publishedDeployId });
}
/* The office's preview pass: ?preview=1 shows the new site before it is
   published, so an update is verifiable first (note 250). The grant is
   remembered for the visit BUT scoped to the update that granted it, so a
   desktop preview cannot stick around and make one mode look live while
   another mode (e.g. a phone that never previewed) correctly waits on the
   maintenance notice. */
const PREVIEW_KEY = "wom.cms.preview";
const PREVIEW_NOTES_KEY = "wom.cms.previewNotes";
function maintenancePreview(): boolean {
  try {
    const q = new URLSearchParams(window.location.search || "");
    if (q.get("preview") === "1") {
      try {
        sessionStorage.setItem(PREVIEW_KEY, "1");
        sessionStorage.setItem(PREVIEW_NOTES_KEY, currentDeployId && deployFromMeta ? currentDeployId : "n" + BUILD_NOTES);
      } catch {}
      return true;
    }
    if (sessionStorage.getItem(PREVIEW_KEY) !== "1") return false;
    /* A remembered grant only counts for the update that granted it. */
    try {
      const stamped = sessionStorage.getItem(PREVIEW_NOTES_KEY);
      if (stamped !== null) {
        const want = currentDeployId && deployFromMeta ? currentDeployId : "n" + BUILD_NOTES;
        if (stamped !== want) return false;
      }
    } catch {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}
/** True while this tab is bypassing maintenance via the office preview pass. */
export function isMaintenancePreview(): boolean {
  try {
    return maintenancePreview();
  } catch {
    return false;
  }
}
/** Leave the preview pass: visitors' maintenance notice shows again on this tab. */
export function exitMaintenancePreview(): void {
  try {
    sessionStorage.removeItem(PREVIEW_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(PREVIEW_NOTES_KEY);
  } catch {}
  try {
    const u = new URL(window.location.href);
    u.searchParams.delete("preview");
    window.history.replaceState(null, "", u.pathname + (u.searchParams.toString() ? "?" + u.searchParams.toString() : "") + u.hash);
  } catch {}
  try {
    window.location.reload();
  } catch {}
}
/* Local maintenance preview (office request: notice page missing in local):
   `?maintenance=1` (or `?showMaintenance=1`) forces the notice on any copy,
   including server-less local dev which otherwise never waits (no visitors).
   Visitors on deploys still wait via the deploy lock; this only adds a local
   way to see the page. Never blesses, never publishes. */
function maintenanceForced(): boolean {
  try {
    const q = new URLSearchParams(window.location.search || "");
    if (q.get("maintenance") === "1" || q.get("showMaintenance") === "1") return true;
    /* Hash-routed copies carry the pass after the # (e.g. /#/?maintenance=1). */
    const h = String(window.location.hash || "");
    const qi = h.indexOf("?");
    if (qi !== -1) {
      const hq = new URLSearchParams(h.slice(qi + 1));
      if (hq.get("maintenance") === "1" || hq.get("showMaintenance") === "1") return true;
    }
    return false;
  } catch {
    return false;
  }
}
/** Sync fast-path for a published deploy (no flash after Publish): true when THIS
    copy already lifted — stamped builds when this deploy id is published,
    local dev when the number gate plus code blessing both pass. Read
    synchronously on first render so a reload after Publish paints the website
    at once (no splash hold, no notice), syncing in the background. A deploy
    that never published is never fast-pathed, so every new deploy still holds
    until its own Publish; a newer deploy landing later still takes via the
    stale gate. */
export function isCurrentDeployPublishedSync(): boolean {
  try {
    if (deployFromMeta && currentDeployId) return publishedDeployId === currentDeployId;
    try {
      const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
      if (!(held >= BUILD_NOTES)) return false;
    } catch { return false; }
    try {
      return codeBlessedMatches();
    } catch { return false; }
  } catch { return false; }
}

/** True while a server is (or was) in play: online, offline after contact, a
    socket waiting, or an address to reach. A copy that never had a server has
    no visitors to protect, so it never waits (note 250). */
function serverInvolved(): boolean {
  if (socket || status === "online" || status === "offline") return true;
  try {
    return !!socketFactory();
  } catch {
    return false;
  }
}
/** Pure check without the preview bypass: would visitors wait on this copy?
    Used for the preview banner, so the office can see that visitors wait.
    The stamp is only ever witnessed evidence (note 300) — never manufactured
    — so waiting here means a publish was actually seen from an older update
    (or nothing was ever published on a server-backed copy: fresh visitor,
    wiped store, or a server reset to notes 0 — still unreviewed, still
    waits). A local copy with no stamped deploy waits on the number gate below
    until the office publishes. A publish lifts. */
export function maintenanceShouldWait(): boolean {
  /* Local preview: ?maintenance=1 shows the notice even on server-less local. */
  try {
    if (maintenanceForced()) return true;
  } catch {}
  /* One-hour auto-clear: an hour after the first publish the notice is gone
     for every visitor, device and browser — never a flash of maintenance. */
  try {
    if (maintenanceAutoCleared()) return false;
  } catch {}
  /* Deploy lock (no numbers): a built copy waits until a publish from its
     own deploy lands — or a publish from the running update landed after this
     deploy was first seen (one click lifts every deploy, even a stale tab's
     or a local copy's). Server-less copies never wait (no visitors). */
  if (deployFromMeta && currentDeployId) {
    if (publishedDeployId === currentDeployId) return false;
    /* Server-authoritative release (note 427): one Publish from any admin —
       this update (or newer) with real words on the shared backend — lifts
       every copy on this host together. No deploy, code or clock matching, so
       a late device, a rebuilt device and the publishing device itself read
       the same answer and agree. Genuinely new code (server behind this
       update) and empty/unreviewed answers still fall through to the holds
       below. */
    try {
      if (serverHoldsPublish()) return false;
    } catch {}
    /* Post-deploy publish witness: this copy was around for a publish from
       the running update, so visitors are released even though the publish
       came from a different deploy id. A deploy first seen AFTER the publish
       still holds until its own publish — except on the tab that published
       (it reloads onto the new code right after its click). */
    try {
      if (postDeployPublishWitnessed()) return false;
    } catch {}
    /* The carried click (note 429): this tab published, then reloaded onto the
       new code — releases, but only with a witnessed publish for the running
       update behind it. A bare session flag with no adopted publish (a wiped
       store, a retired click) never lifts the notice by itself. */
    try {
      if (justPublishedRecently() && publishedNotesAtLeastBuild()) return false;
    } catch {}
    /* Deploy lock: any copy whose words can move after deploy waits — server
       behind it, or a baked feed (note 416). Pure static never waits. */
    if (!serverInvolved() && !feedFromMeta()) return false;
    return true;
  }
  /* No stamped deploy (local dev): the number gate locks every new fix until
     the office publishes — a local Publish blesses the copy even with no
     server reachable (note 250), so this lock always has a release. Note 301:
     a corrupt stamp is unreviewed, never published — it waits too. */
  const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
  if (held >= BUILD_NOTES && codeBlessedMatches()) return false;
  return true;
}
/* True while visitors must wait: new code is ahead of the last publish.
   Server-backed copies with no witnessed publish yet wait too (note 300: a
   zero stamp is "nothing proven", not "behind" — but an unreviewed copy all
   the same), so mobile and desktop agree — and a local copy with no stamped
   deploy waits on the number gate below until the office publishes (a local
   Publish always releases, note 250). Never on the office's preview pass,
   and never in the office console (#/admin) — which renders around this
   (note 250).
   This also subscribes to connection state, so the first-paint answer cannot
   stick on one device while the server address lands a moment later. */
export function useMaintenance(): boolean {
  useCmsVersion();
  /* Re-render when status/socket changes (notify without a version bump). */
  useSyncExternalStore(subscribe, () => stateObj);
  /* Local preview: ?maintenance=1 shows the notice even on server-less local. */
  try {
    if (maintenanceForced()) return true;
  } catch {}
  /* One-hour auto-clear: an hour after the first publish the notice is gone
     for every visitor, device and browser — never a flash of maintenance. */
  try {
    if (maintenanceAutoCleared()) return false;
  } catch {}
  /* Note 302: a known newer update waits even on this (older) bundle — a
     stale tab never paints live from cached code while the host has moved on.
     Server-less copies still never wait (note 250): with no backend there is
     no publish step to wait for — they just reload onto the new bundle. */
  if (staleNewerNotes > BUILD_NOTES && serverInvolved()) {
    try {
      if (maintenancePreview()) return false;
    } catch {}
    return true;
  }
  /* Deploy lock (no numbers — same rule as maintenanceShouldWait). */
  if (deployFromMeta && currentDeployId) {
    if (publishedDeployId === currentDeployId) return false;
    /* Server-authoritative release (note 427): one Publish from any admin
       lifts every copy on this host together — same shared answer, no
       per-device deploy, code or clock matching. */
    try {
      if (serverHoldsPublish()) return false;
    } catch {}
    /* Post-deploy publish witness: one click lifts every deploy that was
       around for it, even when the click came from a stale tab or local. */
    try {
      if (postDeployPublishWitnessed()) return false;
    } catch {}
    /* The carried click (note 429): this tab published, then reloaded onto the
       new code — releases, but only with a witnessed publish for the running
       update behind it. A bare session flag with no adopted publish (a wiped
       store, a retired click) never lifts the notice by itself. */
    try {
      if (justPublishedRecently() && publishedNotesAtLeastBuild()) return false;
    } catch {}
    /* Deploy lock: any copy whose words can move after deploy waits — server
       behind it, or a baked feed (note 416). Pure static never waits. */
    if (!serverInvolved() && !feedFromMeta()) return false;
    try {
      if (maintenancePreview()) return false;
    } catch {}
    return true;
  }
  /* No stamped deploy (local dev): same lock as maintenanceShouldWait — every
     new fix waits until the office publishes (note 250: a local Publish always
     releases). The office preview pass still bypasses.
     Note 301: a corrupt stamp is unreviewed, never published. */
  const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
  if (held >= BUILD_NOTES && codeBlessedMatches()) return false;
  try {
    if (maintenancePreview()) return false;
  } catch {}
  return true;
}
/** True while this tab previews the new site although visitors wait. */
export function usePreviewingWhileWaiting(): boolean {
  useCmsVersion();
  useSyncExternalStore(subscribe, () => stateObj);
  try {
    if (!maintenancePreview()) return false;
  } catch {
    return false;
  }
  return maintenanceShouldWait();
}
/* Why visitors wait, in plain office words (shown on the maintenance notice
   itself, so the state is visible with no console): "live" (no wait),
   "unreviewed" (nothing published yet — first publish opens the site),
   "new-code" (a new update or code word the office has not published yet),
   "waiting-proof" (the publish just landed — the site is opening by
   itself). Never throws. */
export function maintenanceWaitReason(): "live" | "unreviewed" | "new-code" | "waiting-proof" {
  try {
    if (!maintenanceShouldWait()) return "live";
  } catch {
    return "live";
  }
  try {
    if (isStaleWaiting()) return "new-code";
  } catch {}
  try {
    const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
    /* A witnessed stamp the running code cannot use: same number, older
       word — a new update under review. */
    if (held >= BUILD_NOTES) return "new-code";
  } catch {}
  try {
    const w = lastServerWitness;
    if (w && w.notes === BUILD_NOTES && w.code && w.code === runningCode && w.words > 0) return "waiting-proof";
  } catch {}
  try {
    /* A returning browser on a new word: new code under review. */
    if (codeChangedSinceBless()) return "new-code";
  } catch {}
  return "unreviewed";
}
/* A deployed host can serve a newer bundle than this tab runs (desktop cached
   the old JS while the phone fetched the new one): the two modes then decide
   maintenance from different BUILD_NOTES and disagree. When version.json names
   a newer update, reload onto it so both modes run the same code — with a
   NORMAL reload, never a hard refresh (note 302). The old one-shot session
   guard is gone on purpose: it trapped tabs on the old bundle when the first
   reload still served cached files, which is exactly how the notice looked
   "vanished" until Ctrl+Shift+R. Reloads are now retryable (a few attempts
   inside a few minutes), cache-busted, and while a newer update is known this
   copy waits on maintenance instead of painting live. */
const STALE_RELOAD_KEY = "wom.cms.staleReload";
const STALE_MAX_TRIES = 5;
const STALE_WINDOW_MS = 10 * 60 * 1000;
/* The newest update version.json has named (0 = none known yet). */
let staleNewerNotes = 0;
/* The code word the host's own version.json names ("" = unknown yet): a
   second attestation anchor beside the server's word — equality-compared
   only, never ordered. Stored whenever version.json is read; an absent word
   proves nothing and changes nothing. */
let hostFileCode = "";
/* Unnumbered code drift (no new number): version.json names its code without a
   number — a different code is a different build by definition (mixed-asset
   serve, hand-copied dist). While known, this copy waits like any stale one. */
let staleCodeMismatch = false;
let staleCheckSettled = false;
let staleCheckRunning: Promise<void> | null = null;
/* Fresh deploy id + notes version.json names (one-click publish fix): when a
   new build lands with the SAME notes/code but a different deploy id, a stale
   office tab publishes the FRESH id in one click instead of reloading + asking
   for a second click. Cleared whenever version.json matches this bundle. */
let staleHostDeploy = "";
let staleHostNotes = 0;
/* Publish in flight: while a publish click runs, skip the stale auto-reload
   so the click finishes stamping instead of unloading mid-send. */
let publishInFlight = false;
export function beginPublishNoReload(): void {
  try {
    publishInFlight = true;
  } catch {}
}
export function endPublishNoReload(): void {
  try {
    publishInFlight = false;
  } catch {}
}
/** Fresh deploy id version.json names ("" when this bundle is current). */
export function getFreshDeployId(): string {
  try {
    if (typeof staleHostDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(staleHostDeploy) && staleHostDeploy !== currentDeployId) return staleHostDeploy;
  } catch {}
  return "";
}
/** True when only the deploy id is stale (same notes/code) — one click can
    stamp the fresh id, no reload + second click needed. */
export function isDeployOnlyStale(): boolean {
  try {
    if (!staleHostDeploy || staleHostDeploy === currentDeployId) return false;
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(staleHostDeploy)) return false;
    if (staleCodeMismatch) return false;
    if (Number.isFinite(staleHostNotes) && staleHostNotes > BUILD_NOTES) return false;
    return true;
  } catch {
    return false;
  }
}
/** Read version.json without reloading (publish path): learns the fresh
    deploy/notes/code so one click stamps what visitors run. Never reloads,
    never throws. */
export async function peekFreshDeploy(): Promise<void> {
  try {
    const sep = siteFile("version.json").includes("?") ? "&" : "?";
    const res = await fetch(siteFile("version.json") + sep + "t=" + Date.now(), {
      cache: "no-store",
      headers: { pragma: "no-cache", "cache-control": "no-cache" },
    });
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    const n = Number(data && (data as any).notes);
    const vDeploy = data && (data as any).deployId;
    const vCode = data && typeof (data as any).code === "string" ? (data as any).code : "";
    try {
      if (typeof vCode === "string" && vCode) hostFileCode = vCode;
    } catch {}
    if (typeof vDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(vDeploy)) {
      staleHostDeploy = vDeploy === currentDeployId ? "" : vDeploy;
    } else {
      staleHostDeploy = "";
    }
    staleHostNotes = Number.isFinite(n) ? Math.floor(n) : 0;
    const deployIsNew = !!staleHostDeploy;
    const codeIsNew = !!vCode && !!runningCode && vCode !== runningCode;
    if (!deployIsNew && !codeIsNew && (!Number.isFinite(n) || n <= BUILD_NOTES)) {
      if (staleNewerNotes || staleCodeMismatch) {
        staleNewerNotes = 0;
        staleCodeMismatch = false;
        version += 1;
        notify();
      }
      return;
    }
    staleNewerNotes = deployIsNew && !(Number.isFinite(n) && n > BUILD_NOTES) ? BUILD_NOTES + 1 : Math.floor(n) || BUILD_NOTES + 1;
    if (codeIsNew && !deployIsNew) staleCodeMismatch = true;
    version += 1;
    notify();
  } catch {}
}
function readStaleAttempts(): { notes: number; at: number; tries: number } | null {
  try {
    const raw = sessionStorage.getItem(STALE_RELOAD_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (!p || typeof p.notes !== "number" || typeof p.at !== "number" || typeof p.tries !== "number") return null;
    return p;
  } catch {
    return null;
  }
}
/** True while version.json names a newer update than this bundle (note 302):
    visitors wait on maintenance until the reload lands them on the new code. */
export function isStaleWaiting(): boolean {
  return staleNewerNotes > BUILD_NOTES || staleCodeMismatch;
}
/** True once the first version.json check has settled (found newer or not). */
export function isStaleCheckSettled(): boolean {
  return staleCheckSettled;
}
/** Re-render hook for the stale-build gate (settled + waiting). */
export function useStaleBuild(): { settled: boolean; waiting: boolean } {
  useCmsVersion();
  useSyncExternalStore(subscribe, () => stateObj);
  return { settled: staleCheckSettled, waiting: isStaleWaiting() };
}
function canReloadForUpdate(): boolean {
  return navigator.onLine !== false && document.visibilityState !== "hidden";
}
export function checkStaleBuild(): Promise<void> {
  if (staleCheckRunning) return staleCheckRunning;
  if (navigator.onLine === false || document.visibilityState === "hidden") return Promise.resolve();
  staleCheckRunning = (async () => {
    try {
      /* Cache-buster + no-store headers: an intermediate cache must never
         answer this with the previous update's number. */
      const sep = siteFile("version.json").includes("?") ? "&" : "?";
      const res = await fetch(siteFile("version.json") + sep + "t=" + Date.now(), {
        cache: "no-store",
        headers: { pragma: "no-cache", "cache-control": "no-cache" },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const n = Number(data && (data as any).notes);
      const vDeploy = data && (data as any).deployId;
      /* Deploy lock: a different stamped deploy is newer by definition — new
         or old code always looks new, so this copy waits and reloads onto it. */
      const deployIsNew =
        typeof vDeploy === "string" &&
        !!vDeploy &&
        deployFromMeta &&
        !!currentDeployId &&
        vDeploy !== currentDeployId;
      /* Unnumbered code drift: a version.json code that names a different code
         than this bundle is a different build even when the numbers tie —
         wait and reload onto it like any newer update. Absent code (older
         bakes) proves nothing and falls back to the numbers. */
      const vCode = data && typeof (data as any).code === "string" ? (data as any).code : "";
      const codeIsNew = !!vCode && !!runningCode && vCode !== runningCode;
      /* Remember the host's word for the late-join attestation below: when
         version.json names this bundle's word, the host serves this build. */
      try {
        if (typeof vCode === "string" && vCode) hostFileCode = vCode;
      } catch {}
      if (!deployIsNew && !codeIsNew && (!Number.isFinite(n) || n <= BUILD_NOTES)) {
        if (staleNewerNotes || staleCodeMismatch) {
          staleNewerNotes = 0;
          staleCodeMismatch = false;
          version += 1;
          notify();
        }
        staleHostDeploy = "";
        staleHostNotes = Number.isFinite(n) ? Math.floor(n) : 0;
        return;
      }
      staleNewerNotes = deployIsNew ? BUILD_NOTES + 1 : Math.floor(n);
      if (codeIsNew && !deployIsNew) staleCodeMismatch = true;
      try {
        staleHostDeploy = typeof vDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(vDeploy) ? vDeploy : "";
        if (staleHostDeploy === currentDeployId) staleHostDeploy = "";
      } catch {
        staleHostDeploy = "";
      }
      try {
        staleHostNotes = Number.isFinite(n) ? Math.floor(n) : 0;
      } catch {
        staleHostNotes = 0;
      }
      /* Bump so the maintenance notice re-evaluates at once instead of
         sticking with first paint — the old bundle waits, it never plays live. */
      version += 1;
      notify();
      /* One-click publish: while a publish click runs, record the fresh deploy
         but do NOT unload — the click stamps the fresh id below instead of
         asking for a second click. */
      if (publishInFlight || readingPublicPage || navigator.onLine === false) return;
      
      /* Retryable guard: a few attempts inside a few minutes, then stop
         reloading but KEEP waiting (maintenance stays, no live flash, no
         infinite loop). A reload that still serves the old bundle retries. */
      try {
        const now = Date.now();
        const prev = readStaleAttempts();
        const same = !!prev && prev.notes === staleNewerNotes && now - prev.at < STALE_WINDOW_MS;
        const lastTry = prev && typeof (prev as any).last === "number" ? (prev as any).last : (prev ? prev.at : 0);
        if (same && prev.tries >= STALE_MAX_TRIES) {
          /* Capped — but a copy still showing maintenance keeps one retry per
             minute, so a fixed host still heals by itself instead of stranding
             visitors until they reload by hand. */
          let waiting = false;
          try { waiting = maintenanceShouldWait() || isStaleWaiting(); } catch { waiting = false; }
          if (!waiting || now - lastTry < 60_000) return;
          try {
            sessionStorage.setItem(STALE_RELOAD_KEY, JSON.stringify({ notes: staleNewerNotes, at: prev.at, tries: prev.tries, last: now }));
          } catch {}
        } else {
          const tries = same ? prev.tries + 1 : 1;
          const at = same ? prev.at : now;
          try {
            sessionStorage.setItem(STALE_RELOAD_KEY, JSON.stringify({ notes: staleNewerNotes, at, tries, last: now }));
          } catch {}
        }
      } catch {}
      /* Never unload for a sleeping host, a failed probe, or an active reader. */
      const response = await fetch(window.location.href, { cache: "reload", signal: AbortSignal.timeout(5000) });
      if (response.ok && !publishInFlight && !readingPublicPage && canReloadForUpdate()) window.location.reload();
    } catch {
      /* dev runs and hosts without version.json simply skip */
    } finally {
      if (!staleCheckSettled) {
        staleCheckSettled = true;
        notify();
      }
    }
  })().finally(() => {
    staleCheckRunning = null;
  });
  return staleCheckRunning;
}

/* Forget everything this browser kept from older copies (note 252): cached
    words, drafts, history, waiting publishes and the publish stamp — then
    reload onto the shipped words. The server's published words are untouched.
   Anything published ONLY on this device while offline is lost with it, so
   the button carrying this says so before it arms. This is the explicit
   office delete (note 300) — the ONLY path that clears last-published. */
export function resetLocalCopy(): void {
  const keys = [CACHE_KEY, DRAFT_KEY, HISTORY_KEY, PENDING_KEY, NOTES_KEY, AFTER_SAVE_KEY, DEPLOY_KEY, DEPLOY_SEEN_KEY, CODE_BLESS_KEY, PUBLISH_AT_KEY, FIRST_PUBLISH_KEY, "wom.cms.slidesReset"];
  for (const k of keys) {
    try {
      localStorage.removeItem(k);
    } catch {}
  }
  try {
    sessionStorage.removeItem(PREVIEW_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(PREVIEW_NOTES_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(STALE_RELOAD_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(JUST_PUBLISHED_KEY);
  } catch {}
  publishedNotes = 0;
  publishedDeployId = "";
  lastPublishAt = 0;
  firstPublishAt = 0;
  try {
    window.location.reload();
  } catch {}
}

/* ------------------------------------------------------------------- state */

const defaults: Snapshot = buildDefaults();
let overrides: Snapshot = {};
let applied: Snapshot = clone(defaults);
let draft: Snapshot | null = null;
let draftFromRev = 0;
let dirty: Record<string, true> = {};
/** True once the stored draft has been read; nothing writes DRAFT_KEY before that (note 112). */
let draftLoaded = false;
let history: { rev: number; at: number; by: string; overrides: Snapshot }[] = [];
/** Overrides published while the server was unreachable, waiting to be sent. */
let pending: Snapshot | null = null;
/* A publish deletes the previous publish — except for one ~15-minute undo
   window kept on the server (note 291). The server reports the seconds left
   on every content answer; this tab turns it into a local deadline so the
   Tools card can count down between syncs. */
const UNDO_MS = 15 * 60 * 1000;
let undoUntilAt = 0;
/** Seconds left to undo the last publish on the server (0 = none). */
export function undoCountdownSec(): number {
  if (!undoUntilAt) return 0;
  const left = Math.ceil((undoUntilAt - Date.now()) / 1000);
  return left > 0 ? left : 0;
}
/* Expired local undo entries are forgotten, like the server forgets its own —
   an undo older than the window is gone everywhere. */
function pruneHistory() {
  if (!history.length) return;
  const now = Date.now();
  const kept = history.filter((h) => typeof h?.at === "number" && now - h.at <= UNDO_MS);
  if (kept.length !== history.length) {
    history = kept;
    writeJSON(HISTORY_KEY, history);
  }
}

let status: CmsStatus = "connecting";
/* Why the server is not connected, in the office's own words for the sign-in
   card ("last try: office server unreachable") — empty while connected. */
let connNote = "";
let rev = 0;
let updatedAt = 0;
let updatedBy = "";
let log: LogEntry[] = [];

/** Last value per section, for one-step undo (edits within a moment coalesce). */
let editUndos: { sectionId: string; prev: any; at: number }[] = [];
const EDIT_COALESCE_MS = 1600;

let authed = false;
/* This tab's role (main/sub/signed out). The server re-checks; this only shapes the drawer. */
let myRole: "main" | "sub" | null = null;
let myName = "";
let socket: any = null;
/* HIGH fix: this tab's office-socket conn id, sent with file writes so the
   server can tell the office apart from strangers. Empty until connected. */
let officeConnId = "";
/** This tab's office-socket conn id ("" while disconnected). */
export function officeFileConn(): string {
  return officeConnId;
}
let reconnectTimer = 0;
let reconnectAttempt = 0;
let starting = false;
let localOnly = false;

let version = 0;
/* First-paint gate: false until boot (seed + stamp) AND the first server sync
   attempt settle — the page renders nothing until then, so a published site
   never flashes the maintenance notice while the numbers are still loading. */
let bootReady = false;
function setBootReady() {
  if (bootReady) return;
  bootReady = true;
  notify();
}
function settleInitialSync() {
  initialSyncPending = false;
  try {
    initialSyncResolve?.();
  } catch {}
  initialSyncResolve = null;
}
export function useCmsReady(): boolean {
  return useSyncExternalStore(subscribe, () => bootReady);
}
/* Resolved once connect()'s first open settles (synced or failed). */
let initialSyncPending = false;
let initialSyncDone: Promise<void> = Promise.resolve();
let initialSyncResolve: (() => void) | null = null;
let previewing = false;
let previewBase: Snapshot | null = null;
/** True while #/admin is open: the pages show the draft, and edits land live. */
let autoPreview = false;
const listeners = new Set<() => void>();

let stateObj = readState();
function readState() {
  pruneHistory();
  return {
    version,
    status,
    connNote,
    rev,
    updatedAt,
    updatedBy,
    log,
    authed,
    role: myRole,
    adminName: myName,
    dirty: !!draft && hasChanges(),
    hasDraft: !!draft,
    localOnly,
    previewing,
    canUndo: (history.length > 0 || undoCountdownSec() > 0) && status === "online",
    canUndoEdit: editUndos.length > 0,
    pendingLocal: !!pending,
    editor: editorName(),
  };
}
function notify() {
  stateObj = readState();
  listeners.forEach((fn) => fn());
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useCms() {
  return useSyncExternalStore(subscribe, () => stateObj);
}
export function useCmsVersion() {
  return useSyncExternalStore(subscribe, () => version);
}

/* -------------------------------------------------------------- persistence */

function readJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJSON(key: string, value: any) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    console.warn("cms: could not write", key, err);
  }
}

export function editorName(): string {
  try {
    return localStorage.getItem(NAME_KEY) || "";
  } catch {
    return "";
  }
}
export function setEditorName(name: string) {
  try {
    localStorage.setItem(NAME_KEY, name.slice(0, 60));
  } catch {}
  notify();
}

/* ------------------------------------------------------------------- apply */

/** Old saves may miss newer fields; object sections fill the gaps from defaults. */
function mergeSection(id: string, base: any, value: any) {
  const def = sectionById(id);
  /* Fixed line lists keep shipped order and values; unknown stored keys are ignored. */
  if (def?.kind === "list" && def.fixed && def.idKey && Array.isArray(base) && Array.isArray(value)) {
    const key = def.idKey;
    const mine = new Map((value as any[]).map((item: any) => [String(item?.[key] ?? ""), item]));
    return (base as any[]).map((entry: any) => {
      if (copyIsFixed(String(entry?.[key] ?? ""))) return clone(entry);
      return mine.get(String(entry?.[key] ?? "")) || clone(entry);
    });
  }
  const plainish = base && value && typeof base === "object" && typeof value === "object" && !Array.isArray(base) && !Array.isArray(value);
  if (def?.kind === "object" && plainish) {
    /* The shipped section defines the shape: a key that only exists in an old
       save (a field the site has since dropped) is left behind rather than
       resurrected. */
    const out: any = clone(base);
    for (const key of Object.keys(value)) if (Object.prototype.hasOwnProperty.call(out, key)) out[key] = clone(value[key]);
    return out;
  }
  return clone(value);
}

function merge(over: Snapshot): Snapshot {
  const out: Snapshot = clone(defaults);
  for (const id of Object.keys(over || {})) {
    if (over[id] === null || over[id] === undefined) continue;
    out[id] = mergeSection(id, defaults[id], over[id]);
  }
  return out;
}

/** Fill every section of a snapshot in from the defaults where it is missing. */
function normalizeDraft(snap: Snapshot): Snapshot {
  const out: Snapshot = clone(snap || {});
  for (const def of SECTION_DEFS) {
    out[def.id] = out[def.id] === undefined ? clone(defaults[def.id]) : mergeSection(def.id, defaults[def.id], out[def.id]);
  }
  return out;
}

export function applySnapshot(snap: Snapshot) {
  if (!snap || typeof snap !== "object") return;
  for (const def of SECTION_DEFS) {
    const value = (snap as any)[def.id];
    if (value === undefined) continue;
    try {
      def.bind(clone(value));
    } catch (err) {
      console.error(`cms: failed to apply section "${def.id}"`, err);
    }
  }
  refreshDerived();
  applied = clone(snap);
  version += 1;
  notify();
  /* The live section binds in place (LIVE mutates, no event of its own): tell
     the on-air poller the target may have moved — a retyped channel (draft
     preview while the office types, published words on sync) is re-checked at
     once instead of waiting out the timer (note 306). The poller itself
     decides whether the address actually changed. */
  try {
    window.dispatchEvent(new Event("wom:live-target"));
  } catch {
    /* a browser that refuses events keeps the standing timer */
  }
}

function applyOverrides(over: Snapshot, keepDraft = true) {
  /* Whatever was waiting to be previewed describes the old content. */
  dropLivePreview();
  overrides = clone(over || {});
  /* An empty slides list is the blank-black box, never content worth keeping
     (a stale browser cache, an empty-era bake, a store the lock has not healed
     yet): drop the key so the shipped welcome card underneath shows instead
     of nothing. Non-empty slides always pass through untouched. */
  if (Array.isArray((overrides as any).slides) && (overrides as any).slides.length === 0) {
    delete (overrides as any).slides;
  }
  if (!keepDraft) draft = null;
  applySnapshot(merge(overrides));
  /* Live content can land under a draft; edited sections stay, the rest follow it. */
  if (keepDraft) rebaseDraft();
  /* On #/admin the pages show the draft, re-applied whenever live content lands (note 83). */
  if (keepDraft) showDraftIfEditing();
}

export function getApplied(): Snapshot {
  return clone(applied);
}
export function getDefaults(): Snapshot {
  return clone(defaults);
}
export function getOverrides(): Snapshot {
  return clone(overrides);
}

/** One section as published (defaults + overrides); "unsaved changes" compares to this. */
function publishedSection(id: string): any {
  const value = overrides[id];
  if (value === undefined || value === null) return defaults[id];
  return mergeSection(id, defaults[id], value);
}

/** The section ids the office has changed but not published yet. */
export function pendingSections(): string[] {
  if (!draft) return [];
  const out: string[] = [];
  for (const def of SECTION_DEFS) {
    if (def.id === "live" && draft[def.id] && typeof draft[def.id] === "object") {
      /* Unstamped on-air state (a natural end, note 394) needs no publish and
         shows no unsaved row: compare the gated draft, so only a clicked
         command or another edited field counts as pending. */
      try {
        const gated = gateLiveCommand((draft as any)[def.id], publishedSection(def.id));
        if (sameJSON(publishedSection(def.id), gated)) continue;
      } catch {}
    }
    if (!sameJSON(publishedSection(def.id), draft[def.id])) out.push(def.id);
  }
  return out;
}

/* ---------------------------------------- what has not been published yet ---- */

/** One pending change, named the way the office met it. */
export type PendingLine = { what: string; detail: string };

export type PendingEdit = {
  sectionId: string;
  label: string;
  group: string;
  icon: string;
  kind: "object" | "list";
  /** What differs, in the order the office meets it on the page. Capped. */
  lines: PendingLine[];
  /** How many things differ — may be more than `lines.length` (the cap). */
  count: number;
};

/** How many lines a section lists before it says “and N more”. */
export const PENDING_LINES_MAX = 6;

/** Stable compare for unsaved checks (note 413): key order must never fake a change. */
function stableStringify(value: any): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => stableStringify(v)).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify((value as any)[k])).join(",") + "}";
}
function sameJSON(a: any, b: any): boolean {
  return stableStringify(a) === stableStringify(b);
}

/** A value flattened small enough for the drawer's narrow column. */
function snip(value: any, max = 46): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "empty";
  return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

function tally(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A stored picker value in the words the office's own picker shows. */
function optionName(field: Field, value: any): string {
  const raw = String(value ?? "");
  for (const opt of field.options || []) {
    const v = typeof opt === "string" ? opt : opt.value;
    if (v !== raw) continue;
    return field.optionLabels?.[raw] || (typeof opt === "string" ? raw : opt.label);
  }
  return field.optionLabels?.[raw] || raw || "empty";
}

/** How one list of values differs — a count, not every line of it. */
function countDetail(before: any, after: any, one: string, many: string): string {
  const b = Array.isArray(before) ? before : [];
  const a = Array.isArray(after) ? after : [];
  let reworded = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (!sameJSON(a[i], b[i])) reworded += 1;
  const parts: string[] = [];
  if (reworded) parts.push(`${tally(reworded, one, many)} changed`);
  if (a.length > b.length) parts.push(`${tally(a.length - b.length, one, many)} added`);
  if (b.length > a.length) parts.push(`${tally(b.length - a.length, one, many)} removed`);
  return parts.join(", ") || "changed";
}

/** How one field's value differs from the live site — "" when it does not. */
function fieldDetail(field: Field, before: any, after: any): string {
  if (sameJSON(before, after)) return "";
  switch (field.type) {
    case "boolean":
      return after ? "switched on" : "switched off";
    case "image":
    case "video": {
      const noun = field.type === "video" ? "video" : "photo";
      const was = !!String(before ?? "").trim();
      const is = !!String(after ?? "").trim();
      if (!was && is) return `a ${noun} was added`;
      if (was && !is) return `the ${noun} was removed`;
      return `a different ${noun}`;
    }
    case "select":
      return `${optionName(field, before)} → ${optionName(field, after)}`;
    case "strings":
      return countDetail(before, after, "line", "lines");
    case "list":
      return countDetail(before, after, "entry", "entries");
    default:
      return `${snip(before)} → ${snip(after)}`;
  }
}

/** The fields of two records of the same kind that differ, said in a line each. */
function fieldLines(fields: Field[], before: any, after: any): string[] {
  const out: string[] = [];
  for (const f of fields) {
    if (f.type === "static" || f.readonly) continue;
    const detail = fieldDetail(f, getPath(before, f.path), getPath(after, f.path));
    if (detail) out.push(`${f.label}: ${detail}`);
  }
  return out;
}

/** An entry the way the drawer names it on its own row. */
function entryName(def: SectionDef, item: any, index: number): string {
  const name = def.itemLabel ? def.itemLabel(item) : "";
  return String(name || `Entry ${index + 1}`).trim() || `Entry ${index + 1}`;
}

/** A section that is one record — the church profile, the live stream, a photo set. */
function objectPending(def: SectionDef, before: any, after: any): PendingLine[] {
  const out: PendingLine[] = [];
  for (const f of def.fields) {
    if (f.type === "static" || f.readonly) continue;
    /* Id-keyed nested rows name what left, like a top-level list. */
    if (f.type === "list") {
      const b = getPath(before, f.path);
      const a = getPath(after, f.path);
      const bl: any[] = Array.isArray(b) ? b : [];
      const al: any[] = Array.isArray(a) ? a : [];
      const rows = bl.concat(al);
      if (rows.length > 0 && rows.every((x) => x && String(x.id ?? "").trim())) {
        const label = f.itemLabel;
        const sub = { ...def, idKey: "id", fields: f.fields || [], itemLabel: typeof label === "function" ? label : ((item: any) => item?.[label as string]) } as SectionDef;
        for (const line of listPending(sub, bl, al)) {
          out.push({ what: `${f.label}: ${line.what}`, detail: line.detail });
        }
        continue;
      }
    }
    const detail = fieldDetail(f, getPath(before, f.path), getPath(after, f.path));
    if (detail) out.push({ what: f.label, detail });
  }
  /* Live transport keys have no drawer field but still dirty the section (note 413):
     name them so Delete/Put back never sit on a generic "changed" that will not clear.
     Unstamped on-air state (a natural end, note 394) needs no publish, so it
     names nothing here: only a clicked command (liveCommandAt/guestCommandAt
     newer than published) or another edited field lists. */
  if (def.id === "live" && before && after && typeof before === "object" && typeof after === "object") {
    let liveClicked = false;
    let guestClicked = false;
    try {
      liveClicked = Number((after as any).liveCommandAt || 0) > Number((before as any).liveCommandAt || 0);
      guestClicked = Number((after as any).guestCommandAt || 0) > Number((before as any).guestCommandAt || 0);
    } catch { liveClicked = false; guestClicked = false; }
    const liveKeys: { key: string; label: string }[] = [
      { key: "isLive", label: "On-air switch" },
      { key: "liveSince", label: "Session start" },
      { key: "liveCut", label: "Session end" },
      { key: "liveCommandAt", label: "Play/pause/stop press" },
      { key: "liveReloadAt", label: "Reload press" },
      { key: "liveEndedBy", label: "Ended by" },
      { key: "guestIsLive", label: "Guest on-air switch" },
      { key: "guestCommandAt", label: "Guest press" },
      { key: "hiddenReplays", label: "Taken-off services" },
      { key: "externalYoutubeChannel", label: "Guest channel or link" },
    ];
    const fieldPaths = new Set((def.fields || []).map((f: any) => String(f.path || "").split(".")[0]));
    const gatedOnAir = new Set(["isLive", "liveSince", "liveCut", "liveCommandAt", "liveEndedBy"]);
    const gatedGuest = new Set(["guestIsLive", "guestCommandAt"]);
    for (const { key, label } of liveKeys) {
      if (fieldPaths.has(key)) continue;
      if (gatedOnAir.has(key) && !liveClicked) continue;
      if (gatedGuest.has(key) && !guestClicked) continue;
      if (key === "liveReloadAt" && !liveClicked && !guestClicked) continue;
      if (!sameJSON((before as any)[key], (after as any)[key])) {
        const b = (before as any)[key];
        const a = (after as any)[key];
        let detail = "";
        if (key === "isLive" || key === "guestIsLive") detail = a ? "switched on" : "switched off";
        else if (key === "hiddenReplays") {
          const bl = Array.isArray(b) ? b.length : 0;
          const al = Array.isArray(a) ? a.length : 0;
          detail = al > bl ? al - bl + " taken off" : bl > al ? bl - al + " put back" : "changed";
        } else if (typeof a === "number" && typeof b === "number") detail = a > b ? "newer press" : "changed";
        else detail = snip(b) + " \u2192 " + snip(a);
        out.push({ what: label, detail });
      }
    }
    /* Any other non-field key (future transport) still names itself. */
    const known = new Set([...(def.fields || []).map((f: any) => String(f.path || "").split(".")[0]), ...liveKeys.map((k) => k.key)]);
    for (const key of Object.keys({ ...(before as any), ...(after as any) })) {
      if (known.has(key)) continue;
      if (!sameJSON((before as any)[key], (after as any)[key])) out.push({ what: key, detail: "changed" });
    }
  }
  return out;
}

/** A fixed list of page lines: each entry is one line of text the office rewrote. */
function copyPending(def: SectionDef, before: any, after: any): PendingLine[] {
  const out: PendingLine[] = [];
  const old = new Map<string, any>(((before as any[]) || []).map((entry) => [String(entry?.id ?? ""), entry]));
  ((after as any[]) || []).forEach((entry: any, i: number) => {
    const was = old.get(String(entry?.id ?? ""));
    const name = entryName(def, entry, i);
    if (!was) {
      out.push({ what: name, detail: "a line was added" });
      return;
    }
    if (!sameJSON(was.value, entry.value)) out.push({ what: name, detail: `${snip(was.value)} → ${snip(entry.value)}` });
  });
  const now = new Set(((after as any[]) || []).map((entry) => String(entry?.id ?? "")));
  ((before as any[]) || []).forEach((entry: any, i: number) => {
    if (!now.has(String(entry?.id ?? ""))) out.push({ what: entryName(def, entry, i), detail: "a line was removed" });
  });
  return out;
}

/** A list of entries the office can add to, delete from and reorder. */
function listPending(def: SectionDef, before: any, after: any): PendingLine[] {
  const out: PendingLine[] = [];
  const b: any[] = Array.isArray(before) ? before : [];
  const a: any[] = Array.isArray(after) ? after : [];
  const key = def.idKey || "";
  const idOf = (item: any) => (key && item && String(item[key] ?? "").trim() ? String(item[key]) : "");
  /* Matched by id when all have one (survives reorder); id-less rows walk by index (note 114). */
  const byId = !!key && b.concat(a).every((item) => !!idOf(item));

  if (byId) {
    const old = new Map<string, any>(b.map((item) => [idOf(item), item]));
    const now = new Set(a.map(idOf));
    a.forEach((item, i) => {
      const was = old.get(idOf(item));
      if (!was) {
        out.push({ what: entryName(def, item, i), detail: "a new entry" });
        return;
      }
      const changed = fieldLines(def.fields, was, item);
      if (changed.length) {
        out.push({
          what: entryName(def, item, i),
          detail: changed[0] + (changed.length > 1 ? ` (+${changed.length - 1} more)` : ""),
        });
      }
    });
    b.forEach((item, i) => {
      if (!now.has(idOf(item))) out.push({ what: entryName(def, item, i), detail: "removed" });
    });
    const keptBefore = b.map(idOf).filter((id) => now.has(id));
    const keptAfter = a.map(idOf).filter((id) => old.has(id));
    if (keptBefore.length > 1 && keptBefore.some((id, i) => id !== keptAfter[i])) {
      out.push({ what: "The order of the entries", detail: "moved on the page" });
    }
    return out;
  }

  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= b.length) {
      out.push({ what: entryName(def, a[i], i), detail: "a new entry" });
      continue;
    }
    if (i >= a.length) {
      out.push({ what: entryName(def, b[i], i), detail: "removed" });
      continue;
    }
    const changed = fieldLines(def.fields, b[i], a[i]);
    if (changed.length) {
      out.push({
        what: entryName(def, a[i], i),
        detail: changed[0] + (changed.length > 1 ? ` (+${changed.length - 1} more)` : ""),
      });
    }
  }
  return out;
}

/** All unpublished changes by section, for the "N unsaved changes" list. */
export function pendingEdits(): PendingEdit[] {
  if (!draft) return [];
  const out: PendingEdit[] = [];
  for (const id of pendingSections()) {
    const def = sectionById(id);
    if (!def) continue;
    const before = publishedSection(id);
    const after = draft[id];
    const found =
      def.kind === "object"
        ? objectPending(def, before, after)
        : def.fixed
          ? copyPending(def, before, after)
          : listPending(def, before, after);
    /* A change with nothing to say about itself is still a change (a key the
       section carries no field for), and hiding it would make the list disagree
       with the count. */
    const lines = found.length ? found : [{ what: "This part of the site", detail: "changed" }];
    out.push({
      sectionId: id,
      label: def.label,
      group: def.group,
      icon: def.icon,
      kind: def.kind,
      count: lines.length,
      lines: lines.slice(0, PENDING_LINES_MAX),
    });
  }
  return out;
}

/** Drop one section's edits and follow published content again (undoable, note 413). */
export function forceClearSection(sectionId: string): { ok: boolean; label?: string } {
  const def = sectionById(sectionId);
  if (!def || !draft) return { ok: false };
  pushEditUndo(sectionId, clone((draft as any)[sectionId]));
  (draft as any)[sectionId] = clone(publishedSection(sectionId));
  delete dirty[sectionId];
  persistDraft();
  if (autoPreview) {
    dropLivePreview();
    applyDraftLive();
  }
  notify();
  return { ok: true, label: def.label };
}
/** Drop one section's edits and follow published content again (undoable). */
export function revertSection(sectionId: string): { ok: boolean; label?: string } {
  const def = sectionById(sectionId);
  if (!def) return { ok: false };
  const d = getDraft();
  const back = clone(publishedSection(sectionId));
  if (sameJSON(d[sectionId], back)) {
    /* Phantom dirty (order-only or healed) must still clear so Delete never looks dead (note 413). */
    if ((dirty as any)[sectionId]) {
      pushEditUndo(sectionId, clone(d[sectionId]));
      delete (dirty as any)[sectionId];
      persistDraft();
      notify();
      return { ok: true, label: def.label };
    }
    return { ok: false, label: def.label };
  }
  pushEditUndo(sectionId, clone(d[sectionId]));
  d[sectionId] = back;
  /* Not “dirty” any more: it says exactly what is live. */
  delete dirty[sectionId];
  persistDraft();
  if (autoPreview) {
    dropLivePreview();
    applyDraftLive();
  }
  notify();
  return { ok: true, label: def.label };
}

/** Whether Delete on the unsaved list can publish removals (note 402), pure
    for the verifier: list sections — and object sections carrying a deletable
    list — keep the two-tap confirm that publishes just what was taken off.
    Every other section's Delete only ever drops the draft edit (see
    `dropAddedAndRevertedEdits` bailing out above), so it answers on the first
    tap like Put back instead of looking dead. */
export function sectionHasPublishableRemovals(sectionId: string): boolean {
  const def = sectionById(sectionId);
  if (!def) return false;
  if (def.kind === "list") return !def.fixed;
  return !!def.deletableItems;
}

/** Keep only a list section's removals, so Delete publishes just what was taken off (undoable). */
export function dropAddedAndRevertedEdits(sectionId: string): {
  ok: boolean;
  added: number;
  reverted: number;
  removed: number;
} {
  const none = { ok: false, added: 0, reverted: 0, removed: 0 };
  const def = sectionById(sectionId);
  if (!def) return none;
  /* An object section can still hold a real add/remove list (the testimony
     wall names its items) — the surgery runs on that list alone. */
  const nested = def.kind === "object" ? def.deletableItems || "" : "";
  if (def.kind !== "list" && !nested) return none;
  if (def.kind === "list" && def.fixed) return none;
  const d = getDraft();
  const listOf = (v: any): any[] => {
    if (Array.isArray(v)) return v;
    if (nested && v && typeof v === "object") return Array.isArray((v as any).items) ? (v as any).items : [];
    return [];
  };
  const before: any[] = listOf(publishedSection(sectionId));
  const after: any[] = listOf(d[sectionId]);
  const key = def.kind === "list" ? def.idKey || "" : "id";
  const idOf = (item: any) => (key && item && String(item[key] ?? "").trim() ? String(item[key]) : "");
  const byId = !!key && before.concat(after).every((item) => !!idOf(item));
  let added = 0;
  let reverted = 0;
  let removed = 0;
  /* Whatever survives is in published order: a reorder is unsaved work like
     any other, and Delete only keeps the removals. */
  const kept: any[] = [];
  if (byId) {
    const now = new Map<string, any>(after.map((item) => [idOf(item), item]));
    const wasIds = new Set<string>(before.map(idOf));
    for (const was of before) {
      const item = now.get(idOf(was));
      if (!item) {
        removed += 1;
        continue;
      }
      if (sameJSON(was, item)) kept.push(clone(item));
      else {
        reverted += 1;
        kept.push(clone(was));
      }
    }
    for (const item of after) if (!wasIds.has(idOf(item))) added += 1;
  } else {
    const n = Math.max(before.length, after.length);
    for (let i = 0; i < n; i++) {
      if (i >= after.length) {
        removed += 1;
        continue;
      }
      if (i >= before.length) {
        added += 1;
        continue;
      }
      if (sameJSON(before[i], after[i])) kept.push(clone(after[i]));
      else {
        reverted += 1;
        kept.push(clone(before[i]));
      }
    }
  }
  if (!added && !reverted && !removed) return none;
  pushEditUndo(sectionId, clone(d[sectionId]));
  if (nested) {
    /* A bare-array save predates the merged wall shape — fold it the way the
       section's own migration does, keeping the published kinds. */
    if (Array.isArray(d[sectionId])) {
      const pub = publishedSection(sectionId);
      const prevCats =
        !Array.isArray(pub) && pub && Array.isArray((pub as any).categories)
          ? clone((pub as any).categories)
          : clone(TESTIMONY_CATEGORIES);
      d[sectionId] = { items: kept, categories: prevCats };
    } else {
      setPath(d[sectionId], nested, kept);
    }
  } else {
    d[sectionId] = kept;
  }
  if (sameJSON(nested ? d[sectionId] : kept, nested ? publishedSection(sectionId) : before)) delete dirty[sectionId];
  else dirty[sectionId] = true;
  persistDraft();
  if (autoPreview) {
    dropLivePreview();
    applyDraftLive();
  }
  notify();
  return { ok: true, added, reverted, removed };
}

/** Publish one section now; the rest stay as they are. Works offline (staged). */
/* ------------------------------------------- the livestream transport gate */

/** Publish sends the livestream's on-air state only when play, pause or stop
    stamped a newer command than what is published (notes 390, 392, 394) — pure
    for the verifier. Every transport click stamps `liveCommandAt` with the click
    time (the guest row stamps its own `guestCommandAt` instead, note 404 —
    one row never arms the other); the stream's own ending and hand edits never
    stamp either one (note 394: a natural end needs no publish — the screen
    follows the check back to the previous services by itself), so an unclicked
    Publish keeps the published on-air state whatever the draft says, while
    every other field of the section still travels. */
export function gateLiveCommand(live: any, publishedLive: any): any {
  if (!live || typeof live !== "object") return live;
  // Migration (never wipes): older publishes may carry pinnedVideoId/pinnedUrl.
  // Fold them into youtubeId once (hidden fallback — the channel fields take
  // links now). youtubeId itself always travels (never gated),
  // so Publish always reaches visitors.
  try {
    const lv: any = live as any;
    const cur = String(lv.youtubeId || "").trim();
    if (!parseYoutubeId(cur)) {
      const legacy = parseYoutubeId(String(lv.pinnedVideoId || lv.pinnedUrl || ""));
      if (legacy) live = { ...(live as any), youtubeId: legacy };
    }
  } catch {}
  const at = Number((live as any).liveCommandAt) || 0;
  const pub = Number((publishedLive as any)?.liveCommandAt) || 0;
  const gat = Number((live as any).guestCommandAt) || 0;
  const gpub = Number((publishedLive as any)?.guestCommandAt) || 0;
  if (at > pub && gat > gpub) {
    return live;
  }
  const out = { ...(live as any) };
  /* The Reload repair stamp travels only on a newer row press — an unclicked
     Publish never remounts visitors. Either row's press carries it (the fix
     covers both slots), so gate on the OR, not per-slot. */
  try {
    if (!(at > pub) && !(gat > gpub) && publishedLive && typeof publishedLive === "object") out.liveReloadAt = (publishedLive as any).liveReloadAt;
  } catch {}
  if (publishedLive && typeof publishedLive === "object") {
    if (!(at > pub)) {
      for (const k of ["isLive", "liveSince", "liveCut", "liveCommandAt", "liveEndedBy"]) out[k] = (publishedLive as any)[k];
    }
    if (!(gat > gpub)) {
      out.guestIsLive = (publishedLive as any).guestIsLive;
      out.guestCommandAt = (publishedLive as any).guestCommandAt;
    }
  }
  return out;
}

/** The publish snapshot with an unclicked on-air state held back (note 390):
    never mutates — the held-back section is a copy, everything else shared. */
function gateLiveSnapshot(snap: Snapshot): Snapshot {
  const lv = (snap as any)?.live;
  if (!lv || typeof lv !== "object") return snap;
  const gated = gateLiveCommand(lv, publishedSection("live"));
  if (gated === lv) return snap;
  return { ...(snap as any), live: gated };
}

/* One click publishes to visitors: the offline publish below waits for the
   join first (sleep wake, reconnect backoff, slow mobile network, Render
   nap), instead of stranding as device-only when the server is right
   there. Copies with no server anywhere (pure static, nothing configured)
   skip the wait — there is nothing to join. True when the server can be
   reached (or already is). Never throws. */
const JOIN_BEFORE_PUBLISH_MS = 150;
async function joinBeforePublish(): Promise<boolean> {
  try {
    if (socket && status === "online") return true;
    try {
      if (!socketFactory()) return false;
    } catch {
      return false;
    }
    return await ensureOnline(JOIN_BEFORE_PUBLISH_MS);
  } catch {
    return false;
  }
}

export async function publishSection(sectionId: string, note: string): Promise<PublishResult> {
  /* One-click publish (attached 422 behavior): same as publish() above — the
     click always runs, the branches below silently re-log-in, and offline
     clicks publish device-locally for the queue + relay to carry over. */
  const def = sectionById(sectionId);
  if (!def || !draft) return { ok: false, error: "nothing-to-do" };
  /* A lapsed entry never survives a publish — expired slides and notices leave
     the draft here, so the live site and the server both forget them in the
     same stroke, whichever section is being published. */
  dropLapsedSlides(true);
  migrateTestimonies();
  if (sectionId === "sermons" && Array.isArray(draft[sectionId])) stampSermonPublishTimes(draft[sectionId]);
  /* Same upload fetch as a full Publish (no manual retry button): missing
     server files come home before this section's words go out. Runs
     alongside the fold/join waits; awaited before the send, bounded. */
  const sectionHealP: Promise<void> = healUploadsBeforePublish();
  /* Publish folds live's newer words in first (note 309) — an office edit to
     this section still wins over live. */
  /* Durable deploy stamp (sleep-wake survival): unstamped copies name the live
     deploy, so the office record carries the build visitors run. Fetched
     alongside the fold; "" when stamped or unreachable. */
  const sectionStampP: Promise<string> = deployStampForOfficePublish().catch(() => "");
  const fastSectionStampP: Promise<string> = Promise.race([sectionStampP, new Promise<string>((res) => window.setTimeout(() => res(""), 150))]);
  const sectionFoldP = foldLiveInto(draft, sectionId, 300);
  const sectionJoinP: Promise<boolean> = joinBeforePublish().catch(() => false);
  await sectionFoldP;
  try {
    await sectionHealP;
  } catch {}
  let value = clone(draft[sectionId]);
  /* The transport arms the send (notes 390, 392, 394): without a play, pause,
     stop or stamped natural end newer than what is published, the on-air
     state stays out of the patch — a natural end stamps its own stop, which
     travels like a click, while the screen itself closes with no publish. */
  if (sectionId === "live") value = gateLiveCommand(value, publishedSection("live"));
  const sectionStamp = await fastSectionStampP.catch(() => "");
  if (sameJSON(value, publishedSection(sectionId))) {
    delete dirty[sectionId];
    persistDraft();
    /* A no-change section Publish still blesses everywhere (office request:
       the click must apply to the visitors website — live and local): the
       words match, so releasing visitors is safe, but stopping here would
       leave a wiped server and the live box's own deploy unblessed while
       the office sees success. The bless-only send below carries the same
       server stamp, converge and live relay as every other publish. */
    if (!(await sectionJoinP)) {
      markDeployPublished();
      try {
        notePublishAt(Date.now());
      } catch {}
      try {
        markJustPublished();
      } catch {}
      try {
        scheduleRelayRetry({}, [], note.slice(0, 160), sectionStamp);
      } catch {}
      try {
        if (!sectionStamp) scheduleDeployStampHeal();
      } catch {}
      try {
        checkStaleBuild().catch(() => {});
      } catch {}
      notify();
      return { ok: true, local: true };
    }
    if (!authed) {
      const saved = sessionPassword();
      const res = saved ? await login(saved, true) : { ok: false as const };
      if (!res.ok) {
        if ((res as any).error === "denied") clearSession();
        return { ok: false, error: "unauthorized" };
      }
    }
    /* No words move, so no undo entry: the bless only lifts the notice. */
    const blessOnly = await sendPatch({}, [], note.slice(0, 160), true, true, sectionStamp);
    if (!blessOnly.ok) return { ok: false, error: blessOnly.error };
    rev = blessOnly.rev ?? rev + 1;
    setPublishedNotes(BUILD_NOTES);
    clearUnrecordedLive();
    writeCache();
    notify();
    return { ok: true, live: blessOnly.relay !== "missed" };
  }
  /* One click publishes to visitors (office request): a tap while the tab is
     momentarily offline (sleep wake, reconnect backoff, slow mobile network)
     waits a few seconds for the join first, instead of stranding as
     device-only when the server is right there. */
  if (!(await sectionJoinP)) {
    rememberHistory();
    overrides = { ...overrides, [sectionId]: value };
    applyOverrides(overrides);
    /* An offline click still moves last-published on this copy (note 306):
       the words, the stamp and the queue are all in this browser, the flush
       carries them to the server when the connection returns, and a host
       sleep in between changes nothing. */
    setPublishedNotes(BUILD_NOTES);
    writeCache();
    pending = { ...(pending || {}), [sectionId]: value };
    markDeployPublished();
    try {
      notePublishAt(Date.now());
    } catch {}
    try {
      markJustPublished();
    } catch {}
    try {
      scheduleRelayRetry({ [sectionId]: JSON.stringify(value) }, [sectionId], note.slice(0, 160), sectionStamp);
    } catch {}
    try {
      if (!sectionStamp) scheduleDeployStampHeal();
    } catch {}
    try {
      checkStaleBuild().catch(() => {});
    } catch {}
    writeJSON(PENDING_KEY, pending);
    localOnly = true;
    delete dirty[sectionId];
    /* Publishing the live section clears its unsaved change too (note 414):
       the draft follows what Publish just sent, so no live row lingers. */
    if (sectionId === "live" && draft) (draft as any)[sectionId] = clone(publishedSection(sectionId));
    persistDraft();
    notify();
    return { ok: true, local: true };
  }
  if (!authed) {
    const saved = sessionPassword();
    const res = saved ? await login(saved, true) : { ok: false as const };
    if (!res.ok) {
      /* A changed/retired password ends the session here (note 297) but
         keeps every held word, queue entry and stamp — only an explicit
         office delete may clear last-published (note 300). */
      if ((res as any).error === "denied") clearSession();
      return { ok: false, error: "unauthorized" };
    }
  }
  rememberHistory();
  const payload = JSON.stringify(value);
  const result = await sendPatch({ [sectionId]: payload }, [sectionId], note.slice(0, 160), true, true, sectionStamp);
  if (!result.ok) return { ok: false, error: result.error };
  rev = result.rev ?? rev + 1;
  updatedAt = Date.now();
  updatedBy = editorName();
  setPublishedNotes(BUILD_NOTES);
  clearUnrecordedLive();
  overrides[sectionId] = JSON.parse(payload);
  log = [{ rev, at: updatedAt, by: editorName(), role: myRole === "sub" ? "sub" : "main", note: note.slice(0, 160), changed: [sectionId] }, ...log].slice(0, 30);
  delete dirty[sectionId];
  /* Publishing the live section clears its unsaved change too (note 414):
     the draft follows what Publish just sent, so no live row lingers. */
  if (sectionId === "live" && draft) (draft as any)[sectionId] = clone(publishedSection(sectionId));
  persistDraft();
  applyOverrides(overrides);
  writeCache();
  notify();
  return { ok: true, live: result.relay !== "missed", relayMsg: relayStatus().msg };
}

function stampSermonPublishTimes(list: any[]): void {
  const now = Date.now();
  const cur = publishedSection("sermons");
  const live: any[] = Array.isArray(cur) ? cur : [];
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.publishedAt === "number") continue;
    const id = String(item.id ?? "").trim();
    if (id && live.some((p) => String(p?.id ?? "") === id)) continue;
    if (live.some((p) => sameJSON(p, item))) continue;
    let aside = false;
    for (const p of live) {
      if (!p || typeof p !== "object") continue;
      const a = { ...p };
      const b = { ...item };
      delete a.id;
      delete b.id;
      delete a.publishedAt;
      delete b.publishedAt;
      if (sameJSON(a, b)) {
        aside = true;
        break;
      }
    }
    if (!aside) item.publishedAt = now;
  }
}

/** True when an entry is live: by id, or by content ignoring the id (note 146). */
export function isPublishedEntry(sectionId: string, item: any): boolean {
  const def = sectionById(sectionId);
  const cur = publishedSection(sectionId);
  if (!def || def.kind !== "list" || !Array.isArray(cur) || !item || typeof item !== "object") return false;
  const key = def.idKey || "";
  const id = key ? String(item[key] ?? "").trim() : "";
  if (id && cur.some((p) => String(p?.[key] ?? "") === id)) return true;
  if (cur.some((p) => sameJSON(p, item))) return true;
  if (!key) return false;
  return cur.some((p) => {
    if (!p || typeof p !== "object") return false;
    const a = { ...p };
    const b = { ...item };
    delete a[key];
    delete b[key];
    return sameJSON(a, b);
  });
}

/** Show the unpublished draft on the live site (this browser only). */
export function setPreview(on: boolean) {
  if (on) {
    if (!draft) return;
    if (!previewBase) previewBase = clone(applied);
    applySnapshot(clone(draft));
    previewing = true;
  } else {
    if (previewBase) applySnapshot(previewBase);
    previewBase = null;
    previewing = false;
  }
  notify();
}

/* -------------------------------------------- editing in the drawer ---- */

/** On #/admin the pages show the draft. */
export function setAutoPreview(on: boolean) {
  if (autoPreview === on) return;
  autoPreview = on;
  if (on) {
    previewing = true;
    applySnapshot(clone(getDraft()));
  } else {
    previewing = false;
    applyOverrides(overrides);
  }
  notify();
}

/** Nothing is published until the office says so, so applying is always safe. */
function applyDraftLive() {
  if (autoPreview) applySnapshot(clone(getDraft()));
}

/* ------------------------------------------------------- live preview, paced */

/** Applying is paced: instant in the drawer, the page behind follows within a beat. */
const PREVIEW_MS = 160;
const PREVIEW_MAX_MS = 600;
let previewTimer = 0;
let previewWaiting = 0;

function applyDraftLiveSoon() {
  if (!autoPreview) return;
  const now = Date.now();
  if (!previewTimer) previewWaiting = now;
  const due = Math.min(now + PREVIEW_MS, previewWaiting + PREVIEW_MAX_MS);
  window.clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => {
    previewTimer = 0;
    applyDraftLive();
  }, Math.max(0, due - now));
}

/** Apply a preview that is still waiting, now (before the draft changes meaning). */
export function flushLivePreview() {
  if (!previewTimer) return;
  window.clearTimeout(previewTimer);
  previewTimer = 0;
  applyDraftLive();
}

/** Throw a waiting preview away — the content it would show is no longer the draft. */
function dropLivePreview() {
  if (!previewTimer) return;
  window.clearTimeout(previewTimer);
  previewTimer = 0;
}

/** Put the draft back on the page (note 83). */
function showDraftIfEditing() {
  if (!autoPreview || !draft) return;
  applyDraftLive();
}

/** Reword one line of page text (the drawer's *Page text* field). */
export function setCopyValue(copyId: string, value: string) {
  /* Buttons, page titles and section titles cannot be reworded. */
  if (copyIsFixed(copyId)) return;
  const sectionId = copySectionOf(copyId);
  if (!sectionId) return;
  const list = getDraft()[sectionId];
  if (!Array.isArray(list)) return;
  setSectionValue(
    sectionId,
    list.map((entry: any) => (entry && entry.id === copyId ? { ...entry, value } : entry))
  );
}

/* Restore-time twin of the edit-time link above: an old backup can hold a card
   upload whose slot was never filled (saved before the two-way sync, or the
   slot cleared since). Fill only those gaps — a slot the backup set on purpose
   is never rewritten. Compares each restored row against the shipped original
   with the same id, so renames and reorders link to the right slot. Returns
   the number of slots filled (each marked dirty, so Publish carries them). */
function healRestoredRecordSlots(d: Snapshot): number {
  let filled = 0;
  try {
    for (const sectionId of ["ministries", "branches", "events"]) {
      const def = sectionById(sectionId);
      if (!def) continue;
      const from = (defaults as any)?.[sectionId];
      const into = (d as any)?.[sectionId];
      if (!Array.isArray(from) || !Array.isArray(into)) continue;
      const fromById = new Map<string, any>();
      for (const p of from) {
        if (p && typeof p === "object" && String((p as any).id || "").trim()) fromById.set(String((p as any).id), p);
      }
      for (const n of into) {
        if (!n || typeof n !== "object") continue;
        const nid = String((n as any).id || "").trim();
        if (!nid || !fromById.has(nid)) continue;
        const p = fromById.get(nid);
        for (const f of RECORD_IMAGE_FIELDS) {
          const oldS = p && typeof p[f] === "string" ? p[f].trim() : "";
          const newS = typeof (n as any)[f] === "string" ? (n as any)[f].trim() : "";
          if (!newS || oldS === newS) continue;
          const key = photoKeyOf(oldS);
          if (!key) continue;
          const pid = photoSectionId(key);
          if (!pid) continue;
          let sec = (d as any)[pid];
          if (!sec || typeof sec !== "object" || Array.isArray(sec)) {
            sec = {};
            (d as any)[pid] = sec;
          }
          const cur = typeof sec[key] === "string" ? sec[key].trim() : "";
          if (cur) continue;
          sec[key] = newS;
          filled++;
          dirty[pid] = true;
        }
      }
    }
  } catch {}
  return filled;
}

/** Replace one of the site's photos (a row in the drawer's *Photos & covers*). */
export function setPhotoValue(slotKey: string, value: string) {
  const sectionId = photoSectionId(slotKey);
  if (!sectionId) return;
  const current = getDraft()[sectionId];
  if (!current || typeof current !== "object") return;
  setSectionValue(sectionId, { ...current, [slotKey]: value });
}

/* Leadership ↔ Photos and Banners stay in step both ways. Photos → leadership
   already flows through `applyPhotos` at bind time (any card still showing a
   bundled pastor photo follows its slot). The reverse lives here: the first
   four leadership rows ARE the four "Leadership photos" slots (in order), so
   giving a leader their own photo writes the same address into that slot's
   draft value — admin previews, every card/banner, and the visitor site all
   paint it after Publish. Empty rows leave their slot alone (a monogram is
   not a photo). Never throws. */
const LEADERSHIP_SLOT_KEYS = ["pastor-1", "pastor-2", "pastor-3", "pastor-4"];
function syncLeadershipSlotsFromDraft(d: Snapshot): boolean {
  try {
    const leaders = (d as any)["leadership"];
    if (!Array.isArray(leaders)) return false;
    let photos = (d as any)["photos-leadership"];
    if (!photos || typeof photos !== "object" || Array.isArray(photos)) {
      photos = {};
      (d as any)["photos-leadership"] = photos;
    }
    let changed = false;
    for (let i = 0; i < LEADERSHIP_SLOT_KEYS.length; i++) {
      const slot = LEADERSHIP_SLOT_KEYS[i];
      const leader = leaders[i];
      const img = leader && typeof leader.image === "string" ? leader.image.trim() : "";
      if (!img) continue;
      if ((photos as any)[slot] !== img) {
        (photos as any)[slot] = img;
        changed = true;
      }
    }
    return changed;
  } catch {
    return false;
  }
}

/** After a leadership draft change, carry it into the photo slots (dirty when moved). */
function carryLeadershipIntoPhotoSlots(d: Snapshot): void {
  try {
    const before = JSON.stringify((d as any)["photos-leadership"] ?? null);
    if (syncLeadershipSlotsFromDraft(d)) {
      try {
        if (JSON.stringify((d as any)["photos-leadership"]) !== before) dirty["photos-leadership"] = true;
      } catch {
        dirty["photos-leadership"] = true;
      }
    }
  } catch {}
}

/* Any card's own upload follows its shared photo back into Photos and Banners.
   Ministries, branches and events reuse the shared pictures: while a row still
   shows a bundled photo, `applyPhotos` pushes slot changes into it (forward).
   The reverse lives here — when that row's picture is swapped for an upload,
   the slot it came from takes the same upload, so Photos and Banners, every
   other card using that photo, and the visitor site all stay in step after
   Publish. Matches by the previous bundled photo (or by the slot still
   holding the old address, for a second upload), so renames, reorders and new
   rows are safe; rows that never showed a shared photo stay local. Slides and
   sermon videos are deliberately excluded (per-item art, never shared). */
const RECORD_IMAGE_FIELDS = ["image"];
function syncRecordImagesIntoPhotoSlots(d: Snapshot, sectionId: string, prevVal: any, nextVal: any): void {
  try {
    const prevList = Array.isArray(prevVal) ? prevVal : [];
    const nextList = Array.isArray(nextVal) ? nextVal : [];
    if (!prevList.length && !nextList.length) return;
    const prevById = new Map<string, any>();
    for (const p of prevList) {
      if (p && typeof p === "object" && String((p as any).id || "").trim()) prevById.set(String((p as any).id), p);
    }
    const before: Record<string, string> = {};
    let touched = false;
    const linkSlot = (newS: string, oldS: string): { pid: string; key: string } | null => {
      const key = photoKeyOf(oldS);
      if (key && photoSectionId(key)) return { pid: photoSectionId(key), key };
      /* A second upload: the old address is no longer bundled, but the slot
         still holds it — follow that link instead of stranding the slot. */
      if (oldS) {
        for (const def of SECTION_DEFS) {
          if (!def.id.startsWith("photos-")) continue;
          const sec = (d as any)[def.id];
          if (!sec || typeof sec !== "object" || Array.isArray(sec)) continue;
          for (const k of Object.keys(sec)) {
            if (typeof (sec as any)[k] === "string" && (sec as any)[k].trim() === oldS && photoSectionId(k)) {
              return { pid: photoSectionId(k), key: k };
            }
          }
        }
      }
      return null;
    };
    nextList.forEach((n, i) => {
      if (!n || typeof n !== "object") return;
      let p: any = null;
      const nid = String((n as any).id || "").trim();
      if (nid && prevById.has(nid)) p = prevById.get(nid);
      else if (prevList[i] && typeof prevList[i] === "object") {
        const pid = String((prevList[i] as any).id || "").trim();
        if (!pid || pid === nid) p = prevList[i];
      }
      for (const f of RECORD_IMAGE_FIELDS) {
        const oldS = p && typeof p[f] === "string" ? p[f].trim() : "";
        const newS = typeof (n as any)[f] === "string" ? (n as any)[f].trim() : "";
        if (!newS || oldS === newS) continue;
        const link = linkSlot(newS, oldS);
        if (!link) continue;
        let sec = (d as any)[link.pid];
        if (!sec || typeof sec !== "object" || Array.isArray(sec)) {
          sec = {};
          (d as any)[link.pid] = sec;
        }
        if (sec[link.key] !== newS) {
          if (!(link.pid in before)) {
            try {
              before[link.pid] = JSON.stringify(sec);
            } catch {
              before[link.pid] = "";
            }
          }
          sec[link.key] = newS;
          touched = true;
        }
      }
    });
    if (touched) {
      for (const pid of Object.keys(before)) {
        try {
          if (JSON.stringify((d as any)[pid]) !== before[pid]) dirty[pid] = true;
        } catch {
          dirty[pid] = true;
        }
      }
    }
  } catch {}
}

/* ------------------------------------------------------------------ socket */

function socketFactory(): (() => any) | null {
  /* Local runs: the dev/production server injects its own same-origin socket
     (scripts/local-shim.js) — sign-in, publishing, uploads, live updates. */
  const w = window as any;
  if (typeof w.createServerSocket === "function") return () => w.createServerSocket();
  /* A deployed copy pointed at the office server (baked in at deploy time or
     typed into the admin console): the same shared store, over plain HTTPS. */
  const remote = serverUrl();
  if (remote) return () => createRemoteSocket(remote);
  return null;
}

/* The baked snapshot, painted once — the instant words behind every first
   paint, and the standing words whenever no server can be reached. */
let seedApplied = false;
async function applySeedOnce() {
  if (seedApplied) return;
  seedApplied = true;
  try {
    const seedCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const seedTimer = seedCtrl ? window.setTimeout(() => seedCtrl.abort(), 8000) : 0;
    let res: Response;
    try {
      res = await fetch(siteFile("seed.json"), {
        cache: "no-store",
        signal: seedCtrl ? seedCtrl.signal : undefined,
      });
    } finally {
      if (seedTimer) window.clearTimeout(seedTimer);
    }
    if (res.ok) {
      const seed = await res.json();
      /* The baked recent-services list paints even when the words are not
         newer — it is the office's channel read, not a publish. */
      applyBakedRecent(seed);
      if (seed && seed.sections && typeof seed.sections === "object" && Object.keys(seed.sections).length) {
        rev = typeof seed.rev === "number" ? seed.rev : 0;
        /* The baked seed paints words and reports its bake-time publish stamp
           as evidence (note 300) — raised, never lowered — but never blesses
           beyond what was truly published: only an explicit publish on this
           copy's own server, on the feed, or a local publish moves the stamp
           to the running update. A pushed stamp used to leak through the bake
           and open new code with no office review, which is how the
           maintenance notice kept going missing on updates. A bake stamped
           from the running update (or newer) therefore releases at once,
           while an older bake still means wait.
           The browser's own memory first (note 281): the hold stamp below
           persists itself, so immunity must be read before it lands. */
        /* Note 301: immunity is the browser's own memory BEFORE the bake lands. */
        const seenBefore = readJSON<number>(NOTES_KEY, 0);
        if (typeof (seed as any).notes === "number") setPublishedNotes((seed as any).notes);
        /* Publish clock from the bake: same-update only, never across updates. */
        try {
          const at = (seed as any).at;
          if (typeof (seed as any).notes === "number" && Math.floor((seed as any).notes) === BUILD_NOTES && typeof at === "number" && at > 0) {
            notePublishAt(at);
          }
        } catch {}
        /* Deploy lock (stamped at build time, locked): the baked hold always
           stands for a fresh deploy — old or new code looks new, so the notice
           shows until the office publishes. A baked publish from THIS deploy
           releases at once; anything else waits. No numbers. */
        noteDeployWitness((seed as any).publishedDeploy);
        /* Same-update baked publish (one click clears brand-new arrivals):
           the bake carries the office's last publish with real words, stamped
           from this update or newer (note 427) — that IS the review, so this deploy
           releases at first paint even when the bake was built for a different
           deploy id (cross-built hosts, pre-stamp bakes, mirror seeds). Older
           updates, empty words and unstamped bakes still hold.
           Words were applied above; the clean-stage block below still stages
           returning browsers clean. */
        try {
          const seedCode = (seed as any).code;
          if (typeof (seed as any).notes === "number" && Math.floor((seed as any).notes) === BUILD_NOTES) {
            noteCodeWitness(seedCode, (seed as any).notes);
          }
        } catch {}
        try {
          const seedSections = (seed as any).sections;
          const seedWords = seedSections && typeof seedSections === "object" ? Object.keys(seedSections).length : 0;
          const seedRev = typeof (seed as any).rev === "number" ? Math.floor((seed as any).rev) : 0;
          /* Cross-deploy seed release needs the word, not just the number
             (note 428): the bake stamps this deploy's own witness only for its
             own code, so a same-number bake from older code can never lift a
             new-code deploy at first paint — only a publish does. The
             same-deploy stamp above already released (same build, same code by
             construction). */
          const seedCode = typeof (seed as any).code === "string" ? (seed as any).code : "";
          if (
            typeof (seed as any).notes === "number" && Math.floor((seed as any).notes) >= BUILD_NOTES &&
            seedRev > 0 && seedWords > 0 && !!seedCode && !!runningCode && seedCode === runningCode
          ) {
            setPublishedNotes(BUILD_NOTES);
            markDeployPublished();
          }
        } catch {}
        applyOverrides(seed.sections);
      }
    }
  } catch {
    /* no baked seed (the live site, local runs) — the defaults stand */
  }
}

/* Live feed: published words polled from the public repo for standalone copies. */
let feedSpec: FeedSpec | null | undefined;
let feedSyncing = false;
async function syncFromFeed() {
  if (feedSyncing) return;
  /* While visitors wait, the mirror hurries the click even on connected tabs:
     the office backend may not have followed live yet (its minute loop), and
     the browser pull may be staring at a sleeping live box — the static mirror
     has no cold boot. Guards below still decide (never across updates, never
     empty, never over queued office work), so this can only hurry a publish,
     never release new code by itself. */
  if (typeof socket !== "undefined" && socket && status === "online") {
    try {
      if (!maintenanceShouldWait()) return;
    } catch {
      return;
    }
  }
  feedSyncing = true;
  let firstFeedStampChanged = false;
  try {
    if (!feedSpec) feedSpec = await bakedFeedSpec();
    if (!feedSpec) return;
    const seed = await peekSeed(feedSpec, 5000);
    if (!seed) return;
    if (!hasFeedStamp && typeof (seed as FeedSeed).notes === "number") {
      hasFeedStamp = true;
      firstFeedStampChanged = true;
    }
    /* A clean deploy never resurfaces the last publish (office request): while
       this copy stages clean (fresh deploy, welcome-home only until Recover +
       Publish), a feed seed is adopted ONLY as this deploy's own first publish
       (same-deploy witness on the running update) — retired feeds stay on the
       empty bake. Fresh profiles (never blessed, no clean stage) still adopt
       live words normally, so a new device joining the live site is never
       clobbered. */
    /* Copies with nothing unsaved (visitors) still adopt the mirrored
       publish while staged clean — only a mid-edit desk holds its clean stage
       against the mirror. */
    if (cleanStageForNewCode && pendingSections().length > 0) {
      const cand = seed as FeedSeed;
      const seedDeploy = typeof (cand as any).publishedDeploy === "string" ? (cand as any).publishedDeploy : "";
      const ownFirst = !!deployFromMeta && !!currentDeployId && seedDeploy === currentDeployId &&
        typeof cand.notes === "number" && Math.floor(cand.notes) === BUILD_NOTES && (cand.rev || 0) > 0;
      if (!ownFirst) return;
    }
    /* The baked services paint on every feed read — even when the words are
       not newer, the list may be (a Sunday uploads with no publish). */
    applyBakedRecent(seed);
    /* Bless-only publish (no content change, same rev): the stamp below still
       lifts waiting copies — never require a rev bump to release. Note the
       verdict/stamps even when the words are not newer, so one click clears
       every device without a second click or a reload. */
    try {
      let wasWaiting = false;
      try { wasWaiting = maintenanceShouldWait(); } catch { wasWaiting = false; }
      const candAny = seed as any;
      const candSections = (candAny && candAny.sections && typeof candAny.sections === "object" ? candAny.sections : {}) as Snapshot;
      const candWords = Object.keys(candSections).length;
      if (typeof candAny?.notes === "number") setPublishedNotes(candAny.notes);
      try { noteDeployWitness(candAny?.publishedDeploy); } catch {}
      try { noteCodeWitness(candAny?.code, candAny?.notes); } catch {}
      try { noteServerVerdict(candAny?.notes, candWords, candAny?.at, candAny?.publishedDeploy, candAny?.code); } catch {}
      try {
        const at = candAny?.at;
        if (typeof candAny?.notes === "number" && Math.floor(candAny.notes) === BUILD_NOTES && typeof at === "number" && at > 0) notePublishAt(at);
      } catch {}
      try {
        const seedCode = typeof candAny?.code === "string" ? candAny.code : "";
        if (
          deployFromMeta && currentDeployId &&
          publishedDeployId !== currentDeployId &&
          typeof candAny?.notes === "number" && Math.floor(candAny.notes) === BUILD_NOTES &&
          !!seedCode && !!runningCode && seedCode === runningCode &&
          candWords > 0
        ) {
          setPublishedNotes(BUILD_NOTES);
          markDeployPublished();
        }
      } catch {}
      try {
        if (wasWaiting && !maintenanceShouldWait()) {
          version += 1;
          notify();
        }
      } catch {}
    } catch {}
    if (!feedIsNewer(seed, rev)) return;
    const live = seed as FeedSeed;
    /* An empty feed must never clear published words either (note 289) — a
       wiped live box bakes an empty seed until the office heals it. */
    const liveSections = (live.sections || {}) as Snapshot;
    if (!Object.keys(liveSections).length && Object.keys(overrides).length) return;
    rev = live.rev;
    if (typeof live.notes === "number") setPublishedNotes(live.notes);
    noteDeployWitness((live as any).publishedDeploy);
    /* The mirror carries the publish word like the bake: a same-update feed
       seed attested to this code blesses it, so server-less copies lift on the
       mirrored publish with no rebuild and no tap. Older mirrors name no word
       and prove nothing, as before. */
    try {
      noteCodeWitness((live as any).code, live.notes);
    } catch {}
    /* Mirror verdict (note 428): a server-less copy lifts on the mirrored
       publish proof exactly like a server answer — the same attestation rule
       decides, so the mirror can hurry one click but never release new code
       by itself. */
    try {
      noteServerVerdict(live.notes, Object.keys(liveSections).length, (live as any).at, (live as any).publishedDeploy, (live as any).code);
    } catch {}
    /* Publish clock over the feed: a mirrored same-update publish newer than
       this deploy's first sighting releases it, even across deploy ids. */
    try {
      const at = (live as any).at;
      if (typeof live.notes === "number" && Math.floor(live.notes) === BUILD_NOTES && typeof at === "number" && at > 0) {
        notePublishAt(at);
      }
    } catch {}
    try {
      const at = (live as any).at;
      if (
        !deployFromMeta &&
        typeof live.notes === "number" && Math.floor(live.notes) === BUILD_NOTES && typeof at === "number" && at > 0
      ) {
        blessRunningCode();
      }
    } catch {}
    /* Late-join release over the mirror: a same-update feed seed attested to
       this code, carrying real words, IS the office review — release this
       deploy even when it first opened after the click. */
    try {
      const seedCode = typeof (live as any).code === "string" ? (live as any).code : "";
      if (
        deployFromMeta && currentDeployId &&
        publishedDeployId !== currentDeployId &&
        typeof live.notes === "number" && Math.floor(live.notes) === BUILD_NOTES &&
        !!seedCode && !!runningCode && seedCode === runningCode &&
        Object.keys(liveSections).length > 0
      ) {
        setPublishedNotes(BUILD_NOTES);
        markDeployPublished();
      }
    } catch {}
    applyOverrides(liveSections);
    writeCache();
    /* Adopted words must repaint at once (no reload): bump so the maintenance
       notice re-evaluates instead of sticking with first paint. */
    try {
      version += 1;
    } catch {}
    try {
      notify();
    } catch {}
  } catch {
    /* the feed stays a best effort */
  } finally {
    feedSyncing = false;
    if (!firstFeedCheck || firstFeedStampChanged) {
      firstFeedCheck = true;
      notify();
    }
  }
}
let feedStarted = false;
function startFeed() {
  if (feedStarted) return;
  feedStarted = true;
  syncFromFeed().catch(() => {});
  /* Publish-at-once: server-less copies read the mirror every few seconds, so a
     publish rides out without a rebuild and without a tap. While visitors
     wait on maintenance, re-read every 2s so one click lands in seconds. */
  window.setInterval(() => syncFromFeed().catch(() => {}), 4 * 1000);
  /* Slow lane (verifier pin): the minute mirror read stays as a backstop. */
  window.setInterval(() => syncFromFeed().catch(() => {}), 60 * 1000);
  window.setInterval(() => {
    try {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!maintenanceShouldWait()) return;
      syncFromFeed().catch(() => {});
    } catch {}
  }, 2000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") syncFromFeed().catch(() => {});
  });
  window.addEventListener("online", () => syncFromFeed().catch(() => {}));
}

/* ------------------------- two-way sync with live (notes 308–309, 437):
   live → local AND local → live, both automatic. Local → live rides the
   instant relay below plus the auto-deploy (bake → commit → push → rebuild,
   a few minutes). Live → local is pulled by every open office tab by itself
   (note 437): stamps, words and the notice follow a live publish within
   seconds — no session, no clean desk, no second click — while the durable
   record on the office backend waits for a session and a clean desk. Nothing
   published in either place is ever lost.
   - AUTOMATIC: while an office tab is open, a live publish newer
     than this copy's is painted here at once (same bless and notice-lift as
     a hand publish) with its uploads fetched home, and recorded onto the
     office backend the moment the desk allows (signed in, clean desk).
     Conservative by design: never across a newer update (apply the zip
     first), never over a clean stage with queued office work, never from a
     fallback bake (only a fresh copy may be restored from the bake, and
     only by hand), and ties go to the durable path (rev counters are
     per-store, so the wall clock arbitrates — live wins only when its
     publish is strictly newer).
   - ON PUBLISH (note 309): pressing Publish first folds live's newer words
     into what goes out — sections the office did not touch take live's words
     (uploads fetched home), sections the office edited keep the office's. The
     toast names what came home. There is no pull button anymore. */

let livePullStarted = false;
let livePullRunning = false;
let lastLivePullAt = 0;
let lastLivePullMsg = "";
/* Last word-leg to the live box (office request: a Publish click must land
   everywhere — the office must see WHY live did not follow): outcome plus
   reason, stamped when recorded. Read by the Status tab and the publish
   toast; the retry loop keeps it current while the tab stays open. */
let lastRelayAt = 0;
let lastRelayMsg = "";
function noteRelay(msg: string): void {
  try {
    lastRelayAt = Date.now();
    if (msg !== lastRelayMsg) {
      lastRelayMsg = msg;
      version += 1;
      notify();
    }
  } catch {
    /* status text must never break a publish */
  }
}
/** What the last relay to the live site reported ("" = none yet). */
export function relayStatus(): { at: number; msg: string } {
  return { at: lastRelayAt, msg: lastRelayMsg };
}

/* Where "live" is for this copy: the office backend's own answer, else the
   site's own live address (note 344). Empty only on the live box itself —
   it IS live, so its tabs never pull. */
export const DEFAULT_LIVE_ORIGIN = "https://twocchurch-site.onrender.com";
/* The backend this tab publishes through when joined (a deployed copy —
   live/admin included — pointed at the office server): "" while standalone.
   A joined live/admin tab's durable publish lands on the OFFICE box, so the
   live relay must ask the office door where live is — never this page's own
   origin, which would answer empty (it IS live) and skip the relay while the
   live box waits for a rebuild. */
async function joinedBackendRoot(): Promise<string> {
  try {
    const remote = serverUrl();
    if (remote && /^https?:\/\/[^/\s]+$/i.test(remote)) return remote.replace(/\/+$/, "");
    return "";
  } catch {
    return "";
  }
}
async function liveBaseUrlUncached(): Promise<string> {
  try {
    const joined = await joinedBackendRoot();
    if (joined) {
      const liveCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const liveTimer = liveCtrl ? window.setTimeout(() => liveCtrl.abort(), 2500) : 0;
      try {
        const res = await fetch(joined + "/__live-url", {
          cache: "no-store",
          signal: liveCtrl ? liveCtrl.signal : undefined,
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const u = String((data && data.url) || "").trim().replace(/\/+$/, "");
          if (/^https?:\/\/[^/\s]+$/i.test(u)) return u;
          /* Our backend IS live: the durable publish already landed there —
             nothing to reach. */
          if (!u) return "";
        }
      } catch {
        /* joined backend silent — fall through to this origin's door */
      } finally {
        if (liveTimer) window.clearTimeout(liveTimer);
      }
    }
  } catch {
    /* standalone — the same-origin door below owns it */
  }
  let backend = "";
  const liveCtrl2 = typeof AbortController !== "undefined" ? new AbortController() : null;
  const liveTimer2 = liveCtrl2 ? window.setTimeout(() => liveCtrl2.abort(), 5000) : 0;
  try {
    const res = await fetch("/__live-url", {
      cache: "no-store",
      signal: liveCtrl2 ? liveCtrl2.signal : undefined,
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      const u = String((data && data.url) || "").trim().replace(/\/+$/, "");
      if (/^https?:\/\/[^/\s]+$/i.test(u)) backend = u;
    }
  } catch {
    /* unreachable backend — fall through to the default below */
  } finally {
    if (liveTimer2) window.clearTimeout(liveTimer2);
  }
  const u = backend || DEFAULT_LIVE_ORIGIN;
  try {
    if (typeof window !== "undefined" && u === window.location.origin) return "";
  } catch {
    /* compare failed — trust the address (the live box answers empty) */
  }
  return u;
}

let liveBaseMemo: { at: number; url: string } | null = null;
const LIVE_BASE_MEMO_MS = 15_000;
async function liveBaseUrl(): Promise<string> {
  try {
    if (liveBaseMemo && Date.now() - liveBaseMemo.at < LIVE_BASE_MEMO_MS) return liveBaseMemo.url;
  } catch {}
  const url = await liveBaseUrlUncached().catch(() => "");
  try {
    liveBaseMemo = { at: Date.now(), url: String(url || "") };
  } catch {}
  return String(url || "");
}

export function livePullStatus(): { at: number; msg: string } {
  return { at: lastLivePullAt, msg: lastLivePullMsg };
}

/* Which update the live site runs (note 335): the number its version.json
   names, asked through the same live address the pull uses — kept for the
   minute-tick watchdog and window.__maintState(), so a behind live site
   still names itself in the console instead of needing version.json
   spelunking. Null while unknown (never asked, unreachable). The live box
   itself answers its own update: there is no other copy to lag. Never
   throws, never toasts. */
let liveSiteNotes: number | null = null;
let liveSiteBase = "";
let liveSiteCheckedAt = 0;
export function liveSiteNotesVersion(): number | null {
  return liveSiteNotes;
}
export function liveSiteBaseUrl(): string {
  return liveSiteBase;
}
export async function refreshLiveSiteNotes(): Promise<number | null> {
  try {
    if (Date.now() - liveSiteCheckedAt < 10 * 1000) return liveSiteNotes;
    const base = await liveBaseUrl();
    liveSiteBase = base;
    if (!base) {
      if (liveSiteNotes !== BUILD_NOTES) {
        liveSiteNotes = BUILD_NOTES;
        notify();
      }
      liveSiteCheckedAt = Date.now();
      return liveSiteNotes;
    }
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
    try {
      const res = await fetch(base + "/version.json?t=" + Date.now(), {
        cache: "no-store",
        headers: { pragma: "no-cache", "cache-control": "no-cache" },
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        const n = Math.floor(Number(data && (data as any).notes));
        if (Number.isFinite(n) && n > 0 && n !== liveSiteNotes) {
          liveSiteNotes = n;
          notify();
        }
      }
    } finally {
      if (timer) clearTimeout(timer as ReturnType<typeof setTimeout>);
    }
    liveSiteCheckedAt = Date.now();
    return liveSiteNotes;
  } catch {
    return liveSiteNotes;
  }
}

/* Whether the live site's bake carries words (note 342): the deployed copy
   is only the office's words when the push landed — code without the bake
   is an empty shell (maintenance, no channel, no recents). Asked beside
   the update number above, on the same cadence. Null while unknown, 0
   while the bake is empty. Never throws, never toasts. */
let liveBakeNotes: number | null = null;
let liveBakeSections = 0;
let liveBakeCheckedAt = 0;
export function liveBakeNotesVersion(): number | null {
  return liveBakeNotes;
}
export function liveBakeSectionCount(): number {
  return liveBakeSections;
}
export async function refreshLiveBake(): Promise<void> {
  try {
    if (Date.now() - liveBakeCheckedAt < 10 * 1000) return;
    liveBakeCheckedAt = Date.now();
    const base = liveSiteBase || (await liveBaseUrl());
    if (!base) return;
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
    try {
      const res = await fetch(base + "/seed.json?t=" + Date.now(), {
        cache: "no-store",
        headers: { pragma: "no-cache", "cache-control": "no-cache" },
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const raw = Math.floor(Number(data && (data as any).notes));
      const secs = data && (data as any).sections && typeof (data as any).sections === "object" ? Object.keys((data as any).sections).length : 0;
      const n = Number.isFinite(raw) && raw > 0 ? raw : 0;
      if (n !== (liveBakeNotes === null ? -1 : liveBakeNotes) || secs !== liveBakeSections) {
        liveBakeNotes = n;
        liveBakeSections = secs;
        notify();
      }
    } finally {
      if (timer) clearTimeout(timer as ReturnType<typeof setTimeout>);
    }
  } catch {
    /* unknown until the next tick */
  }
}

type LivePullResult = { ok: boolean; error?: string; pulled?: string[]; filesRestored?: number; filesFailed?: string[] };

async function fetchLiveContent(base: string): Promise<any | null> {
  try {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 5000) : 0;
    try {
      const res = await fetch(base + "/__cms/getContent?conn=livepull-" + Math.random().toString(36).slice(2), {
        method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8" },
        body: "",
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } finally {
      if (timer) clearTimeout(timer as ReturnType<typeof setTimeout>);
    }
  } catch {
    return null;
  }
}

/* Live's newer words, section by section (values only, never null: sections
   are fixed — exactly like an office publish). */
function diffAgainstLive(liveSections: Snapshot): { ids: string[]; patch: Record<string, string> } {
  const ids: string[] = [];
  const patch: Record<string, string> = {};
  for (const def of SECTION_DEFS) {
    const theirs = liveSections[def.id];
    if (theirs === undefined || theirs === null) continue;
    if (JSON.stringify(overrides[def.id]) !== JSON.stringify(theirs)) {
      ids.push(def.id);
      patch[def.id] = JSON.stringify(clone(theirs));
    }
  }
  return { ids, patch };
}

/* Upload files the adopted words point at but this disk lacks, fetched from
   the backend that served them (mirrors the backup-restore file loop).
   `content` is what is being adopted — the office overrides for the automatic
   save, the about-to-publish draft for the publish-time fold. */
async function backfillUploadsFrom(fromBase: string, content: Snapshot = overrides): Promise<{ restored: number; failed: string[] }> {
  let wordOrigins: string[] = [];
  try { wordOrigins = storedUploadOrigins(content); } catch { wordOrigins = []; }
  const names = localUploadNames(content);
  /* Same per-file sources and gates as the one-by-one version — up to four
     files in flight, each wait bounded so a sleeping host fails fast into the
     next source. failed[] keeps input order; the restored count is a sum. */
  const perFile = async (name: string): Promise<{ restored: boolean; failed: boolean }> => {
    let here = false;
    try {
      const res = await timedFetch("/data/uploads/" + name, UPLOAD_EXIST_MS);
      if (!res.ok) throw 0;
      if (String(res.headers.get("content-type") || "").toLowerCase().includes("text/html")) throw 0;
      here = true;
    } catch {
      here = false;
    }
    if (here) return { restored: false, failed: false };
    let fetched = false;
    if (fromBase && fromBase !== "feed") {
      try {
        const res = await timedFetch(fromBase + "/data/uploads/" + name, UPLOAD_GET_MS);
        if (!res.ok) throw 0;
        if (String(res.headers.get("content-type") || "").toLowerCase().includes("text/html")) throw 0;
        const blob = await res.blob();
        if (!blob.size || blob.size > BACKUP_FILE_MAX_BYTES) throw 0;
        if (String((blob as any).type || "").toLowerCase().includes("text/html")) throw 0;
        const put = await timedFetch("/__restore-file?conn=" + encodeURIComponent(officeFileConn()) + "&name=" + encodeURIComponent(name), UPLOAD_PUT_MS, {
          method: "POST",
          headers: { "content-type": blob.type || guessUploadType(name) },
          body: blob,
        });
        if (!put.ok) throw 0;
        fetched = true;
      } catch {
        fetched = false;
      }
    }
    if (!fetched && wordOrigins.length) {
      try {
        const got = await fetchUploadFromOrigins(wordOrigins, name);
        if (got) {
          const put = await timedFetch("/__restore-file?conn=" + encodeURIComponent(officeFileConn()) + "&name=" + encodeURIComponent(name), UPLOAD_PUT_MS, {
            method: "POST",
            headers: { "content-type": (got as any).type || guessUploadType(name) },
            body: got,
          });
          if (put.ok) fetched = true;
        }
      } catch {
        fetched = false;
      }
    }
    if (!fetched) {
      try {
        for (const u of await feedUrlsForUpload(name)) {
          try {
            const res = await timedFetch(u, UPLOAD_GET_MS);
            if (!res.ok) continue;
            if (String(res.headers.get("content-type") || "").toLowerCase().includes("text/html")) continue;
            const blob = await res.blob();
            if (!blob || !blob.size || blob.size > BACKUP_FILE_MAX_BYTES) continue;
            if (String((blob as any).type || "").toLowerCase().includes("text/html")) continue;
            try { await cacheUploadBlob(name, blob); } catch {}
            const put = await timedFetch("/__restore-file?conn=" + encodeURIComponent(officeFileConn()) + "&name=" + encodeURIComponent(name), UPLOAD_PUT_MS, {
              method: "POST",
              headers: { "content-type": blob.type || guessUploadType(name) },
              body: blob,
            });
            if (!put.ok) continue;
            fetched = true;
            break;
          } catch {}
        }
      } catch {}
    }
    if (fetched) return { restored: true, failed: false };
    return { restored: false, failed: true };
  };
  const results = await mapLimit(names, 4, perFile);
  let restored = 0;
  const failed: string[] = [];
  for (let i = 0; i < names.length; i++) {
    if (results[i].restored) restored++;
    else if (results[i].failed) failed.push(names[i]);
  }
  return { restored, failed };
}
/* Sleep-free uploads (note 413): a free-host sleep wipes data/uploads/, which used
   to blank every box slide until the office re-uploaded. Missing files the office
   already cached in this browser are restored to the server at once, and the
   bytes are kept cached for instant paint — coming back online or running local
   immediately shows the last uploads, blank-free. Wiped files also answer 200
   html (the app fallback), so html answers count as missing like a 404. */
let uploadHealRunning = false;
async function uploadNameMissing(name: string): Promise<boolean> {
  /* Active both online and offline: offline the fetch throws — that proves
     nothing about the server file (the browser is offline), so answer "not
     missing" and let the cached copy paint; the next online heal restores. */
  try {
    if (typeof navigator !== "undefined" && (navigator as any).onLine === false) return false;
    const res = await timedFetch("/data/uploads/" + name, UPLOAD_EXIST_MS);
    if (!res.ok) return true;
    const type = String(res.headers.get("content-type") || "").toLowerCase();
    if (type.includes("text/html")) return true;
    /* A zero-byte survivor is not a file: without this it read as "present"
       forever and no heal ever refetched it. */
    try {
      const len = res.headers.get("content-length");
      if (len !== null && Number(len) === 0) return true;
    } catch {}
    return false;
  } catch {
    return false;
  }
}
export async function healMissingUploads(): Promise<{ restored: number; checked: number }> {
  if (uploadHealRunning) return { restored: 0, checked: 0 };
  uploadHealRunning = true;
  try {
    const seen = new Set<string>();
    try {
      for (const n of localUploadNames(merge(overrides))) seen.add(n);
    } catch {}
    try {
      if (draft) for (const n of localUploadNames(draft)) seen.add(n);
    } catch {}
    let healOrigins: string[] = [];
    try {
      healOrigins = storedUploadOrigins(draft || merge(overrides));
    } catch { healOrigins = []; }
    const names = [...seen];
    /* Same per-file checks and fallthroughs as the one-by-one version —
       up to four files in flight, each wait bounded. */
    const perFile = async (name: string): Promise<boolean> => {
      try {
        let missing = false;
        try {
          missing = await uploadNameMissing(name);
        } catch {
          return false;
        }
        if (!missing) return false;
        try {
          const dataUrl = await getCachedDataUrl(name);
          let blob = dataUrlToBlob(dataUrl || "");
          try {
            if (blob && !(await blobUploadBytesOk(blob as Blob, name))) blob = null;
          } catch {
            blob = null;
          }
          if (!blob || !(blob as any).size) {
            try {
              const liveBase = await liveBaseUrl().catch(() => "");
              if (liveBase) {
                const r = await timedFetch(liveBase + "/data/uploads/" + encodeURIComponent(name), UPLOAD_GET_MS);
                if (r.ok) {
                  const ct = String(r.headers.get("content-type") || "").toLowerCase();
                  if (!ct.includes("text/html")) {
                    const b = await r.blob();
                    if (b && (b as any).size && !String((b as any).type || "").toLowerCase().includes("text/html")) {
                      if ((b as any).size <= BACKUP_FILE_MAX_BYTES) {
                        let ok = false;
                        try { ok = await blobUploadBytesOk(b as any, name); } catch { ok = false; }
                        if (ok) {
                          blob = b;
                          try { await cacheUploadBlob(name, b); } catch {}
                        }
                      }
                    }
                  }
                }
              }
            } catch {}
          }
          if ((!blob || !(blob as any).size) && healOrigins.length) {
            try {
              const got = await fetchUploadFromOrigins(healOrigins, name);
              if (got) blob = got;
            } catch {}
          }
          if (!blob || !(blob as any).size) {
            for (const u of await feedUrlsForUpload(name)) {
              try {
                const r = await timedFetch(u, UPLOAD_GET_MS);
                if (!r.ok) continue;
                const b = await r.blob();
                if (!b || !(b as any).size) continue;
                if (String((b as any).type || "").toLowerCase().includes("text/html")) continue;
                if ((b as any).size > BACKUP_FILE_MAX_BYTES) continue;
                let ok = false;
                try { ok = await blobUploadBytesOk(b as any, name); } catch { ok = false; }
                if (!ok) continue;
                blob = b;
                try { await cacheUploadBlob(name, b); } catch {}
                break;
              } catch {}
            }
          }
          if (!blob || !(blob as any).size) return false;
          try {
            if (!(await blobUploadBytesOk(blob as any, name))) return false;
          } catch {
            return false;
          }
          const put = await timedFetch("/__restore-file?conn=" + encodeURIComponent(officeFileConn()) + "&name=" + encodeURIComponent(name), UPLOAD_PUT_MS, {
            method: "POST",
            headers: { "content-type": (blob as any).type || guessUploadType(name) },
            body: blob,
          });
          return put.ok;
        } catch {
          return false;
        }
      } catch {
        return false;
      }
    };
    const results = await mapLimit(names, 4, perFile);
    let restored = 0;
    for (const r of results) if (r) restored++;
    return { restored, checked: names.length };
  } finally {
    uploadHealRunning = false;
  }
}
function scheduleUploadHeal(delayMs = 2500): void {
  try {
    window.setTimeout(() => {
      healMissingUploads().catch(() => {});
    }, delayMs);
  } catch {}
}

/* Restore-time redownload (office request: no manual redownload/reupload —
   the restore click itself fetches): every listed upload this copy's disk
   cannot serve is pulled from this browser's cache, the live box or the
   public mirrors and written back to the office server under its exact name,
   so visitors and every admin frame paint it after the next Publish with
   nothing further to do. `present` names already serve (nothing faulty);
   `restored` were fetched and verified; `failed` are still faulty (the
   publish click rides the same fetch and retries them). Never throws. */
async function redownloadUploads(names: string[], origins: string[] = []): Promise<{ restored: string[]; failed: string[]; present: string[] }> {
  try {
    if (typeof navigator !== "undefined" && (navigator as any).onLine === false) return { restored: [], failed: [], present: [] };
  } catch {}
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const raw of names || []) {
    const name = String(raw || "");
    if (!name || seen.has(name)) continue;
    seen.add(name);
    queue.push(name);
  }
  /* Same per-file checks, sources and read-back as the one-by-one version —
     up to four files in flight, each wait bounded. Result arrays keep input
     order. */
  type R = { kind: "restored" | "failed" | "present" };
  const perFile = async (name: string): Promise<R> => {
    try {
      let missing = false;
      try {
        missing = await uploadNameMissing(name);
      } catch {
        return { kind: "failed" };
      }
      if (!missing) return { kind: "present" };
      let blob: any = null;
      try {
        const dataUrl = await getCachedDataUrl(name);
        blob = dataUrlToBlob(dataUrl || "");
      } catch {
        blob = null;
      }
      try {
        if (blob && !(await blobUploadBytesOk(blob as Blob, name))) blob = null;
      } catch {
        blob = null;
      }
      if (!blob || !(blob as any).size) {
        try {
          const liveBase = await liveBaseUrl().catch(() => "");
          if (liveBase) {
            const r = await timedFetch(liveBase + "/data/uploads/" + encodeURIComponent(name), UPLOAD_GET_MS);
            if (r.ok && !String(r.headers.get("content-type") || "").toLowerCase().includes("text/html")) {
              const b = await r.blob();
              if (b && (b as any).size && !String((b as any).type || "").toLowerCase().includes("text/html") && (b as any).size <= BACKUP_FILE_MAX_BYTES) {
                let ok = false;
                try { ok = await blobUploadBytesOk(b as any, name); } catch { ok = false; }
                if (ok) {
                  blob = b;
                  try { await cacheUploadBlob(name, b); } catch {}
                }
              }
            }
          }
        } catch {}
      }
      if ((!blob || !(blob as any).size) && origins.length) {
        try {
          const got = await fetchUploadFromOrigins(origins, name);
          if (got) blob = got;
        } catch {}
      }
      if (!blob || !(blob as any).size) {
        try {
          for (const u of await feedUrlsForUpload(name)) {
            try {
              const r = await timedFetch(u, UPLOAD_GET_MS);
              if (!r.ok) continue;
              const b = await r.blob();
              if (!b || !(b as any).size) continue;
              if (String((b as any).type || "").toLowerCase().includes("text/html")) continue;
              if ((b as any).size > BACKUP_FILE_MAX_BYTES) continue;
              let ok = false;
              try { ok = await blobUploadBytesOk(b as any, name); } catch { ok = false; }
              if (!ok) continue;
              blob = b;
              try { await cacheUploadBlob(name, b); } catch {}
              break;
            } catch {}
          }
        } catch {}
      }
      if (!blob || !(blob as any).size) return { kind: "failed" };
      try {
        if (!(await blobUploadBytesOk(blob as any, name))) return { kind: "failed" };
      } catch {
        return { kind: "failed" };
      }
      const put = await timedFetch("/__restore-file?conn=" + encodeURIComponent(officeFileConn()) + "&name=" + encodeURIComponent(name), UPLOAD_PUT_MS, {
        method: "POST",
        headers: { "content-type": (blob as any).type || guessUploadType(name) },
        body: blob,
      }).catch(() => null);
      if (!put || !(put as any).ok) return { kind: "failed" };
      let verified = false;
      try {
        const check = await timedFetch("/data/uploads/" + name, UPLOAD_VERIFY_MS);
        verified = !!check.ok && !String(check.headers.get("content-type") || "").toLowerCase().includes("text/html");
      } catch {
        verified = false;
      }
      return { kind: verified ? "restored" : "failed" };
    } catch {
      return { kind: "failed" };
    }
  };
  const results = await mapLimit(queue, 4, perFile);
  const restored: string[] = [];
  const failed: string[] = [];
  const present: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    if (results[i].kind === "restored") restored.push(queue[i]);
    else if (results[i].kind === "present") present.push(queue[i]);
    else failed.push(queue[i]);
  }
  return { restored, failed, present };
}
/* Publish-time upload fetch (office request: no manual retry button — the
   fetch rides the Publish click itself): restore missing server files from
   this browser's cache, the live box, or the mirror BEFORE the words go
   out, so the bake, the git push and the live relay all carry real files
   instead of addresses that paint blank on every other copy. Started
   alongside the fold/join waits and awaited before the send, bounded so a
   sleeping counterpart can never hold the click hostage past a few seconds;
   the 30s loop and the relay backstop anything past the bound. Never throws. */
function healUploadsBeforePublish(): Promise<void> {
  try {
    return Promise.race([
      healMissingUploads().catch(() => {}).then(() => {}),
      new Promise<void>((res) => window.setTimeout(() => res(), 8000)),
    ]);
  } catch {
    return Promise.resolve();
  }
}

/* Read live's publish without adopting anything: the shared front door for the
   automatic save and the publish-time fold. Null when there is nothing usable
   (no live address, live silent or empty) — never toasts, never throws. */
/* Mirror fallback (note 438): when the live box sleeps, its backend needs a
   30–60s cold boot and the 15s browser read times out — every time. The static
   feed mirror (publish-feed.txt → seed.json on the public repo) has no boot
   and answers in milliseconds, carrying the same stamp (notes, clock, deploy,
   code word) and words. Same guards as the backend read decide below — never
   across updates, never empty, never from a fallback bake on a used copy —
   so this can only hurry a real publish, never invent one. */
async function readLiveViaFeed(): Promise<{ base: string; sections: Snapshot; notes: number; at: number; seeded: boolean; publishDeploy: string; code: string } | null> {
  try {
    if (feedSpec === undefined) feedSpec = await bakedFeedSpec();
    if (!feedSpec) return null;
    const seed = (await peekSeed(feedSpec, 5000)) as any;
    if (!seed || typeof seed !== "object") return null;
    const secs = (seed as any).sections;
    if (!secs || typeof secs !== "object" || !Object.keys(secs).length) return null;
    return {
      base: "feed",
      sections: clone(secs),
      notes: typeof (seed as any).notes === "number" ? Math.floor((seed as any).notes) : 0,
      at: typeof (seed as any).at === "number" ? (seed as any).at : 0,
      seeded: false,
      publishDeploy: typeof (seed as any).publishedDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test((seed as any).publishedDeploy) ? (seed as any).publishedDeploy : "",
      code: typeof (seed as any).code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test((seed as any).code) ? (seed as any).code : "",
    };
  } catch {
    return null;
  }
}
async function readLivePublish(allowWhileRunning = false): Promise<{ base: string; sections: Snapshot; notes: number; at: number; seeded: boolean; publishDeploy: string; code: string } | null> {
  if (!allowWhileRunning && livePullRunning) return null;
  const base = await liveBaseUrl();
  if (!base) return null;
  const live = await fetchLiveContent(base);
  if (!live || live.ok !== true) return null;
  let liveSections: Snapshot = {};
  try {
    liveSections = live.sections ? JSON.parse(live.sections) : {};
  } catch {
    return null;
  }
  if (!liveSections || typeof liveSections !== "object" || !Object.keys(liveSections).length) return null;
  return {
    base,
    sections: liveSections,
    notes: typeof live.notes === "number" ? Math.floor(live.notes) : 0,
    at: typeof live.at === "number" ? live.at : 0,
    seeded: (live as any).seeded === true,
    /* Which deploy the live box's publish was stamped from: carried into the
       office record on pull so the durable seed (bake, origin push, rebuild)
       names the live deploy — wakes then serve its release, not just words. */
    publishDeploy: typeof live.publishDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(live.publishDeploy) ? live.publishDeploy : "",
    /* The code word the live publish was blessed from (note 437): the public
       adoption below attests on it, so a same-update, same-code publish
       releases this copy with no sign-in and no second click. */
    code: typeof live.code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(live.code) ? live.code : "",
  };
}

/* Whether live holds a strictly newer publish than this copy. Same guards as
   the pull (note 308): never across a newer update, never from a fallback bake
   on a used copy — and rev counters are per-store, so the wall clock
   arbitrates: live wins only when its publish is strictly newer. */
function liveNewerThanHere(liveNotes: number, liveAt: number, seeded: boolean): "newer" | "newer-update" | "stale" {
  /* Never adopt across a newer update: apply the new zip on local first —
     the live publish stamp outruns this copy. */
  if (liveNotes > BUILD_NOTES) return "newer-update";
  /* A fallback bake is last-resort evidence, not a publish: it must never
     regress office words — only a fresh copy may be restored from it, and
     only by hand (the update window stays exactly as the office left it). */
  if (seeded && (rev !== 0 || publishedNotes > 0)) return "stale";
  /* Ties and older go to the durable path (local publish → auto-deploy). */
  if (liveAt <= updatedAt && updatedAt > 0) return "stale";
  return "newer";
}

/* Live-adopted words still owed to this copy's own backend (note 437): a
   live publish painted here while this tab was signed out (or mid-edit) is
   newer than the office store — the next server sync must not paint the
   older store over it. Persisted, so it survives the reload between the
   adoption and the sign-in that records it. Same update + real words only;
   cleared the moment the office record catches up (durable pull, any explicit
   publish) or the server proves newer. */
const LIVE_UNRECORDED_KEY = "wom.cms.liveUnrecorded";
function readUnrecordedLive(): { at: number; notes: number; words: number; hash: string } | null {
  try {
    const raw = localStorage.getItem(LIVE_UNRECORDED_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || typeof o.at !== "number" || !(o.at > 0)) return null;
    if (Math.floor(Number(o.notes)) !== BUILD_NOTES) return null;
    if (!(o.words > 0) || typeof o.hash !== "string" || !o.hash) return null;
    return { at: Math.floor(o.at), notes: BUILD_NOTES, words: Math.floor(o.words), hash: o.hash };
  } catch {
    return null;
  }
}
function noteUnrecordedLive(at: number, notes: number, words: number, hash: string): void {
  try {
    if (!(at > 0) || Math.floor(Number(notes)) !== BUILD_NOTES || !(words > 0) || !hash) return;
    localStorage.setItem(LIVE_UNRECORDED_KEY, JSON.stringify({ at: Math.floor(at), notes: BUILD_NOTES, words: Math.floor(words), hash }));
  } catch {}
}
function clearUnrecordedLive(): void {
  try {
    localStorage.removeItem(LIVE_UNRECORDED_KEY);
  } catch {}
}
/* Cheap fingerprint of adopted words, so the keep-paint guard below only
   holds while the paint still IS the adoption (an explicit publish or a
   newer sync moves on by itself). */
function fingerprintSections(sections: Snapshot): string {
  try {
    const s = stableStringify(sections);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  } catch {
    return "";
  }
}
/* True when this tab paints live-adopted words the office server below does
   not know yet: the server answer is older than the adoption, so painting it
   would regress the site by itself. The live tick records the words durably
   once the desk allows; until then the paint stands. Same update only, real
   words only, never in a clean stage with queued office work. */
function liveAdoptBeatsServer(serverAt: unknown, serverNotes: unknown): boolean {
  try {
    const u = readUnrecordedLive();
    if (!u) return false;
    if (typeof serverNotes === "number" && Number.isFinite(serverNotes) && Math.floor(serverNotes) !== BUILD_NOTES) return false;
    const sAt = Math.floor(Number(serverAt));
    if (!(u.at > (Number.isFinite(sAt) && sAt > 0 ? sAt : 0))) return false;
    if (cleanStageForNewCode && pendingSections().length > 0) return false;
    if (!u.hash || fingerprintSections(overrides) !== u.hash) return false;
    return true;
  } catch {
    return false;
  }
}

export async function pullFromLive(): Promise<LivePullResult> {
  if (livePullRunning) return { ok: false, error: "busy" };
  livePullRunning = true;
  try {
    /* Never adopt-and-stamp from a stale bundle: reload onto the new build
       instead, so the stamp never moves backwards to an old word. */
    if (await stopIfStale()) return { ok: false, error: "stale-reload" };
    /* The public read needs no session and no socket (note 437: a Publish
       clicked on live/admin takes effect on local/admin by itself, and vice
       versa through the relay that already runs). The durable record on this
       copy's backend follows once the desk allows — signed in, clean desk —
       but the notice and the words never wait for it. */
   let read = await readLivePublish(true);
    /* Sleeping live box (note 438): the backend read above times out on a
       cold boot, but the static mirror answers at once — same publish, same
       guards below. */
    if (!read) {
      try {
        const fb = await readLiveViaFeed();
        if (fb) read = fb;
      } catch {}
    }
    if (!read) {
      return { ok: false, error: "unreachable" };
    }
    const verdict = liveNewerThanHere(read.notes, read.at, read.seeded);
    if (verdict === "newer-update") {
      const msg = `Live is on update ${read.notes} — apply the new update on this copy first.`;
      lastLivePullAt = Date.now();
      lastLivePullMsg = msg;
      return { ok: false, error: "newer-update" };
    }
    if (verdict === "stale") {
      return { ok: true, pulled: [] };
    }
    /* A live box that moved backwards (note 437): this tab already paints a
       newer live publish it has not recorded yet — never paint the older
       answer over it. The office record still catches up once the desk
       allows. */
    try {
      const owed = readUnrecordedLive();
      if (owed && read.notes === BUILD_NOTES && read.at < owed.at) {
        return { ok: true, pulled: [] };
      }
    } catch {}
    /* Session-free stamps (note 437): the publish clock, the deploy witness
       and the code word move on the live answer alone — a live publish lifts
       this copy's notice within seconds, signed in or not, draft or not. The
       comparisons are the guard: only a same-update publish, only with real
       words. Raise-only, like every other witness. */
    const liveWords = read.sections && typeof read.sections === "object" ? Object.keys(read.sections).length : 0;
    const sameUpdate = read.notes === BUILD_NOTES;
    try {
      if (sameUpdate && read.at > 0) notePublishAt(read.at);
    } catch {}
    try {
      noteDeployWitness(read.publishDeploy);
    } catch {}
    let liveCodeWitnessed = false;
    try {
      if (sameUpdate && liveWords > 0) liveCodeWitnessed = noteCodeWitness(read.code, read.notes);
    } catch {}
    /* Late-join release over the live answer (note 437 — same rule as the
       server twin): a same-update publish attested to this code, carrying
       real words, IS the office review — release this deploy even when it
       first opened after the click. Never across updates, never for a
       different word, never on an empty answer, and never with this copy's
       own unsaved work pending in a clean stage. */
    try {
      if (
        (!cleanStageForNewCode || pendingSections().length === 0) &&
        deployFromMeta && currentDeployId &&
        publishedDeployId !== currentDeployId &&
        sameUpdate && liveCodeWitnessed && liveWords > 0
      ) {
        setPublishedNotes(BUILD_NOTES);
        markDeployPublished();
      }
      /* Unstamped copies (note 438 — no deploy meta, e.g. a static preview):
         the same attested publish still raises the number gate and blesses the
         code, so local previews replicate live with no second click. Staging
         untouched. */
      if (
        (!cleanStageForNewCode || pendingSections().length === 0) &&
        (!deployFromMeta || !currentDeployId) &&
        sameUpdate && liveCodeWitnessed && liveWords > 0
      ) {
        setPublishedNotes(BUILD_NOTES);
        blessRunningCode();
      }
    } catch {}
    const { ids, patch } = diffAgainstLive(read.sections);
    /* An adoption the office record never learned (note 437): the paint
       below already speaks live, so the words ride the full set, not the
       empty diff — a bless-only send would stamp the server without its
       words. Superseded when live moves on (the fresh diff takes over). */
    let unrec = readUnrecordedLive();
    try {
      if (unrec && (!sameUpdate || !(read.at >= unrec.at))) {
        clearUnrecordedLive();
        unrec = null;
      }
    } catch {}
    let sendIds = ids;
    let sendMap = patch;
    if (!ids.length && unrec && sameUpdate && liveWords > 0) {
      sendIds = [];
      sendMap = {};
      for (const def of SECTION_DEFS) {
        const v = read.sections[def.id];
        if (v === undefined || v === null) continue;
        sendIds.push(def.id);
        sendMap[def.id] = JSON.stringify(clone(v));
      }
      if (!sendIds.length) {
        clearUnrecordedLive();
        unrec = null;
      }
    }
    if (!sendIds.length) {
      lastLivePullAt = Date.now();
      lastLivePullMsg = "Already up to date.";
      /* No words to carry, but the stamp still counts (note 420): live holds
         a same-update publish with real words and this copy already speaks
         them — yet without adopting the stamp this copy keeps waiting until
         somebody taps Publish here too. So adopt it: raise the stamp and
         bless the running code, exactly like a pull that carried words. Only
         outside a clean stage (a new code arrival still takes its explicit
         Publish or Recover), only with no unsaved work of its own pending —
         and a same-update publish attested to this code lifts even when it
         landed before this deploy opened (one Publish clears every deploy,
         no per-device click), while an unattested answer still needs to be
         newer than this copy's first sighting — and never across updates.
         Nothing here stages, moves or loses words. */
      if (pendingSections().length === 0 && sameUpdate && liveWords > 0 && (liveCodeWitnessed || (read.at > 0 && deployFirstSeenAt > 0 && read.at > deployFirstSeenAt))) {
        setPublishedNotes(BUILD_NOTES);
        blessRunningCode();
        writeCache();
        version += 1;
        notify();
      }
      return { ok: true, pulled: [] };
    }
    /* Live/admin is the general control (office request): its publish takes
       effect on the office copy even when this copy never published on the
       running code — the words record on the office disk either way. Staging
       follows only outside a clean stage (a new code arrival stages nothing
       inbound until Recover or an explicit Publish); mid-edit desks still
       wait, so unsaved work is never adopted under. The number/code gates DO
       lift here on a same-update, same-code publish with real words (note
       438) — that attested publish IS the office review — while a clean
       stage with queued office work still stages nothing inbound. */
    const stageInbound = !cleanStageForNewCode;
    /* The paint adopts by itself (note 437): visitors and the notice follow
       a live publish within seconds — signed in or not, draft or not. Edits
       in progress are rebased, never overwritten (rebaseDraft keeps dirty
       sections); the durable record below still waits for a clean desk and a
       session, so nothing is recorded behind the office's back. */
    let painted = false;
    if (ids.length && (stageInbound || pendingSections().length === 0)) {
      try {
        const paint: Snapshot = {};
        for (const id of ids) {
          try {
            paint[id] = JSON.parse(patch[id]);
          } catch {
            continue;
          }
        }
        const paintedIds = Object.keys(paint);
        if (paintedIds.length) {
          const merged = clone(overrides);
          for (const id of paintedIds) (merged as Snapshot)[id] = (paint as Snapshot)[id];
          applyOverrides(merged);
          writeCache();
          noteUnrecordedLive(read.at, read.notes, liveWords, fingerprintSections(overrides));
          painted = true;
          /* Number-gate twin (note 438): the paint already speaks live, so the
             stamp rides with it even while the durable record waits below —
             otherwise an unstamped/signed-out copy paints live yet keeps
             waiting until its own click. Same guards, staging untouched. */
          try {
            if (sameUpdate && liveWords > 0 && liveCodeWitnessed && pendingSections().length === 0) {
              setPublishedNotes(BUILD_NOTES);
              blessRunningCode();
            }
          } catch {}
        }
      } catch {}
    }
    if (pendingSections().length > 0 && stageInbound) {
      /* A mid-edit desk records nothing (as before) — but the paint above
         already follows live, so the publish is showing, not owed. */
      if (painted) {
        lastLivePullAt = Date.now();
        lastLivePullMsg = "Live publish shown.";
        fireToast(lastLivePullMsg + ".", "success");
        notify();
        return { ok: true, pulled: ids };
      }
      return { ok: false, error: "deferred" };
    }
    /* The durable record needs this copy's backend and a session (as
       before): while signed out or unreachable it simply waits — the paint
       above (and its owed-record flag) keeps visitors live meanwhile. */
    if ((!socket || status !== "online") && !(await ensureOnline())) {
      if (painted) {
        lastLivePullAt = Date.now();
        lastLivePullMsg = "Live publish shown.";
        fireToast(lastLivePullMsg + ".", "success");
        notify();
        return { ok: true, pulled: ids };
      }
      return { ok: false, error: "offline" };
    }
    if (!authed) {
      const saved = silentSessionUsable();
      const res = saved ? await login(saved, true) : ({ ok: false as const });
      if (!res.ok) {
        /* A changed/retired password ends the session here (note 297) but
           keeps every held word, queue entry and stamp — only an explicit
           office delete may clear last-published (note 300). */
        if ((res as any).error === "denied") clearSession();
        if (painted) {
          lastLivePullAt = Date.now();
          lastLivePullMsg = "Live publish shown.";
          fireToast(lastLivePullMsg + ".", "success");
          notify();
          return { ok: true, pulled: ids };
        }
        return { ok: false, error: "unauthorized" };
      }
    }
    rememberHistory();
    /* Durable stamp: the office record names the live deploy these words were
       published from, so the seed, origin push and rebuild bake carry the
       build live visitors run — sleep-wakes serve its release. */
    const res = await sendPatch(sendMap, sendIds, `Pulled from live (${sendIds.length} ${sendIds.length === 1 ? "section" : "sections"})`, true, false, read.publishDeploy);
    if (!res.ok) return { ok: false, error: res.error };
    rev = res.rev ?? rev + 1;
    updatedAt = Date.now();
    updatedBy = editorName();
    setPublishedNotes(BUILD_NOTES);
    clearUnrecordedLive();
    if (stageInbound) {
      applyOverrides(overrides, false);
      writeCache();
    }
    log = [{ rev, at: updatedAt, by: updatedBy, role: myRole === "sub" ? "sub" : "main", note: "Pulled from live", changed: sendIds }, ...log].slice(0, 30);
    if (stageInbound) {
      draft = null;
      dirty = {};
      editUndos = [];
      previewBase = null;
      previewing = false;
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {}
    }
    const files = read.base ? await backfillUploadsFrom(read.base) : { restored: 0, failed: [] as string[] };
    lastLivePullAt = Date.now();
    lastLivePullMsg = stageInbound ? "Live publish saved." : "Live publish recorded.";
    fireToast(lastLivePullMsg + ".", "success");
    notify();
    return { ok: true, pulled: sendIds, filesRestored: files.restored, filesFailed: files.failed };
  } finally {
    livePullRunning = false;
  }
}

/* Publish-time live fold (note 309): pressing Publish first folds live's newer
   words into what goes out. Sections the office did not touch take live's
   words; sections the office edited keep the office's. `target` is what is
   about to be published (the draft, or a planned publish's content) — null
   when there is none, in which case a draft is started from the published
   words only if live has something to contribute. `onlyId` restricts the fold
   to one section (the per-section publish). Never fails: anything unclear
   skips the fold and the publish goes ahead exactly as before. */
/* Publish-fold generation: a bounded click that outruns its fold cancels the
   late answer before it can stage anything for a publish that already went. */
let foldGen = 0;
async function foldLiveInto(target: Snapshot | null, onlyId?: string, boundedMs = 0): Promise<{ snapshot: Snapshot | null; folded: string[] }> {
  /* Bounded clicks (office request: fast everywhere — a sleeping live box
     used to hold every Publish on its 15-second read): the fold wins when
     live answers within the bound; past it the click proceeds without the
     fold (exactly as with a silent live box) and the late answer is
     cancelled below before it can mark drafts, write uploads or toast for a
     publish that already went. The minute loops and the next publish still
     fold anything newer home. Never throws. */
  if (boundedMs > 0) {
    try {
      foldGen += 1;
    } catch {}
    const gen = foldGen;
    const fallback = { snapshot: target, folded: [] as string[] };
    let won: { snapshot: Snapshot | null; folded: string[] } | null = null;
    try {
      won = await Promise.race([
        foldLiveInto(target, onlyId).then((r) => (gen === foldGen ? r : fallback)),
        new Promise<{ snapshot: Snapshot | null; folded: string[] }>((res) => window.setTimeout(() => res(fallback), boundedMs)),
      ]);
    } catch {
      won = fallback;
    }
    if (!won || won === fallback) {
      try {
        foldGen += 1;
      } catch {}
      return { snapshot: target, folded: [] };
    }
    return won;
  }
  const gen = foldGen;
  const read = await readLivePublish();
  if (!read) return { snapshot: target, folded: [] };
  if (liveNewerThanHere(read.notes, read.at, read.seeded) !== "newer") return { snapshot: target, folded: [] };
  if (!socket || status !== "online") return { snapshot: target, folded: [] };
  if (!authed) {
    const saved = silentSessionUsable();
    const res = saved ? await login(saved, true) : ({ ok: false as const });
    if (!res.ok) {
      if ((res as any).error === "denied") clearSession();
      return { snapshot: target, folded: [] };
    }
  }
  let snap = target;
  if (!snap) snap = normalizeDraft(clone(applied));
  const folded: string[] = [];
  for (const def of SECTION_DEFS) {
    if (onlyId && def.id !== onlyId) continue;
    const theirs = read.sections[def.id];
    if (theirs === undefined || theirs === null) continue;
    /* The office's own edits always win — only untouched sections follow live. */
    if (JSON.stringify(snap[def.id]) !== JSON.stringify(publishedSection(def.id))) continue;
    if (JSON.stringify(publishedSection(def.id)) === JSON.stringify(theirs)) continue;
    snap[def.id] = mergeSection(def.id, defaults[def.id], clone(theirs));
    folded.push(def.id);
  }
  if (!folded.length) return { snapshot: target, folded: [] };
  /* A cancelled late answer stages nothing: the publish it belonged to
     already went without it. */
  if (gen !== foldGen) return { snapshot: target, folded: [] };
  if (target === draft) {
    for (const id of folded) dirty[id] = true;
    persistDraft();
    notify();
  } else if (!target) {
    draft = snap;
    draftFromRev = rev;
    dirty = {};
    editUndos = [];
    for (const id of folded) dirty[id] = true;
    persistDraft();
    notify();
  }
  /* Cancelled late answer: no uploads, no toast — the publish already went. */
  if (gen !== foldGen) return { snapshot: target, folded: [] };
  await backfillUploadsFrom(read.base, snap);
  lastLivePullAt = Date.now();
    lastLivePullMsg = "Live updates merged.";
  fireToast(lastLivePullMsg, "success");
  return { snapshot: snap, folded };
}

/* Freshness watch (note 384): the server shouts every publish down the socket,
   but a tab that missed the shout sits stale — desktop tabs especially, which
   stay visible for hours and never refocus (mobiles heal through
   background/foreground refocus syncs). So every connected tab also asks the
   server's tiny rev stamp on the short cadence and pulls when it moved: local,
   mobile and desktop, deployed and office alike land the same publish within
   the same half minute. No session needed — the stamp is a public read, and
   the pull below is the same guarded path the shout itself takes. */
let contentWatchStarted = false;
/* One stamp poll in flight: hurry lanes, loops and return events overlap. */
let publishPollRunning = false;
let contentWatchRunning = false;
/* Last stamp tuple seen by the freshness watch (note 427): any movement on
   the shared backend while the notice shows pulls the full answer at once. */
let lastStampTuple = "";
function stampTupleOf(r: any): string {
  try {
    return [(r as any).rev, (r as any).notes, (r as any).at, (r as any).publishDeploy, (r as any).code, (r as any).words]
      .map((v) => String(v))
      .join("|");
  } catch {
    return "";
  }
}
/* One-click publish reaches every browser (office request): the socket shout
   misses sleeping/offline copies, so the stamp is also polled over plain HTTP
   — a public read, no session — which wakes a sleeping server like any HTTP
   request. Any same-update publish with real words releases this deploy at
   once, whatever deploy id it was stamped from. Best-effort, never throws. */
async function pollPublishHttp(): Promise<void> {
  try {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (publishPollRunning) return;
    publishPollRunning = true;
    const remote = serverUrl();
    const sameOrigin = window.location.origin + "/__cms/contentRev";
    const primary = remote ? remote + "/__cms/contentRev" : sameOrigin;
    const baseUrls = [...new Set([primary, sameOrigin])];
    const hadPrimaryStamp = hasPrimaryStamp;
    let lifted = false;
    /* Swift lift: the first door that proves the publish drops the notice at
       once instead of waiting for the slowest door — the words follow through
       the same pull, so every device paints within the same poll. */
    let announced = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      /* The lift re-renders exactly once, on the waiting→live flip. A copy
         that is already live needs no bump for the stamp alone (word pulls
         bump themselves when they actually adopt), so a settled site stops
         re-rendering every poll. */
      if (!holding) return;
      version += 1;
      notify();
    };
    /* Server-authoritative verdict (note 427): while the notice shows, the
       stamp poll names the shared backend's words too, and any stamp movement
       pulls the full answer at once — one admin Publish lifts every copy on
       this host within one fast poll, with no per-device click. */
    let holding = false;
    try {
      holding = maintenanceShouldWait();
    } catch {}
    /* Stamp doors race in parallel (one Publish lifts everywhere fast): every
       door is asked at once with a short timeout, and each answer is applied
       the moment it lands — a sleeping box never holds the fast doors hostage,
       so incognito, fresh profiles and new devices lift in the same poll.
       Shared sync guards keep the stamp leading to the same guarded sync the
       shout takes, exactly once. */
    let sharedSynced = false;
    let syncInflight: Promise<void> | null = null;
    let feedInflight: Promise<void> | null = null;
    const syncOnce = async (): Promise<void> => {
      if (sharedSynced) return;
      if (syncInflight) {
        await syncInflight.catch(() => {});
        return;
      }
      syncInflight = syncFromServer().catch(() => {});
      await syncInflight;
      syncInflight = null;
      sharedSynced = true;
    };
    const feedOnce = async (): Promise<void> => {
      if (feedInflight) {
        await feedInflight.catch(() => {});
        return;
      }
      feedInflight = syncFromFeed().catch(() => {});
      await feedInflight;
      feedInflight = null;
    };
    const handleStamp = async (r: any, primaryAnswer: boolean): Promise<void> => {
      if (!r || (r as any).ok !== true) return;
      // A fallback can prove a publish, but cannot declare the primary unpublished.
      if (primaryAnswer && Number.isFinite(r.notes) && Number.isFinite(r.words)) hasPrimaryStamp = true;
      let synced = false;
      try {
        noteServerVerdict((r as any).notes, (r as any).words, (r as any).at, (r as any).publishDeploy, (r as any).code);
      } catch {}
      /* Any stamp movement while waiting pulls the full answer at once
         (note 427) — even a stamp-only publish the rev check cannot see.
         The pull is kicked off without awaiting it: the proofs below lift
         the notice the moment they land (swift), and the words fill in
         behind through the same pull. */
      let syncP: Promise<void> | null = null;
      try {
        const key = stampTupleOf(r);
        if (key && key !== lastStampTuple) {
          lastStampTuple = key;
          if (holding) syncP = syncOnce();
        }
      } catch {}
      const notes = Math.floor(Number((r as any).notes));
      const at = Number((r as any).at);
      const deploy = typeof (r as any).publishDeploy === "string" ? (r as any).publishDeploy : "";
      const code = typeof (r as any).code === "string" ? (r as any).code : "";
      if (Number.isFinite(notes) && notes > 0) setPublishedNotes(notes);
      try { if (Number.isFinite(at) && at > 0) notePublishAt(at); } catch {}
      try { noteDeployWitness(deploy); } catch {}
      try { if (Number.isFinite(notes)) noteCodeWitness(code, notes); } catch {}
      try {
        if (Number.isFinite(notes) && notes === BUILD_NOTES && deploy && currentDeployId && deployFromMeta && deploy === currentDeployId) markDeployPublished();
      } catch {}
      /* Late-join release: a same-update publish attested to this code IS
         the office review — release even when this deploy first opened
         after the click (no second click needed). */
      try {
        if (Number.isFinite(notes) && notes === BUILD_NOTES && Number(r.words) > 0 && code && code === runningCode) {
          setPublishedNotes(BUILD_NOTES);
          blessRunningCode();
          if (deployFromMeta && currentDeployId) markDeployPublished();
          lifted = true;
        }
      } catch {}
      if (postDeployPublishWitnessed()) {
        try { markDeployPublished(); } catch {}
        lifted = true;
      }
      /* Swift: the proof is in — drop the notice now; the kicked pull above
         (or the rev branches below) lands the words right behind. */
      if (lifted || !maintenanceShouldWait()) announce();
      if (syncP) {
        try { await syncP; synced = true; } catch {}
      }
      if (r && typeof (r as any).rev === "number" && (r as any).rev !== rev) {
        if (!synced) await syncOnce();
      } else if (r && typeof (r as any).notes === "number" && (r as any).notes > publishedNotes) {
        if (!synced) await syncOnce();
      } else if (!socket || status !== "online") {
        /* Socketless copies still need the words, not just the stamp. */
        await feedOnce().catch(() => {});
      }
    };
    const fetchDoor = async (u: string): Promise<void> => {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 3500) : 0;
      try {
        const res = await fetch(u + "?conn=http-poll-" + Math.random().toString(36).slice(2), {
          method: "POST",
          headers: { "content-type": "text/plain;charset=utf-8" },
          body: "",
          cache: "no-store",
          signal: ctrl ? ctrl.signal : undefined,
        });
        if (!res.ok) return;
        const r = await res.json().catch(() => null);
        void handleStamp(r, u === primary).catch(() => {});
      } catch { /* this door missed — the fast doors still lift */ }
      finally {
        if (timer) window.clearTimeout(timer as ReturnType<typeof setTimeout>);
      }
    };
    const jobs: Promise<void>[] = baseUrls.map((u) => fetchDoor(u));
    /* The live door resolves beside the fast doors, never ahead of them: the
       address lookup runs concurrently, so a slow lookup never delays the
       answers that are already in. */
    const liveJob = (async (): Promise<void> => {
      try {
        const live = await liveBaseUrl().catch(() => "");
        if (live) await fetchDoor(live + "/__cms/contentRev");
      } catch { /* fast doors already applied above */ }
    })();
    jobs.push(liveJob);
    await Promise.allSettled(jobs);
    if (lifted) announce();
    if (!firstSharedStampCheck || hadPrimaryStamp !== hasPrimaryStamp) {
      firstSharedStampCheck = true;
      notify();
    }
    publishPollRunning = false;
  } catch {
    publishPollRunning = false;
  }
}
function startContentWatch() {
  if (contentWatchStarted) return;
  contentWatchStarted = true;
  const tick = async () => {
    try {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      /* Socket down (sleeping server, offline visitor): the HTTP stamp poll
         still reaches the publish — one click lifts every browser. */
      if (!socket || status !== "online") {
        await pollPublishHttp().catch(() => {});
        return;
      }
      /* Socket up: still race the plain-HTTP doors beside the socket (same
         origin + live). The office socket can lag live (its minute loop) or
         stare at a napping box while the live box already holds the publish —
         the HTTP doors carry the same proof and lift without a reload. */
      try { pollPublishHttp().catch(() => {}); } catch {}
      if (contentWatchRunning) return;
      contentWatchRunning = true;
      try {
        const raw = await rpcTimeout(socket.rpc.contentRev(""), 4000);
        const r = typeof raw === "string" ? JSON.parse(raw) : raw;
        try {
          noteServerVerdict((r as any).notes, (r as any).words, (r as any).at, (r as any).publishDeploy, (r as any).code);
        } catch {}
        /* Note 427: any stamp movement while the notice shows pulls the full
           answer at once — a stamp-only publish moves no rev the chain below
           can see. */
        try {
          const key = stampTupleOf(r);
          if (r && (r as any).ok === true && key && key !== lastStampTuple) {
            lastStampTuple = key;
            try {
              if (maintenanceShouldWait()) {
                await syncFromServer().catch(() => {});
                return;
              }
            } catch {}
          }
        } catch {}
        if (r && r.ok && typeof r.rev === "number" && r.rev !== rev) await syncFromServer().catch(() => {});
        else if (r && r.ok && deployFromMeta && currentDeployId && typeof r.publishDeploy === "string" && r.publishDeploy === currentDeployId && publishedDeployId !== currentDeployId) await syncFromServer().catch(() => {});
        /* A publish the rev stamp cannot see (note 420): the feed-follow
           adoption writes words with no rev bump, so a live publish carried
           that lane leaves `rev` standing while the stamp moves. A newer
           publish clock on the running update — or a publish stamp this copy
           has not witnessed — pulls the same guarded sync the shout takes. */
        else if (r && r.ok && typeof r.at === "number" && r.at > 0 && deployFirstSeenAt > 0 && r.at > deployFirstSeenAt && typeof r.notes === "number" && Math.floor(r.notes) === BUILD_NOTES && publishedDeployId !== currentDeployId) await syncFromServer().catch(() => {});
        else if (r && r.ok && typeof r.notes === "number" && r.notes > publishedNotes) await syncFromServer().catch(() => {});
      } finally {
        contentWatchRunning = false;
      }
    } catch {
      contentWatchRunning = false;
    }
  };
  window.setInterval(() => {
    tick().catch(() => {});
  }, 3000);
  /* Waiting copies hurry (publish reaches everywhere): while this copy holds
     on maintenance, re-ask the stamp every 2s instead of only on the loop
     above — the moment the server learns the publish, the notice lifts with
     no tap. Hidden tabs still skip; the 30s loop stays for every copy.
     (Legacy 10_000ms hurry lane is now 2s: same gate, faster poll.) */
  window.setInterval(() => {
    try {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!maintenanceShouldWait()) return;
      tick().catch(() => {});
      /* A stale bundle must reload onto the update promptly while waiting —
         otherwise the old code keeps deciding maintenance from old numbers. */
      try { checkStaleBuild().catch(() => {}); } catch {}
      try { syncFromFeed().catch(() => {}); } catch {}
    } catch {}
  }, 2_000);
  /* Boot asks at once: a copy that opens onto a fresh publish lifts without
     waiting out the first interval — incognito, fresh profiles and new
     devices land it in the same first poll. (Standing 30_000ms loop stays
     for every copy.) */
  try { tick().catch(() => {}); } catch {}
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      tick().catch(() => {});
      try { checkStaleBuild().catch(() => {}); } catch {}
      try { syncFromFeed().catch(() => {}); } catch {}
    }
  });
  window.addEventListener("online", () => {
    tick().catch(() => {});
    try { checkStaleBuild().catch(() => {}); } catch {}
  });
  window.addEventListener("focus", () => {
    try { tick().catch(() => {}); } catch {}
  });
}

/* The automatic half runs in every open office tab (note 437): the live read
   is public, so no session is needed to notice — the durable record still
   waits for one. Right after boot, every minute, and whenever the tab comes
   back or the network returns; waiting copies hurry (a live publish lands
   within seconds). Copies with no live address (the live box itself,
   standalone copies) return at the first fetch. */
function startLivePull() {
  if (livePullStarted) return;
  livePullStarted = true;
  const tick = () => {
    if (livePullRunning) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    pullFromLive().catch(() => {});
    refreshLiveSiteNotes().catch(() => {});
    refreshLiveBake().catch(() => {});
  };
  try {
    initialSyncDone.then(() => {
      /* Boot asks at once: a copy that opens onto a fresh publish follows
         live in the same first poll — incognito, fresh profiles and new
         devices included. */
      try {
        tick();
      } catch {
        window.setTimeout(() => tick(), 200);
      }
    }).catch(() => {});
  } catch {
    window.setTimeout(() => tick(), 200);
  }
  window.setInterval(() => tick(), 5 * 1000);
  /* Waiting copies hurry (publish reaches everywhere): while the notice
     shows, re-read live every 2s instead of only on the loop above — a
     Publish clicked on live/admin lands on local/admin within seconds, with
     no tap here. Hidden tabs still skip; the 60s loop stays for every copy. */
  window.setInterval(() => {
    try {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (!maintenanceShouldWait()) return;
      tick();
    } catch {}
  }, 2000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") tick();
  });
  window.addEventListener("online", () => tick());
  window.addEventListener("focus", () => {
    try { tick(); } catch {}
  });
}

export async function startCms() {
  if (starting) return;
  starting = true;
  /* Same-browser instant sync: one Publish click re-renders every other tab of
     this browser (visitor + admin, desktop + mobile emulation) without a reload. */
  try {
    startCrossTabSync();
  } catch {}
  /* Offline and socketless copies join the moment they can (note 422): the
     network's return or a foregrounding lands the publish at once. */
  try {
    startReturnJoin();
  } catch {}
  /* Re-read raise-only stamps (another tab may have published while this one
     was closed): never manufactured, only witnessed. */
  try {
    rereadPublishStamps();
  } catch {}
  /* Which shared store, if any: the local backend, or the office
     server this copy was pointed at (deploy config or admin console). */
  await initServerUrl().catch(() => {});

  /* Read the stored draft first: applying the cache below writes a draft, which would bury it. */
  const storedDraft = readJSON<{ rev: number; content: Snapshot; dirty?: Record<string, true> } | null>(DRAFT_KEY, null);
  if (storedDraft?.content) {
    draft = normalizeDraft(storedDraft.content);
    draftFromRev = storedDraft.rev || 0;
    dirty = storedDraft.dirty || {};
  }
  draftLoaded = true;
  /* Lapsed slides do not survive a reload — they clear out of the stored draft
     before anything is applied or shown. */
  dropLapsedSlides(true);
  /* While the drawer sits open, a slide's last moment can pass underneath it —
     re-check on the half minute so the row clears by itself. Only notifies when
     something actually lapsed. */
  window.setInterval(() => dropLapsedSlides(true), 30000);
  // Paint instantly; edited sections stay as left; the server syncs over below.
  // …unless this is a new update's first boot (note 253): a fresh extract opens
  // on the new code's own words, never on an older copy's cached paint. The
  // stored draft — the office's own unsaved work — is still adopted above, and
  // anything published while offline still flushes; only the old instant-paint
  // is skipped, and the server sync fills the page in behind it.
  await applySeedOnce().finally(() => { firstBakedSeedCheck = true; notify(); });
  const cached = readJSON<{ rev?: number; overrides?: Snapshot; notes?: number } | null>(CACHE_KEY, null);
  // Paint instantly; edited sections stay as left; the server syncs over below.
  // …on a PROVEN new update's first boot only (note 300: the stored codegen
  // exists and differs — note 253): a fresh extract opens on the new code's
  // own words, never on an older copy's cached paint. A missing or unreadable
  // codegen proves nothing — the cached paint (the last published) stays, so
  // the site can never look new and fresh without a new update. The stored
  // draft — the office's own unsaved work — is still adopted above, and
  // anything published while offline still flushes; only the old instant-paint
  // is skipped on a proven new update, and the server sync fills the page in
  // behind it.
  const freshEyes = storedCodegenProvesNewUpdate();
  /* A proven new update overrides the last one (note 362): the browser's old
     recent-services + resolved-channel caches are dropped once — the shipped bake
     and the next feed read fill the card back in. A missing codegen proves
     nothing (fresh profile has no cache anyway), so nothing else is touched. */
  if (freshEyes) clearRecentCaches();
  /* ...and the draft's guest slot with them (note 408): carried-over guest
     words — the field and both guest keys — go once per update, dirty or
     not, so no unsaved guest row rides into the new update. */
  if (freshEyes) clearDraftGuestSlot();
  /* A proven new update retires the carried click (note 428): the session flag
     below carries a Publish across the stale-check reload onto the next deploy
     — same update, same review. A new update is a new review, so a click from
     before it must never lift the new code in this tab; the office publishes
     again. Same-update reloads keep the carry (consumed below). */
  try {
    if (freshEyes) clearJustPublished();
  } catch {}
  /* Every new deploy starts unsaved-clean (office request): draft + pending
     clear once per deploy ID, so the unsaved list opens fresh. Deploy IDs are
     fresh every build, so this runs on every deploy even when the update
     number is unchanged. Maintenance hold is untouched — Publish still lifts. */
  let freshDeploy = false;
  try {
    freshDeploy = deployProvesFreshDeploy();
  } catch {
    freshDeploy = false;
  }
  if (freshDeploy) {
    try {
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {}
      try {
        localStorage.removeItem(PENDING_KEY);
      } catch {}
      try {
        localStorage.removeItem(AFTER_SAVE_KEY);
      } catch {}
     draft = null;
     draftFromRev = 0;
     dirty = {};
     pending = null;
      /* Unsaved-clean means every unsaved trace: the undo of the last publish,
         the one-step edit undos, and any waiting live preview are from the old
         deploy, so they go with the draft — the new deploy's unsaved list
         opens empty ("Everything is published"). The publish stamp, the deploy
         blessing and the cached words are untouched here: only unsaved work is
         cleared, and Publish still lifts maintenance. */
      try {
        localStorage.removeItem(HISTORY_KEY);
      } catch {}
      history = [];
      editUndos = [];
      previewBase = null;
      previewing = false;
      try {
        clearRecentCaches();
      } catch {}
      try {
        clearDraftGuestSlot();
      } catch {}
      /* Fresh, clean and new admin on every new deploy: the drawer place
         (tab, section, open rows, last page) is per-visit memory — a new
         deploy starts on the admin home, not where the last deploy left off. */
      try {
        sessionStorage.removeItem("wom.cms.drawerView");
      } catch {}
      try {
        sessionStorage.removeItem("wom.cms.drawerOpenSections");
      } catch {}
      try {
        sessionStorage.removeItem("wom.cms.drawerOpenEntry");
      } catch {}
      try {
        sessionStorage.removeItem("wom.cms.drawerTouch");
      } catch {}
      try {
        sessionStorage.removeItem("wom.cms.lastAdminPage");
      } catch {}
      /* One-click-everywhere carry from the old deploy never rides in: an owed
         live-relay retry belongs to the old deploy's words, so the new deploy
         opens with nothing owed. The saved sign-in ends here too on stamped
         builds (note 433; dev-boot restarts keep it per note 436): accounts
         persist, but every deploy is a fresh review — the office signs in
         again. Password generation stays (it names the account, not
         the session). */
      try {
        localStorage.removeItem("wom.cms.relayPending");
      } catch {}
      try {
        relayRetryPayload = null;
      } catch {}
      /* New deploys end admin sessions (note 433): the administrator
         accounts persist server-side, but every deploy is a fresh review —
         the office signs in again. Only the session goes (clearSession
         keeps words, queues and stamps by construction). Note 436: a
         dev-boot restart is not a new review — `npm run dev` mints a fresh
         dev-… id per boot, so ending the session here signed the office
         out on every local restart and the next local Publish only opened
         the sign-in instead of sending (the deployed copy kept working).
         Dev sessions survive restarts; stamped deploys still sign in again. */
      try {
        if (!ownDeployIsDevBoot()) clearSession("deploy");
      } catch {}
      /* New deploy wipes old wakes (note 428): a retired service worker or
         HTTP cache must never serve the previous deploy's shell (the classic
         "stuck on old code" wake). Best-effort, never throws; storage
         (sign-in, stamps) is untouched — only workers/caches go. */
      try {
        wipeOldWakes();
      } catch {}
    } catch {}
  }
  /* Proven new update without a readable deploy proof (note 428): the wipe
     above keys on the deploy ID, which needs storage — when the store was
     unreadable but the codegen proves newness, old wakes still go, and the
     saved session ends like any new deploy (note 433). */
  try {
    if (freshEyes && !freshDeploy) {
      wipeOldWakes();
      try {
        clearSession("deploy");
      } catch {}
    }
  } catch {}
  try {
    markDeploySeen();
  } catch {}
  /* The click across the reload: this tab published, then the stale check
     reloaded it onto the new code. Its new deploy is first seen after its own
     publish clock, so the time witness alone would keep it waiting until a
     second click — carry it instead. Only on this tab (session flag), only
     for the running update, and never for a deploys-ahead copy that never
     published. Staging still follows the clean-stage rules below; only the
     notice lifts. */
  try {
    const held = typeof publishedNotes === "number" && Number.isFinite(publishedNotes) ? Math.floor(publishedNotes) : 0;
    if (justPublishedRecently() && held >= BUILD_NOTES && deployFromMeta && currentDeployId && publishedDeployId !== currentDeployId) {
      markDeployPublished();
      /* Consumed: a later deploy inside the same window must hold again until
         its own publish — one click carries exactly one reload. */
      clearJustPublished();
    }
  } catch {}
  /* Every new deploy stages clean (office request: every new deploy is
     fresh, clean and new — welcome-home slide only, no former publish
     staged, until Recover + Publish). Returning browsers only: a stored
     blessing proves this browser saw an earlier deploy, while a fresh
     profile (never blessed) still adopts the live words normally, so a new
     device joining the live site is never clobbered. Inbound words still
     record on the office disk; only the staged publishable set starts from
     defaults. */
  try {
    if (codeChangedSinceBless() || (freshDeploy && hadPriorBlessing())) {
      cleanStageForNewCode = true;
      overrides = {};
      applied = clone(defaults);
      if (!cleanStageToastShown) {
        cleanStageToastShown = true;
        try { fireToast("New deploy staged.", "info"); } catch {}
      }
    }
  } catch { /* staging falls back to the normal path */ }
  if (cached?.overrides && !freshEyes && !freshDeploy && !cleanStageForNewCode) {
    rev = cached.rev || 0;
    applyOverrides(cached.overrides);
  }
  /* The cache remembers which update its words were published from (note 300):
     a returning copy's own evidence of last-published — raised like any other
     witness, so it stays live on that publish even before (or without) the
     first server answer. Older than the running code it still means wait. */
  if (cached && typeof cached.notes === "number") setPublishedNotes(cached.notes);
  if (cached && typeof (cached as any).publishedDeploy === "string") noteDeployWitness((cached as any).publishedDeploy);
  try {
    if (readJSON<number>(CODEGEN_KEY, 0) !== BUILD_NOTES) writeJSON(CODEGEN_KEY, BUILD_NOTES);
  } catch {
    /* the codegen stamp is best-effort; the paint above already decided */
  }
  history = readJSON<any[]>(HISTORY_KEY, []) || [];
  /* Fresh-deploy enforcement (office request: unsaved opens empty): the reads
     above run after the clearing, so on a new deploy they must stay empty even
     if the store was written again between the two — history reloads here, so
     it is forced back to empty on a fresh deploy. */
  if (freshDeploy) {
    if (history.length) {
      history = [];
      try {
        localStorage.removeItem(HISTORY_KEY);
      } catch {}
    }
    editUndos = [];
    previewBase = null;
    previewing = false;
  }
  try {
    const nn = readJSON<number>(NOTES_KEY, 0);
    /* Raise-only, never wipe (note 300): a transient storage failure keeps the
       in-memory stamp — only a proven new update or an explicit office delete
       may move last-published backwards, and neither does so here. */
    if (typeof nn === "number" && nn > publishedNotes) publishedNotes = Math.floor(nn);
  } catch {
    /* storage unreadable — the in-memory stamp stands */
  }
  /* No manufactured stamp (note 300 — the forced hold is gone): a copy that
     is behind already waits on its witnessed stamp, and a copy with no stamp
     waits as unreviewed until the server or the feed reports the publish.
     Writing BUILD_NOTES - 1 here used to drag every stamp-less copy — fresh
     desktop, wiped store, slow server — back into update-mode with no new
     update, and persist it. The gate now decides from evidence alone. */
  pending = readJSON<Snapshot | null>(PENDING_KEY, null);
  /* The pending read above runs after the clearing: on a fresh deploy it stays
     cleared — an offline queue from the old deploy never rides in as unsaved. */
  if (freshDeploy && pending) {
    pending = null;
    try {
      localStorage.removeItem(PENDING_KEY);
    } catch {}
  }
  /* Boot numbers are final here (seed + stored stamp): bump once so the
     maintenance notice re-evaluates instead of sticking with first paint
     (note 278). One extra render, boot only. */
  version += 1;
  /* The drawer mounts first, so the stored draft arriving late is put on the page (note 83). */
  showDraftIfEditing();
  notify();
  /* Sleep-free (note 413): heal wiped uploads shortly after boot, on return,
     online AND offline, and every few minutes while open — blank-free without
     an office click. Offline the heal proves nothing and skips the restore,
     but the cached copy keeps painting, so slides stay live with or without
     network; coming back online restores at once. */
  scheduleUploadHeal(2500);
  try {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") scheduleUploadHeal(800);
    });
    window.addEventListener("online", () => scheduleUploadHeal(800));
    window.addEventListener("offline", () => scheduleUploadHeal(800));
    window.setInterval(() => {
      healMissingUploads().catch(() => {});
    }, 30 * 1000);
  } catch {}

  if (!socketFactory()) {
    status = "local";
    localOnly = true;
    connNote = "no office address found for this copy";
    notify();
    /* No socket anywhere: the live feed keeps this copy fresh instead. */
    startFeed();
    /* A late-arriving server address is joined with no reload. */
    watchForServer();
    /* Live publishes pull themselves home while an office tab is open. */
    startLivePull();
    /* ...and every connected tab re-asks the rev stamp, so a missed shout
       still lands the publish within the half minute. */
    startContentWatch();
    setBootReady();
    return;
  }
  /* A tab coming back re-reads the server (missed nudges); throttled, never mid-sync. */
  let lastFocusSync = 0;
  let focusSyncing = false;
  const refocus = () => {
    if (document.visibilityState === "hidden" || !socket || status !== "online") return;
    if (focusSyncing || Date.now() - lastFocusSync < 5000) return;
    focusSyncing = true;
    lastFocusSync = Date.now();
    syncFromServer()
      .catch(() => {})
      .finally(() => {
        focusSyncing = false;
      });
  };
  window.addEventListener("focus", refocus);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refocus();
  });
  /* Hold the first paint until the first sync attempt settles: after a publish
     the numbers already say live, so no maintenance flash; in the update window
     they say wait. Never holds longer than the open timeout. */
  initialSyncPending = true;
  initialSyncDone = new Promise<void>((res) => {
    initialSyncResolve = res;
  });
  connect();
  /* Live publishes pull themselves home while an office tab is open. */
  startLivePull();
  /* ...and every connected tab re-asks the rev stamp, so a missed shout
     still lands the publish within the half minute. */
  startContentWatch();
  /* ...and the static mirror hurries the click on connected tabs too: the
     office backend may trail live (minute loop) while the mirror has no cold
     boot — same guards, so it can only hurry a publish, never release new
     code. This is what lets incognito, fresh profiles and new devices lift
     without a reload. */
  try { startFeed(); } catch {}
  try {
    await Promise.race([
      initialSyncDone,
      new Promise<void>((res) => window.setTimeout(() => res(), REQUEST_TIMEOUT + 1000)),
    ]);
  } catch {
  } finally {
    setBootReady();
  }
}

/* Drop a dead socket so the next attempt starts fresh (a kept one blocks retries). */
function dropSocket() {
  const sock = socket;
  socket = null;
  try {
    (sock?.close as any)?.call(sock);
  } catch {}
}

/* A user-initiated join: fresh backoff, no waiting out the timer, no dead socket. */
export async function retryNow() {
  reconnectAttempt = 0;
  if (reconnectTimer) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
  }
  if (socket && status !== "online") dropSocket();
  /* An address that arrived since boot (console override, deploy file, office started late). */
  if (!socketFactory()) {
    try {
      await refreshServerUrl();
    } catch {}
  }
  if (!socket && socketFactory()) connect();
  else notify();
}

/* An open that never settles must still end (the raw-socket path already has one). */
function openTimeout(ms: number): Promise<void> {
  return new Promise<void>((_, reject) => {
    window.setTimeout(() => reject(new Error("open timeout")), ms);
  });
}

function connect() {
  if (socket) {
    /* A live connection is kept; a dead one is dropped so this attempt is real. */
    if (status === "online") {
      settleInitialSync();
      return;
    }
    dropSocket();
  }
  /* No server anywhere: stand alone (and join one quietly if it appears later). */
  if (!socketFactory()) {
    status = "local";
    localOnly = true;
    connNote = "no office address found for this copy";
    notify();
    startFeed();
    watchForServer();
    settleInitialSync();
    return;
  }
  status = "connecting";
  notify();
  let sock: any;
  try {
    sock = socketFactory()!();
  } catch (err) {
    console.warn("cms: could not create socket", err);
    status = "offline";
    connNote = String((err as any)?.message || err || "could not open the server").slice(0, 120);
    notify();
    scheduleReconnect();
    settleInitialSync();
    return;
  }
  socket = sock;
  try {
    officeConnId = (sock as any)?.connId || "";
  } catch {
    officeConnId = "";
  }
  if ("binaryType" in sock) sock.binaryType = "arraybuffer";

  const opened = Promise.race([
    sock.opened instanceof Promise ? sock.opened : waitForOpen(sock),
    openTimeout(REQUEST_TIMEOUT),
  ]);

  opened
    .then(async () => {
      /* A dropped socket's late open changes nothing. */
      if (socket !== sock) {
        settleInitialSync();
        return;
      }
      reconnectAttempt = 0;
      status = "online";
      connNote = "";
      notify();
      sock.addEventListener?.("close", onClose);
      sock.addEventListener?.("message", onMessage);
      await syncFromServer();
      // Restore the admin session for this browser tab, if there is one.
      // Only an explicit denial ends it (note 296): a hiccup in the re-login
      // must never burn the saved session, or one bad minute logs the office
      // out for good. Anything else (offline, rate, transport error) keeps
      // the session for the next attempt. Idle and new-deploy sessions never
      // re-prove (note 433) — the office signs in again instead.
      const saved = silentSessionUsable();
      if (saved) {
        try {
          const res = await login(saved, true);
          if (!res.ok && res.error === "denied") clearSession();
          else if (res.ok) await flushPending();
        } catch {}
      }
      // Converge in one pass: the heal above (or another editor) may have
      // moved the server while this tab was gone.
      try {
        await syncFromServer();
      } catch {}
      // If the editor saved the website for us mid-publish, finish that publish
      // now — this is the permanent server, so the content belongs here.
      await resumePlannedPublish();
      settleInitialSync();
    })
    .catch((err: any) => {
      /* A dropped attempt's late failure changes nothing. */
      if (socket !== sock) {
        settleInitialSync();
        return;
      }
      socket = null;
      status = "offline";
      connNote = String(err?.message || err || "unreachable").slice(0, 120);
      notify();
      scheduleReconnect();
      console.warn("cms: server unavailable", err?.message || err);
      settleInitialSync();
    });
}

/* Offline devices land the publish the moment they can (note 422): the
   reconnect backoff may be parked half a minute out, and the watch ticks skip
   a socketless copy — so the network's return, or a foregrounding with no
   socket, joins at once instead of waiting the timer out. Connected copies
   and standalone copies (no address) no-op: the former already sync, the
   latter have no server to join. A failed join just re-arms the backoff. */
let returnJoinStarted = false;
function startReturnJoin() {
  if (returnJoinStarted) return;
  returnJoinStarted = true;
  const join = (fresh: boolean) => {
    try {
      /* Any admin device controls every visitor (office request): a
         device-only publish still owes its words to the shared backend, so
         the return-join never skips a copy that went local — it joins and
         flushes the queue instead of stranding per device. Connected copies
         and standalone copies (no address) still no-op. */
      if (socket || !socketFactory()) return;
      if (status === "connecting") return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      /* The network just returned: retry fast, not on the old backoff. A
         foregrounding only expedites one attempt and keeps the backoff. */
      if (fresh) reconnectAttempt = 0;
      if (reconnectTimer) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = 0;
      }
      connect();
      /* A code update may have shipped while this copy was gone: re-check at
         once so it reloads onto the new bundle instead of proving the old. */
      try {
        checkStaleBuild().catch(() => {});
      } catch {}
    } catch {}
  };
  window.addEventListener("online", () => join(true));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") join(false);
  });
  window.addEventListener("focus", () => join(false));
  /* Late devices find the server within seconds: a 15s loop re-tries the
     join even when no return event fired (sleep-wake with the tab already
     visible). Connected and standalone copies no-op inside join(). */
  window.setInterval(() => {
    try { join(false); } catch {}
  }, 15_000);
}

/* A standalone copy joins a server that appears after boot, quietly. */

/* The server bumps this on every main-password change; older sessions sign out. */
const PWGEN_KEY = "wom.cms.pwgen";

/* Which account this browser's saved session belongs to ("main" or "sub"): a
   main-password change ends main sessions but leaves sub-admins signed in. */
const PWROLE_KEY = "wom.cms.pwrole";

function knownPwgen(): number | null {
  try {
    const raw = localStorage.getItem(PWGEN_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function savedPwRole(): string {
  try {
    return localStorage.getItem(PWROLE_KEY) || "";
  } catch {
    return "";
  }
}

/* This sign-in just proved itself against the server: remember which password
   generation (and which account) it belongs to. Never clears — proving beats
   guessing. */
function recordPwgen(pw: unknown, role: string) {
  if (typeof pw !== "number" || !Number.isFinite(pw)) return;
  try {
    localStorage.setItem(PWGEN_KEY, String(pw));
    if (role === "main" || role === "sub") localStorage.setItem(PWROLE_KEY, role);
  } catch {}
}

/* Returns false when this tab's session was just cleared. */
function noteServerPwgen(pw: unknown): boolean {
  if (typeof pw !== "number" || !Number.isFinite(pw)) return true;
  const known = knownPwgen();
  if (known === null || known === pw) {
    if (known === null) recordPwgen(pw, savedPwRole() || "main");
    return true;
  }
  const hasSession = authed || !!sessionPassword();
  if (hasSession && savedPwRole() !== "sub") {
    /* A number alone never signs this tab out (note 296): a restarted box
       reports generation 0 with no password configured yet, and burning the
       saved session on that would log the office out on every restart — the
       re-login below would never even be attempted. The saved session
       re-proves itself instead: only an explicit denial ends it. Idle and
       new-deploy sessions never re-prove (note 433): the office signs in
       again instead. */
    recordPwgen(pw, savedPwRole() || "main");
    if (sessionIdle() || !sessionDeployMatches()) {
      clearSession(sessionDeployMatches() ? "idle" : "deploy");
      return false;
    }
    const saved = sessionPassword();
    if (saved) {
      notify();
      login(saved, true)
        .then((res) => {
          if (!res.ok && res.error === "denied") {
            clearSession();
          }
        })
        .catch(() => {});
      return true;
    }
    clearSession();
    return false;
  }
  recordPwgen(pw, savedPwRole() || "main");
  return true;
}

/* This browser's office-server address (typed on the sign-in card); "" when unset. */
export function officeServerOverride(): string {
  return serverOverride();
}
/* Point this copy at the office server ("" clears it); signing in joins it. */
export function setOfficeServerOverride(url: string) {
  setServerOverride(url);
}
/* Join the shared server on demand (bounded wait); a sign-in always tries live first. */
export async function ensureOnline(timeoutMs = 8000): Promise<boolean> {
  if (socket && status === "online") return true;
  await retryNow();
  if (!socket) return false;
  const deadline = Date.now() + Math.max(1000, timeoutMs);
  while (Date.now() < deadline) {
    if (socket && status === "online") return true;
    /* No server anywhere: joining later is watchForServer's job, not this wait's. */
    if (status === "local" && !socketFactory()) return false;
    if (!socket && !reconnectTimer && socketFactory()) connect();
    await new Promise((r) => setTimeout(r, 250));
  }
  return !!(socket && status === "online");
}
let watchingForServer = false;
function watchForServer() {
  if (watchingForServer) return;
  watchingForServer = true;
  let checking = false;
  const check = async () => {
    if (!localOnly || socket || checking) return;
    checking = true;
    try {
      /* Fresh resolution every check (not the boot cache): this is what lets
         an open tab join a server that appeared later with no reload. */
      await refreshServerUrl().catch(() => {});
      if (!localOnly || socket) return;
      if (socketFactory()) {
        localOnly = false;
        notify();
        connect();
      }
    } finally {
      checking = false;
    }
  };
  /* Late/returning offline devices find the server within seconds: a 15s
     loop plus an instant join on return (online, foreground, focus) — a
     Publish never waits out a minute timer. */
  window.setInterval(() => check().catch(() => {}), 15_000);
  try { check().catch(() => {}); } catch {}
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") check().catch(() => {});
  });
  window.addEventListener("online", () => check().catch(() => {}));
  window.addEventListener("focus", () => check().catch(() => {}));
}

function waitForOpen(sock: any) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error("timeout")), REQUEST_TIMEOUT);
    sock.addEventListener("open", () => {
      window.clearTimeout(timer);
      resolve();
    });
    sock.addEventListener("close", (e: any) => {
      window.clearTimeout(timer);
      reject(new Error("closed: " + (e?.code ?? "")));
    });
    sock.addEventListener("error", () => {
      window.clearTimeout(timer);
      reject(new Error("socket error"));
    });
  });
}

/** Another editor published or staged: staged drafts pull straight away. */
function onMessage(event: any) {
  const data = event?.data;
  if (typeof data !== "string") return;
  if (data.indexOf('"drev"') !== -1) {
    try {
      const msg = JSON.parse(data);
      if (msg && typeof msg.drev === "number") {
        fetchSharedDraft().catch(() => {});
        return;
      }
    } catch {}
  }
  if (data.indexOf("rev") === -1) return;
  syncFromServer().catch(() => {});
}

function onClose(event: any) {
  socket = null;
  /* The sign-in survives a dropped connection (note 296): sleep/wake cycles,
     server restarts and network blips all close the socket, and signing the
     office out on every one of them — then burning the saved session on a
     flaky re-login — is how tabs ended up logged out minutes after opening.
     The reconnect re-proves the saved session; only an explicit denial ends
     it. Offline work keeps queueing into pending either way. */
  if (event?.code === 4403) {
    // embedding blocked elsewhere is permanent: stay local.
    status = "local";
    localOnly = true;
    connNote = "this page is embedded where the server is blocked";
    notify();
    startFeed();
    return;
  }
  status = "offline";
  connNote = "connection lost — retrying";
  notify();
  startFeed();
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = Math.min(4000, 250 * Math.pow(1.7, reconnectAttempt++)) + Math.random() * 150;
  reconnectTimer = window.setTimeout(() => {
    reconnectTimer = 0;
    connect();
  }, delay);
}

/* One pull in flight (swift, no herd): shouts, ticks, hurry lanes, refocuses
   and visibility/online/focus handlers all ask at once — they share the same
   pull instead of stacking concurrent full-content reads on a waking server. */
let serverSyncInflight: Promise<void> | null = null;
async function syncFromServer(): Promise<void> {
  if (serverSyncInflight) {
    try { await serverSyncInflight; } catch {}
    return;
  }
  const run = syncFromServerInner().catch(() => {});
  serverSyncInflight = run;
  try { await run; } finally { if (serverSyncInflight === run) serverSyncInflight = null; }
}
async function syncFromServerInner() {
  const raw = await socket.rpc.getContent("");
  const res = JSON.parse(raw);
  if (!res?.ok) return;
  /* Captured before the verdict below flips the gate: a bless-only publish
     moves no rev the chain can see, so the flip itself is the paint signal. */
  let wasWaiting = false;
  try { wasWaiting = maintenanceShouldWait(); } catch { wasWaiting = false; }
  /* A reload must not strand the live site: once per session, pick up any
     carry an earlier session still owes the live box (it syncs itself, then
     rebuilds from what this copy holds). */
  if (!relayResumeTried) {
    try {
      resumeRelayRetry();
    } catch {}
  }
  /* A changed office password signs this tab's old session out by itself. */
  noteServerPwgen(res.pwgen);
  let server: Snapshot = {};
  try {
    server = res.sections ? JSON.parse(res.sections) : {};
  } catch (err) {
    console.warn("cms: could not read the server content", err);
    return;
  }
  const serverRev = typeof res.rev === "number" ? res.rev : 0;
  /* Server-authoritative verdict (note 427): recorded from EVERY live answer —
     words or empty, seeded or live — before any guard returns, so the notice
     below decides from the shared backend instead of this device's stamps. */
  try {
    noteServerVerdict(res.notes, Object.keys(server).length, (res as any).at, (res as any).publishDeploy, (res as any).code);
  } catch {}
  /* The server's ~15-minute undo window rides every content answer (note 291). */
  const undoLeft = typeof res.undoLeft === "number" ? Math.max(0, Math.floor(res.undoLeft)) : 0;
  undoUntilAt = undoLeft > 0 ? Date.now() + undoLeft * 1000 : 0;
  const differs = serverRev !== rev || JSON.stringify(server) !== JSON.stringify(overrides);
  /* Seeded fallback, older than what this tab holds (note 290): the server
     restarted without a disk and came back on its last deployed bake, while
     this tab still carries words published on live AFTER that deploy. Painting
     the older bake would clear those newer words by itself — so keep showing
     them, stash them for the server, and let an office tab put them back up
     (healEmptyServer moves the server forward, never backward). Fresh tabs
     (nothing held) and newer server answers fall through to the normal path.
     Deliberate restores are never marked seeded, so they still apply. */
  if ((res as any).seeded === true && Object.keys(overrides).length && serverRev < rev) {
    if (pending) pending = { ...clone(pending), ...clone(overrides) };
    else if (!plannedPublish()) pending = clone(overrides);
    if (pending) writeJSON(PENDING_KEY, pending);
    if (authed) {
      try {
        await healEmptyServer("Office words put back after the server fell back to its last deploy");
      } catch {}
    }
    notify();
    return;
  }
  /* Note 301: a blank answer can never bless and never clear — the empty
     guard runs BEFORE the publish stamp is adopted, so only a live answer
     moves maintenance. */
  if (!Object.keys(server).length && Object.keys(overrides).length) {
    if (pending) pending = { ...clone(pending), ...clone(overrides) };
    else if (!plannedPublish()) pending = clone(overrides);
    if (pending) writeJSON(PENDING_KEY, pending);
    if (authed) {
      try {
        await healEmptyServer();
      } catch {}
    }
    notify();
    return;
  }
  /* The publish stamp alone can flip the maintenance notice (note 278): it
     must re-render even when the content itself is unchanged. Reaching here
      means the answer is live (note 296) — the seeded + empty holds above
      already returned. */
  /* Remember what the server attested for the office console (`__maintState`
     below): notes, code word, deploy, clock and word count. */
  try {
    lastServerWitness = {
      notes: typeof res.notes === "number" ? Math.floor(res.notes) : 0,
      code: typeof (res as any).code === "string" ? (res as any).code : "",
      deploy: typeof (res as any).publishDeploy === "string" ? (res as any).publishDeploy : "",
      at: typeof res.at === "number" ? Math.floor(res.at) : 0,
      words: Object.keys(server).length,
    };
  } catch {
    lastServerWitness = null;
  }
  const notesBefore = publishedNotes;
  if (typeof res.notes === "number") setPublishedNotes(res.notes);
  const notesLifted = publishedNotes > notesBefore;
  const deployLifted = noteDeployWitness((res as any).publishDeploy);
  /* Publish clock: any live answer stamped from the running update records
     its clock, so the post-deploy witness in the gates releases this deploy
     even when the publish came from a different deploy id. Seeded/empty
     answers already returned above; cross-update answers (notes beyond this
     bundle) never record — the stale path owns those. */
  try {
    if (typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES && typeof res.at === "number" && res.at > 0) {
      notePublishAt(res.at);
    }
  } catch {}
  /* Local copies (npm run dev / standalone preview) lift on a witnessed
     same-update publish that is NEWER than this copy's first sighting (office
     request: an unsaved change showing means no Publish was clicked — a stale
     publish the backend already had must never clear the local notice by
     itself). Same strict rule as the deploy twin below: a real new click
     stamps a newer clock and lifts; anything older predates this copy and
     still holds until its own click. */
  let serverPublishIsNew = false;
  try {
    serverPublishIsNew = typeof res.at === "number" && res.at > 0 && deployFirstSeenAt > 0 && res.at > deployFirstSeenAt;
  } catch {
    serverPublishIsNew = false;
  }
  try {
    if (!deployFromMeta && typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES && serverPublishIsNew) {
      blessRunningCode();
    }
  } catch {}
  /* Late-joining local copy (office request: a live/admin publish clears the
     local notice with no local click): the server already holds a same-update
     publish attested to this code — this copy simply first saw its deploy
     after it stamped, so the strictly-newer rule above never fires. Bless the
     code so the notice lifts. Stages nothing, moves/loses no words: same
     update only (never across), never on seeded answers (those returned
     above), never on an empty answer, never with unsaved work of its own
     pending, never in a clean stage (a new code arrival still takes its
     explicit Publish or Recover). */
  try {
    if (
      !deployFromMeta &&
      (res as any).seeded !== true &&
      Object.keys(server).length > 0 &&
      typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES &&
      typeof (res as any).code === "string" && (res as any).code
    ) {
      noteCodeWitness((res as any).code, res.notes);
    }
  } catch {}
  /* Same-code attestation rides the same answer: a backend running this code
     with this code published lifts the number gate headless — a live publish
     clears the local notice with no tab open and no click needed. Timeless by
     office request (one Publish clears every device, online or off, with no
     per-device click): a same-update publish attested to this code with real
     words IS the review, whenever this copy first saw its deploy — an old
     publish can never qualify, because only a publish from this update and
     this code attests, and anything older names a different update or a
     different word. (The unstamped local twin above keeps its strictly-newer
     rule: there an unsaved change showing means no Publish was clicked.) */
  const codeWitnessed = noteCodeWitness((res as any).code, res.notes);
  /* A publish from the running update releases its deploy (notes 420–421,
     office request: one Publish click lifts every deploy — a stale phone, a
     rebuild, a brand-new device or browser, any copy whose id differs — with
     no second click, ever). The same-ID witness above only matches a publish
     stamped from this exact deploy; the rule beside it releases on proof
     instead of timing: a server publish stamped from the running update,
     carrying real words and attested to this code, IS a publish for this
     deploy, whenever this deploy first went live. Timing can no longer strand
     a copy — a publish that landed before this deploy opened counts exactly
     like one that landed after. Never across updates (a newer update names a
     different stamp, an older one too), never on a different code word (new
     code still waits for its own publish), never on an empty answer, and
     never on a copy with no stamped deploy (local dev keeps its number
     gate). A clean stage with queued office work still stages nothing
     inbound until Recover or an explicit Publish — only the notice lifts. */
  if (
    (!cleanStageForNewCode || pendingSections().length === 0) &&
    deployFromMeta && currentDeployId &&
    publishedDeployId !== currentDeployId &&
    codeWitnessed &&
    typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES &&
    Object.keys(server).length > 0
  ) {
    markDeployPublished();
    try {
      lastReleaseBy = "server-word-witness";
    } catch {}
  }
  /* Skew-tolerant twin of the block above: the publish clock recorded a moment
     ago already encodes "a same-update publish landed after this deploy was
     first seen", so release here too — even for bless-only publishes (empty
     section sets), code drift, or a clean-staged office copy. Staging is
     untouched (only the notice lifts); words still stage per the rules above.
     Seeded/empty answers already returned, and cross-update notes never
     recorded, so this cannot release across updates. */
  try {
    if (
      deployFromMeta && currentDeployId &&
      publishedDeployId !== currentDeployId &&
      typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES &&
      postDeployPublishWitnessed()
    ) {
      markDeployPublished();
    }
  } catch {}

  /* Late-join lift (first publish after a new deploy must clear devices that
     opened it AFTER the click): the clock above only releases deploys that
     were already seen, and the same-ID witness only matches a publish stamped
     from this exact deploy — so a phone that first opened the new deploy
     after the publish kept waiting until somebody published again. A live
     server answer stamped from this same update AND this same code, carrying
     real words (never empty — a fallback bake stamped from this update names
     a publish that really happened, so it releases too), IS that review —
     release this deploy with no second click. Never across updates (notes must
     equal this bundle), never for a different code word, never with this
     copy's own unsaved work pending (mid-edit desks still wait). Staging
     follows the normal path below: the stamp moves first, so the words stage
     in this same sync and visitors see the published site, not an empty shell. */
  try {
    if (
      deployFromMeta && currentDeployId &&
      publishedDeployId !== currentDeployId &&
      typeof res.notes === "number" && Math.floor(res.notes) === BUILD_NOTES &&
      typeof (res as any).code === "string" && (res as any).code && (res as any).code === runningCode &&
      Object.keys(server).length > 0
    ) {
      setPublishedNotes(BUILD_NOTES);
      markDeployPublished();
    }
  } catch {}
  rev = serverRev;
  updatedAt = res.at || 0;
  updatedBy = res.by || "";
  log = Array.isArray(res.log) ? res.log : [];
  if (differs) {
    /* An empty server answer must never clear published words (note 289):
       a restarted box with no disk, a fresh deploy — the server comes back
       with nothing while this tab still holds what the office published.
       Painting that emptiness would wipe the site, the cache and the draft
       on every tab at once. Published words clear only when the office
       deletes them or a new update lands — so keep showing them, stash them
       for the server, and put them straight back up from an office tab.
       (Handled above before the stamp: reaching here with an empty server
       means this tab holds nothing, so the defaults stand.) */
    if (!Object.keys(server).length && Object.keys(overrides).length) {
      if (pending) pending = { ...clone(pending), ...clone(overrides) };
      else if (!plannedPublish()) pending = clone(overrides);
      if (pending) writeJSON(PENDING_KEY, pending);
      if (authed) {
        try {
          await healEmptyServer();
        } catch {}
      }
      notify();
      return;
    }
    /* First contact with a fresh permanent server: carry over what was published. */
    if (!Object.keys(server).length && Object.keys(overrides).length && !pending && !plannedPublish()) {
      pending = clone(overrides);
      writeJSON(PENDING_KEY, pending);
    }
    /* Clean-stage for a new code arrival stages nothing inbound while the
       office has unsaved work (Recover or an explicit Publish stages it).
       Copies with nothing unsaved (visitors) always take the published words,
       so one Publish click paints every browser — never a clean shell. */
    if (!cleanStageForNewCode || pendingSections().length === 0) {
      /* A live adoption this tab already paints (note 437): the office
         server below may not know it yet (signed-out tab, mid-edit desk) —
         never paint the older store over the newer live words. The live tick
         records them durably once the desk allows; until the server proves
         newer, the paint stands. */
      if (liveAdoptBeatsServer((res as any).at, (res as any).notes)) {
        /* stamps above already moved; the paint stays live-adopted */
      } else {
        applyOverrides(server);
        try {
          if (typeof res.at === "number" && res.at > 0) {
            const u = readUnrecordedLive();
            if (u && res.at >= u.at) clearUnrecordedLive();
          }
        } catch {}
      }
     writeCache();
   }
  }
  /* Stamp moved (same or new content): bump so the maintenance notice
     re-evaluates at once instead of sticking with first paint — no reload.
     The bump rides every path above (differs or not) whenever the stamp
     moved, so other browsers lift in the same poll. */
  try {
    /* One bump per real change: the waiting→live flip, adopted words, or a
       moved stamp — never a steady-state re-render every sync. A settled
       copy (already live, nothing new) skips the bump; its status text still
       flows through the notify() below. */
    if (wasWaiting || differs || notesLifted || deployLifted) version += 1;
  } catch {}
  notify();
}

/** The server came back empty while this tab holds published words: put the
    whole live set straight back up (values only, never deletions), so one
    office tab heals the box with no publish click needed. Visitors' tabs
    simply keep showing their words until then. */
async function healEmptyServer(why = "Office words put back after the server came back empty"): Promise<boolean> {
  if (!pending || !socket || status !== "online" || !authed) return false;
  const ids = Object.keys(pending);
  if (!ids.length) return false;
  const sections: Record<string, string> = {};
  for (const id of ids) sections[id] = JSON.stringify((pending as Snapshot)[id]);
  /* Heal, never bless (note 293): the words come back, but waiting visitors
     stay waiting until the office publishes for real. */
  const res = await sendPatch(sections, ids, why, false);
  if (!res.ok) return false;
  rev = res.rev ?? rev;
  pending = null;
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {}
  writeCache();
  notify();
  return true;
}

/** Another editor published while this admin has a draft: keep the sections
    this admin actually touched, adopt the new content everywhere else. */
function rebaseDraft() {
  if (!draft) return;
  for (const def of SECTION_DEFS) {
    if (!dirty[def.id]) draft[def.id] = clone(applied[def.id]);
  }
  persistDraft();
}

/* ------------------------------------------- shared draft (multi-admin) */
/* One admin's unsaved work is every admin's: staged sections are shared through
   this backend (same backend only — cross-site sharing is still Publish), and
   adopted here only where this tab holds no unsaved edits of its own. Sections
   this tab did touch keep this tab's words; the office coordinates the rest. */
const DRAFT_SHARE_CHANNEL = "wom.cms.draft";
let sharedDrevSeen = 0;
let sharedStageTimer = 0;
let lastStagedSig = "";
let sharedFetching = false;
let sharedWatchStarted = false;
/** Ping same-browser admin tabs that a new shared draft revision staged. */
function sharedDraftChannelPing(): void {
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(DRAFT_SHARE_CHANNEL);
      try {
        ch.postMessage({ t: Date.now() });
      } finally {
        try {
          ch.close();
        } catch {}
      }
    }
  } catch {}
}
/** Stage this tab's dirty sections for every admin, debounced (typing bursts
    stage once). Never throws; silently skips while signed out or offline. */
function stageSharedDraftSoon(): void {
  try {
    if (!draft || !draftLoaded || !authed || !socket || status !== "online") return;
    if (sharedStageTimer) return;
    sharedStageTimer = window.setTimeout(() => {
      sharedStageTimer = 0;
      void stageSharedDraftNow().catch(() => {});
    }, 1500);
  } catch {}
}
async function stageSharedDraftNow(): Promise<void> {
  try {
    if (!draft || !draftLoaded || !authed || !socket || status !== "online") return;
    const ids = Object.keys(dirty).filter((id) => !!sectionById(id)).slice(0, 24);
    if (!ids.length) return;
    const sections: Record<string, string> = {};
    let total = 0;
    for (const id of ids) {
      let s = "";
      try {
        s = JSON.stringify((draft as Snapshot)[id]);
      } catch {
        continue;
      }
      if (typeof s !== "string" || !s.length || s.length > 200000) continue;
      total += s.length;
      if (total > 1500000) break;
      sections[id] = s;
    }
    const keys = Object.keys(sections);
    if (!keys.length) return;
    /* Change signature (ids + sizes + head/tail): identical drafts never re-post. */
    const sig = keys
      .sort()
      .map((k) => k + ":" + sections[k].length + ":" + sections[k].slice(0, 32) + ":" + sections[k].slice(-32))
      .join("|");
    if (sig === lastStagedSig) return;
    const res = JSON.parse(await (socket as any).rpc.stageDraft(JSON.stringify({ sections, by: editorName() })));
    if (res && res.ok && typeof res.drev === "number") {
      lastStagedSig = sig;
      if (res.drev > sharedDrevSeen) sharedDrevSeen = res.drev;
      sharedDraftChannelPing();
    }
  } catch {}
}
/** Fetch the shared draft and adopt what this tab did not touch itself. */
async function fetchSharedDraft(): Promise<void> {
  if (sharedFetching) return;
  try {
    if (!draftLoaded || !authed || !socket || status !== "online") return;
    sharedFetching = true;
    const res = JSON.parse(await (socket as any).rpc.getSharedDraft(""));
    if (!res || !res.ok || typeof res.drev !== "number") return;
    if (res.drev <= sharedDrevSeen) return;
    sharedDrevSeen = res.drev;
    const incoming = res.sections && typeof res.sections === "object" ? res.sections : {};
    const d = getDraft();
    let touched = false;
    for (const id of Object.keys(incoming)) {
      const def = sectionById(id);
      if (!def) continue;
      const raw = incoming[id];
      if (typeof raw !== "string" || !raw.length || raw.length > 200000) continue;
      let parsed: any;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object") continue;
      if (sameJSON((d as Snapshot)[id], parsed)) continue;
      /* Silent last-writer-wins: a section this tab already touched keeps
         this tab's own words — no toast either way, the preview simply
         shows what stands. */
      if ((dirty as any)[id]) continue;
      (d as Snapshot)[id] = parsed;
      (dirty as any)[id] = true;
      touched = true;
    }
    if (touched) {
      persistDraft();
      notify();
      applyDraftLiveSoon();
      try {
        scheduleUploadHeal(800);
      } catch {}
    }
  } catch {
  } finally {
    sharedFetching = false;
  }
}
/** Poll the shared draft (same-backend admins) + instant same-browser pings. */
function startSharedDraftWatch(): void {
  if (sharedWatchStarted) return;
  sharedWatchStarted = true;
  try {
    if (typeof BroadcastChannel !== "undefined") {
      const ch = new BroadcastChannel(DRAFT_SHARE_CHANNEL);
      ch.onmessage = () => {
        fetchSharedDraft().catch(() => {});
      };
    }
  } catch {}
  try {
    window.setInterval(() => {
      try {
        if (document.visibilityState === "hidden") return;
        if (!authed || !socket || status !== "online") return;
        fetchSharedDraft().catch(() => {});
      } catch {}
    }, 15000);
  } catch {}
  try {
    window.addEventListener("online", () => {
      fetchSharedDraft().catch(() => {});
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") fetchSharedDraft().catch(() => {});
    });
  } catch {}
}

function sessionPassword(): string {
  try {
    return sessionStorage.getItem(SESSION_KEY) || "";
  } catch {
    return "";
  }
}

/* The deploy scope a session belongs to: the stamped deploy id on deployed
   copies, the running update on unstamped local copies. Dev-boot ids
   (npm run dev mints a fresh dev-… per boot for the maintenance ritual)
   never name a served build, so they must not scope the session — else
   every dev restart signs the office out and local Publish opens the
   sign-in while the deployed copy (stable id) keeps working. */
function sessionScope(): string {
  try {
    if (deployFromMeta && currentDeployId && currentDeployId.indexOf("dev-") === 0) return "notes-" + BUILD_NOTES;
    if (deployFromMeta && currentDeployId) return currentDeployId;
  } catch {}
  return "notes-" + BUILD_NOTES;
}

/* True when the saved session belongs to this deploy. Sessions saved before
   this rule (no scope recorded) do not carry over — a new deploy signs in. */
function sessionDeployMatches(): boolean {
  try {
    const scope = sessionStorage.getItem(SESSION_DEPLOY_KEY) || "";
    return !!scope && scope === sessionScope();
  } catch {
    return false;
  }
}

/* Record an admin action (successful sign-in or admin write). Shared across
   tabs, so activity anywhere keeps the office signed in everywhere. */
function touchAdminActivity(): void {
  try {
    localStorage.setItem(LAST_ADMIN_AT_KEY, JSON.stringify(Date.now()));
  } catch {}
}

/* True when no admin action is on record within the last 15 minutes. */
function sessionIdle(): boolean {
  try {
    const raw = localStorage.getItem(LAST_ADMIN_AT_KEY);
    const n = raw === null ? 0 : Number(JSON.parse(raw));
    if (!Number.isFinite(n) || !(n > 0)) return true;
    return Date.now() - Math.floor(n) > SESSION_IDLE_MS;
  } catch {
    return true;
  }
}

/* The saved session's password when it may still prove itself, else "": the
   session must belong to this deploy (a new deploy signs in again) and an
   admin action must be on record within the last 15 minutes (idle sessions
   fail until sign-in again). Anything else clears the saved session here,
   so a silent re-login can never bypass the gate. */
function silentSessionUsable(): string {
  try {
    const saved = sessionPassword();
    if (!saved) return "";
    if (!sessionDeployMatches()) {
      clearSession("deploy");
      return "";
    }
    if (sessionIdle()) {
      clearSession("idle");
      return "";
    }
    return saved;
  } catch {
    return "";
  }
}
/* Last sign-out reason for the sign-in card (note 433): "idle" (15 minutes
   without an admin action), "deploy" (a new deploy ended the session), or
   "" (explicit sign-out, denied password, server refusal). */
let signOutReason = "";
export function lastSignOutReason(): string {
  return signOutReason;
}
function clearSession(reason?: string) {
  /* Sign-out ends the session only (note 297): the saved password goes, the
     admin flags drop, and the tab re-renders signed out. Held words, queued
     work and the publish stamp are untouched here — only an explicit office
     delete (resetLocalCopy) may clear them (note 300). */
  signOutReason = reason === "idle" || reason === "deploy" ? reason : "";
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(SESSION_DEPLOY_KEY);
  } catch {}
  try {
    localStorage.removeItem(PWROLE_KEY);
  } catch {}
  authed = false;
  myRole = null;
  myName = "";
  notify();
}

/* Publish-shaped refusal for a dead session (note 433 fix): an idle timeout
   reports idle-expired so the toast names the 15 minutes, anything else stays
   unauthorized. Call only right after requireSignedIn() fails. */
function authDenyReason(): string {
  try {
    return signOutReason === "idle" ? "idle-expired" : "unauthorized";
  } catch {
    return "unauthorized";
  }
}

/* Sign-in gate (office request: nothing in the admin happens signed out —
   not even a device-local publish). True when this tab holds a live admin
   session: already signed in and active within the last 15 minutes, or the
   saved session still proves on the server (note 433 — idle and
   new-deploy sessions fail here until the office signs in again; a dead
   saved session is cleared like any denied login). Never throws, never
   touches content state on refusal. */
async function requireSignedIn(): Promise<boolean> {
  try {
    if (authed) {
      if (sessionIdle()) {
        clearSession("idle");
        return false;
      }
      return true;
    }
    const saved = silentSessionUsable();
    if (!saved) return false;
    const res = await login(saved, true).catch(() => ({ ok: false as const }));
    if ((res as any)?.ok) return true;
    if ((res as any)?.error === "denied") clearSession();
    return false;
  } catch {
    return false;
  }
}

/* Fresh-code gate (office request: everything automatic — a tab behind the
   newest build must never stamp old words with an old word). checkStaleBuild
   reloads onto the new build when it may (capped retries, then it only
   waits); when this tab is still behind afterwards the publish refuses, so
   no stale click can ever attest old code. True when the caller must stop. */
async function stopIfStale(): Promise<boolean> {
  try {
    await checkStaleBuild().catch(() => {});
  } catch {}
  try {
    return isStaleWaiting();
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------- admin */

export async function login(
  password: string,
  silent = false,
  want?: "main" | "sub"
): Promise<{ ok: boolean; error?: string; role?: "main" | "sub" | "invite"; name?: string; needCode?: boolean; q?: string }> {
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    /* On a tie the sub box opens sub, the main box main; elsewhere either matching box opens. */
    const res = JSON.parse(await socket.rpc.login(JSON.stringify({ password, want: want === "sub" ? "sub" : "main" })));
    if (res?.ok) {
      /* A one-time invite code names its invitation but signs nobody in — the
         caller must set the sub-admin's password next (redeemInvite). */
      if (res.role === "invite") return { ok: true, role: "invite", name: typeof res.name === "string" ? res.name : "" };
      /* The main password with two-factor on earns only the second step. `q`
         is the security question, for signing in without the app. */
      if (res.needCode) return { ok: true, role: "main", name: "", needCode: true, q: typeof res.q === "string" ? res.q : "" };
      authed = true;
      myRole = res.role === "sub" ? "sub" : "main";
      myName = typeof res.name === "string" ? res.name : "";
      if (myRole === "sub" && myName && !editorName()) setEditorName(myName);
      try {
        sessionStorage.setItem(SESSION_KEY, password);
      } catch {}
      try {
        sessionStorage.setItem(SESSION_DEPLOY_KEY, sessionScope());
      } catch {}
      signOutReason = "";
      recordPwgen((res as any).pwgen, myRole);
      touchAdminActivity();
      notify();
      await flushPending();
      /* A fresh unlock may be what the owed live carry waited for: the
         session is back, so a carry saved by an earlier session can go. */
      try {
        resumeRelayRetry();
      } catch {}
      /* Multi-admin: pick up anything staged while signed out, share anything
         drafted while offline, then keep watching. */
      try {
        startSharedDraftWatch();
      } catch {}
      try {
        fetchSharedDraft().catch(() => {});
      } catch {}
      stageSharedDraftSoon();
      return { ok: true, role: myRole, name: myName };
    }
    if (!silent) notify();
    return { ok: false, error: res?.err || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

export function logout() {
  try {
    if (socket && status === "online") {
      (socket.rpc as any).logout?.("").catch(() => {});
    }
  } catch {}
  clearSession();
}

/** Second step of a two-factor sign-in. `password` is only kept for the tab's
    session, so a reload can ask the server for step one again. */
export async function login2fa(code: string, password: string): Promise<{ ok: boolean; error?: string }> {
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    const res = JSON.parse(await socket.rpc.login2fa(JSON.stringify({ code })));
    if (res?.ok) {
      authed = true;
      myRole = "main";
      myName = "";
      try {
        sessionStorage.setItem(SESSION_KEY, password);
      } catch {}
      try {
        sessionStorage.setItem(SESSION_DEPLOY_KEY, sessionScope());
      } catch {}
      signOutReason = "";
      recordPwgen((res as any).pwgen, "main");
      touchAdminActivity();
      notify();
      await flushPending();
      try {
        resumeRelayRetry();
      } catch {}
      try {
        startSharedDraftWatch();
      } catch {}
      try {
        fetchSharedDraft().catch(() => {});
      } catch {}
      stageSharedDraftSoon();
      return { ok: true };
    }
    return { ok: false, error: res?.err || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}
/** First-run setup probe: true while no office password exists anywhere.
    The sign-in gate shows the setup screen (token + new password) instead of
    the login when this is true. Public read — it names no credential.
    authFile mirrors the server's second bit: whether a valid office-hash
    file sits on that copy's disk. needsSetup + no authFile means genuinely
    passwordless (fresh deploy — show setup even if this browser completed
    setup before); needsSetup + authFile means transient (store lagging —
    keep the login). */
export async function setupStatus(): Promise<{ needsSetup: boolean; authFile: boolean }> {
  if ((!socket || status !== "online") && !(await ensureOnline())) return { needsSetup: false, authFile: false };
  try {
    const res = JSON.parse(await socket.rpc.setupStatus(""));
    return { needsSetup: res?.needsSetup === true, authFile: res?.authFile === true };
  } catch {
    return { needsSetup: false, authFile: false };
  }
}

/** First-run setup: create the office password with the one-time token the
    backend printed to its own terminal/log. 8+ characters (its hash rides
    the repo inside data/auth.json). Claim ONCE anywhere: this carries the
    same password to the other copy (local <-> deployed) at once, so every
    copy leaves setup behind together. On success this tab signs straight in as
    the main admin — or earns only the 2FA step when the authenticator is
    already on, exactly like a password sign-in (finish with login2fa). */
export async function claimSetup(
  token: string,
  password: string
): Promise<{ ok: boolean; error?: string; needCode?: boolean; q?: string; synced?: boolean; syncError?: string }> {
  if (password.length < 8 || password.length > 128) return { ok: false, error: "bad-password" };
  /* The token box often receives the whole terminal line (or stray spaces /
     capitals, or a newline where the terminal wrapped mid-token) — first look
     for a 32-hex run, else strip every non-hex character and take the trailing
     code (the banner prints the token last), mirroring the server. */
  const pastedLower = String(token || "").toLowerCase();
  const tokenRun = /[0-9a-f]{32}/.exec(pastedLower);
  const cleanToken = tokenRun ? tokenRun[0] : pastedLower.replace(/[^0-9a-f]/g, "").slice(-32);
  if (!cleanToken) return { ok: false, error: "bad-token" };
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    const res = JSON.parse(await socket.rpc.claimSetup(JSON.stringify({ token: cleanToken, password })));
    if (res?.ok) {
      /* Single-setup carry: the same password is claimed on the other copy at
         once (best-effort; the git deploy remains the fallback). The password
         is already stored on this copy even when 2FA still owes its step. */
      let synced = false;
      let syncError = "";
      try {
        const carry = await carrySetupToOther(password);
        synced = carry.synced;
        syncError = carry.error || "";
      } catch (e: any) {
        syncError = String((e as any)?.message || e || "carry-failed").slice(0, 120);
      }
      /* With two-factor already on, the password only earned the second step. */
      if (res.needCode) {
        markSetupDone();
        return { ok: true, needCode: true, q: typeof res.q === "string" ? res.q : "", synced, syncError };
      }
      authed = true;
      myRole = "main";
      myName = "";
      try {
        sessionStorage.setItem(SESSION_KEY, password);
      } catch {}
      try {
        sessionStorage.setItem(SESSION_DEPLOY_KEY, sessionScope());
      } catch {}
      signOutReason = "";
      recordPwgen((res as any).pwgen, "main");
      touchAdminActivity();
      notify();
      await flushPending();
      try {
        resumeRelayRetry();
      } catch {}
      try {
        startSharedDraftWatch();
      } catch {}
      try {
        fetchSharedDraft().catch(() => {});
      } catch {}
      stageSharedDraftSoon();
      markSetupDone();
      return { ok: true, synced, syncError };
    }
    return { ok: false, error: res?.err || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}
export function isAuthed() {
  return authed;
}

/* Office-reported on-air answer (note 319): this copy's definitive YouTube
   answers ride the joined server's authed socket to every other copy. Only a
   signed-in office tab reports — visitors and signed-out tabs only read —
   and only while joined (standalone copies keep the answer to themselves).
   An idle/expired session never reports (it clears itself instead of
   pressing the admin door), a refusal ends the session so retries stop, and
   a success re-stamps the 15-minute activity — otherwise an office tab left
   open overnight reports once with an expired session (idle-expired, silent),
   then again as a stranger (denied) and mints a HIGH privilege-escalation
   red alert from loopback for nothing. */
setLiveReportSink((rep) => {
  try {
    if (!authed || !socket || status !== "online") return;
    try {
      if (sessionIdle()) {
        clearSession("idle");
        return;
      }
    } catch {}
    let p: any = null;
    try {
      p = socket.rpc.liveReport(JSON.stringify(rep));
    } catch {
      return;
    }
    try {
      p?.then?.((raw: any) => {
        try {
          const out = JSON.parse(String(raw));
          if (out && out.ok) {
            try {
              touchAdminActivity();
            } catch {}
          } else if (out?.err === "idle-expired") {
            try {
              clearSession("idle");
            } catch {}
          } else if (out?.err === "denied" || out?.err === "unauthorized") {
            try {
              clearSession();
            } catch {}
          }
        } catch {}
      })?.catch?.(() => {});
    } catch {}
  } catch {
    /* the next poll reports again */
  }
});

/* ------------------------------------------------------------ sub-admins */

/* One-time invite codes: 12 characters from an unambiguous alphabet (about 60
   bits), shown grouped as XXXX-XXXX-XXXX. The browser generates the code with
   real randomness and the server only ever sees its SHA-256. */
const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export function genInviteCode(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => INVITE_ALPHABET[b % 32]).join("");
}
export function formatInviteCode(code: string): string {
  const clean = normalizeInviteCode(code);
  return clean.replace(/.{4}(?=.)/g, "$&-");
}
export function normalizeInviteCode(code: string): string {
  return code.replace(/[^a-z0-9]/gi, "").toUpperCase();
}
export async function sha256HexText(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
export function validSubName(name: string): boolean {
  return /^[A-Za-z][A-Za-z0-9 .'\-]{0,39}$/.test(name);
}

async function adminRpc(method: string, payload?: any): Promise<any> {
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    const out = JSON.parse(await socket.rpc[method](payload === undefined ? "" : JSON.stringify(payload)));
    /* A successful admin write is activity (note 433): it re-stamps the
       15-minute session. A refusal ("unauthorized"/"idle-expired") ends it. */
    if (out?.ok) touchAdminActivity();
    else if (out?.err === "idle-expired" || out?.error === "idle-expired") clearSession("idle");
    else if (out?.err === "unauthorized" || out?.error === "unauthorized") clearSession();
    return out;
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

export type AdminRoster = {
  subs: { name: string; at: number }[];
  invites: { name: string; at: number; expires: number }[];
};

/** Main admin only: everyone who can sign in, plus unused invite codes. */
export async function listAdmins(): Promise<{ ok: boolean; error?: string; subs?: AdminRoster["subs"]; invites?: AdminRoster["invites"] }> {
  const res = await adminRpc("listSubs");
  if (res?.ok) return { ok: true, subs: Array.isArray(res.subs) ? res.subs : [], invites: Array.isArray(res.invites) ? res.invites : [] };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: creates the invitation and returns the one-time code to
    pass on. The code itself is never stored anywhere — show it once. */
export async function createInvite(name: string): Promise<{ ok: boolean; code?: string; error?: string }> {
  if (!validSubName(name)) return { ok: false, error: "bad-name" };
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  const code = genInviteCode();
  try {
    const codeHash = await sha256HexText(code);
    const res = JSON.parse(await socket.rpc.createInvite(JSON.stringify({ name, codeHash })));
    if (res?.ok) return { ok: true, code };
    return { ok: false, error: res?.err || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

/** Main admin only: take back an unused invite code. */
export async function revokeInvite(name: string): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("revokeInvite", { name });
  if (res?.ok) return { ok: true };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: remove a sub-admin (their live sessions drop at once). */
export async function deleteSub(name: string): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("deleteSub", { name });
  if (res?.ok) return { ok: true };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Any signed-in admin: does the main password still work? */
export async function mainState(): Promise<{ ok: boolean; off?: boolean; error?: string }> {
  const res = await adminRpc("mainState");
  if (res?.ok) return { ok: true, off: !!res.off };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Retire (off) or restore (on) the main password sign-in. Switching off takes
    the main admin while a sub-admin exists; switching back on takes any
    signed-in admin — so the office can never lock itself out. */
export async function setMainOff(off: boolean): Promise<{ ok: boolean; off?: boolean; error?: string }> {
  const res = await adminRpc("setMainOff", { off });
  if (res?.ok) return { ok: true, off: !!res.off };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: change the office password (two-factor on).
    The dashboard sends the new password over the encrypted connection and the
    backend hashes it (SHA-256, same as sign-in) — a legacy pre-hashed `hash`
    rides along for older servers. The hash is saved to durable storage by the
    backend and is authoritative at once; it rides the next deploy out by
    itself, so the office never types a hash or edits env vars. The change
    also carries best-effort to the other copy (local vs deployed) so the new
    password works in both places before that deploy lands. A failed carry
    never fails the primary change. */
export async function setMainPassword(password: string, proof: string): Promise<{ ok: boolean; error?: string; synced?: boolean; syncError?: string }> {
  if (password.length < 8 || password.length > 128) return { ok: false, error: "bad-password" };
  if (!proof || !proof.trim()) return { ok: false, error: "bad-proof" };
  let oldPw = "";
  try {
    oldPw = sessionStorage.getItem(SESSION_KEY) || "";
  } catch {}
  try {
    const hash = await sha256HexText(password);
    const res = await adminRpc("setMainPassword", { password, hash, proof });
    if (res?.ok) {
      markSetupDone();
      try {
        sessionStorage.setItem(SESSION_KEY, password);
        if (typeof res.pwgen === "number" && Number.isFinite(res.pwgen)) localStorage.setItem(PWGEN_KEY, String(res.pwgen));
        localStorage.setItem(PWROLE_KEY, "main");
      } catch {}
      try {
        sessionStorage.setItem(SESSION_DEPLOY_KEY, sessionScope());
      } catch {}
      signOutReason = "";
      touchAdminActivity();
      /* Carry the same change to the other copy (deployed <-> local) so the
         new password works in both places before the auto-deploy lands it.
         Best-effort: uses the old password to sign in there plus the same
         proof (still valid inside its TOTP window when both copies share the
         authenticator). Even when the carry fails, the primary copy's deploy
         still carries the new hash out by itself. */
      let synced = false;
      let syncError = "";
      try {
        const carry = await carryMainPasswordToOther(password, hash, proof, oldPw);
        synced = carry.synced;
        syncError = carry.error || "";
      } catch (e: any) {
        syncError = String((e as any)?.message || e || "carry-failed").slice(0, 120);
      }
      return { ok: true, synced, syncError };
    }
    return { ok: false, error: res?.err || res?.error || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

/* Best-effort carry of a main-password change to the other backend (local vs
   deployed). Returns { synced: true } when the other copy accepted the change,
   else { synced: false, error }. Never throws. Skips when no other copy is
   known or reachable. The new password rides along (the backend hashes it);
   the legacy pre-hashed field rides too for older servers. */
async function carryMainPasswordToOther(newPassword: string, hash: string, proof: string, oldPw: string): Promise<{ synced: boolean; error?: string }> {
  try {
    const w = window as any;
    const hasLocalShim = typeof w.createServerSocket === "function";
    const remote = serverUrl();
    const origin = window.location.origin;
    /* Case 1: this tab runs on the local backend (dev/office computer) — the
       other copy is the deployed office server. */
    if (hasLocalShim && remote && remote !== origin) {
      const r = await rpcToBase(remote, "setMainPassword", { password: newPassword, hash, proof }, oldPw);
      if (r.ok) return { synced: true };
      /* A fresh sign-in there with the old password may be what it takes. */
      return { synced: false, error: r.error || "remote-refused" };
    }
    /* Case 2: this tab runs on the deployed copy — the other copy is the
       office computer on this same machine (loopback probe). */
    if (!hasLocalShim && remote) {
      let local = "";
      try {
        const { probeLocalOffice } = await import("./remoteserver");
        local = await probeLocalOffice(2500).catch(() => "");
      } catch {
        local = "";
      }
      if (!local || local === origin) return { synced: false, error: "no-local" };
      const r = await rpcToBase(local, "setMainPassword", { password: newPassword, hash, proof }, oldPw);
      if (r.ok) return { synced: true };
      return { synced: false, error: r.error || "local-refused" };
    }
    return { synced: false, error: "no-other" };
  } catch {
    return { synced: false, error: "carry-failed" };
  }
}

/* One RPC against an arbitrary backend base (remote origin or loopback):
   signs in with oldPw when needed, runs the method, signs out the temp conn.
   Only used for the password carry above. Never throws. */
async function rpcToBase(base: string, method: string, payload: any, oldPw: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const root = String(base || "").replace(/\/+$/, "");
    if (!/^https?:\/\/[^/\s]+$/i.test(root)) return { ok: false, error: "bad-base" };
    const conn = "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const call = async (m: string, arg: string): Promise<any> => {
      const res = await fetch(root + "/__cms/" + m + "?conn=" + encodeURIComponent(conn), {
        method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8" },
        body: arg,
      });
      if (!res.ok) throw new Error("http " + res.status);
      return JSON.parse(await res.text());
    };
    /* Sign in there with the old password (the other copy still holds it). */
    try {
      const loginRes = await call("login", JSON.stringify({ password: oldPw, want: "main" }));
      if (loginRes?.needCode) {
        /* Two-factor there too: finish with the same proof. */
        const second = await call("login2fa", JSON.stringify({ code: (payload as any)?.proof }));
        if (!second?.ok) return { ok: false, error: second?.err || "need-code" };
      } else if (!loginRes?.ok) {
        return { ok: false, error: loginRes?.err || "login-failed" };
      } else if (loginRes?.role !== "main") {
        return { ok: false, error: "not-main" };
      }
    } catch (e: any) {
      return { ok: false, error: "login-failed" };
    }
    try {
      const out = await call(method, JSON.stringify(payload));
      try {
        await call("logout", "");
      } catch {}
      if (out?.ok) return { ok: true };
      return { ok: false, error: out?.err || "refused" };
    } catch (e: any) {
      return { ok: false, error: "rpc-failed" };
    }
  } catch {
    return { ok: false, error: "carry-failed" };
  }
}

/* Best-effort carry of a first-run setup to the other backend (local vs
   deployed). Claim ONCE anywhere: after this copy accepts the new password,
   the same password is claimed on the other copy with ITS live setup token,
   so both copies leave setup behind together and both boards flip SECURE at
   once. Never throws; never fails the primary claim. When the other copy is
   offline/unreachable the git deploy remains the fallback ({synced:false}).
   When the other copy already holds a password, a login with the new password
   checks convergence: same password -> synced, different password -> not
   synced (change the password once to unify). The temp conn on the other copy
   is always logged out, so its single-main slot stays free. */
async function carrySetupToOther(newPassword: string): Promise<{ synced: boolean; error?: string }> {
  try {
    const w = window as any;
    const hasLocalShim = typeof w.createServerSocket === "function";
    const remote = serverUrl();
    const origin = window.location.origin;
    let other = "";
    if (hasLocalShim && remote && remote !== origin) {
      other = remote;
    } else if (!hasLocalShim && remote) {
      try {
        const { probeLocalOffice } = await import("./remoteserver");
        const local = await probeLocalOffice(2500).catch(() => "");
        if (local && local !== origin) other = local;
      } catch {
        other = "";
      }
    }
    if (!other) return { synced: false, error: "no-other" };
    const root = String(other).replace(/\/+$/, "");
    if (!/^https?:\/\/[^/\s]+$/i.test(root)) return { synced: false, error: "bad-base" };
    /* The other copy's live setup token (needsSetup-gated door: "" when it
       already holds a password). */
    let otherToken = "";
    try {
      const res = await fetch(root + "/__setup-token", { cache: "no-store" });
      if (res && res.ok) {
        const data = await res.json().catch(() => null);
        const t = String((data && data.token) || "").trim().toLowerCase();
        if (/^[0-9a-f]{32}$/.test(t)) otherToken = t;
        else if (data && data.ok === false) otherToken = "";
      }
    } catch {
      return { synced: false, error: "other-unreachable" };
    }
    const conn = "c" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const call = async (m: string, arg: string): Promise<any> => {
      const res = await fetch(root + "/__cms/" + m + "?conn=" + encodeURIComponent(conn), {
        method: "POST",
        headers: { "content-type": "text/plain;charset=utf-8" },
        body: arg,
      });
      if (!res.ok) throw new Error("http " + res.status);
      return JSON.parse(await res.text());
    };
    if (otherToken) {
      try {
        const out = await call("claimSetup", JSON.stringify({ token: otherToken, password: newPassword }));
        try {
          await call("logout", "");
        } catch {}
        if (out?.ok) return { synced: true };
        if (out?.err === "already-set") {
          /* Raced: the other copy claimed first with an unknown password.
             Check whether it happens to be the same one. */
          try {
            const loginRes = await call("login", JSON.stringify({ password: newPassword, want: "main" }));
            try {
              await call("logout", "");
            } catch {}
            if (loginRes?.ok || loginRes?.needCode) return { synced: true };
          } catch {}
          return { synced: false, error: "other-has-different-password" };
        }
        return { synced: false, error: out?.err || "other-refused" };
      } catch (e: any) {
        return { synced: false, error: "other-unreachable" };
      }
    }
    /* No token: the other copy already holds a password (or setup closed).
       Same-password check only — never overwrite an unknown password. */
    try {
      const loginRes = await call("login", JSON.stringify({ password: newPassword, want: "main" }));
      try {
        await call("logout", "");
      } catch {}
      if (loginRes?.ok || loginRes?.needCode) return { synced: true };
      return { synced: false, error: "other-has-different-password" };
    } catch {
      return { synced: false, error: "other-unreachable" };
    }
  } catch {
    return { synced: false, error: "carry-failed" };
  }
}

/** Spend a one-time invite code to set the sub-admin's own password. After
    this the code is dead and the password signs in like the main admin's,
    typed into the sub-admin sign-in whenever they visit. */
export async function redeemInvite(code: string, password: string): Promise<{ ok: boolean; error?: string; name?: string }> {
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  if (password.length < 8 || password.length > 128) return { ok: false, error: "bad-password" };
  try {
    const res = JSON.parse(await socket.rpc.setSubPassword(JSON.stringify({ code: normalizeInviteCode(code), password })));
    if (res?.ok) {
      authed = true;
      myRole = "sub";
      myName = typeof res.name === "string" ? res.name : "";
      if (myName && !editorName()) setEditorName(myName);
      try {
        sessionStorage.setItem(SESSION_KEY, password);
      } catch {}
      try {
        sessionStorage.setItem(SESSION_DEPLOY_KEY, sessionScope());
      } catch {}
      signOutReason = "";
      recordPwgen((res as any).pwgen, "sub");
      touchAdminActivity();
      notify();
      await flushPending();
      return { ok: true, name: myName };
    }
    return { ok: false, error: res?.err || "denied" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

/* ------------------------------------------------- authenticator (totp) */

/* A fresh authenticator secret: 20 random bytes as 32 base32 characters, ready
   to scan into any authenticator app. Made here, where the randomness is real. */
const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function genTotpSecret(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let out = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = acc * 256 + b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32_ALPHABET[Math.floor(acc / 2 ** bits) % 32];
      acc = acc % 2 ** bits;
    }
  }
  return out;
}

/* The otpauth URL behind the setup QR code. */
export function totpUri(secret: string): string {
  const label = encodeURIComponent("World Overcomers:Main admin");
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent("World Overcomers")}&digits=6&period=30`;
}

/** Main admin only: is two-factor on, and is a security question set? */
export async function totpState(): Promise<{ ok: boolean; enabled?: boolean; hasQ?: boolean; q?: string; error?: string }> {
  const res = await adminRpc("totpStatus");
  if (res?.ok)
    return { ok: true, enabled: !!res.enabled, hasQ: !!res.hasQ, q: typeof res.q === "string" ? res.q : "" };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: store the secret plus the security question, after a live
    code proves the app reads it. */
export async function totpEnroll(secret: string, q: string, answer: string, code: string): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("totpSetup", { secret, q, answer, code });
  if (res?.ok) {
    try {
      window.dispatchEvent(new CustomEvent("wom:totp-changed"));
    } catch {}
    return { ok: true };
  }
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: set or refresh the security question and answer. `proof`
    is a current app code or the current answer, proving it is really them. */
export async function setSecurityQA(q: string, answer: string, proof: string): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("setSecurityQA", { q, answer, proof });
  if (res?.ok) return { ok: true };
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: switch two-factor off with the security answer. */
export async function totpDisable(code: string): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("totpDisable", { code });
  if (res?.ok) {
    try {
      window.dispatchEvent(new CustomEvent("wom:totp-changed"));
    } catch {}
    return { ok: true };
  }
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/** Main admin only: switch two-factor off from the header toggle. */
export async function totpOffNow(): Promise<{ ok: boolean; error?: string }> {
  const res = await adminRpc("totpOffNow");
  if (res?.ok) {
    try {
      window.dispatchEvent(new CustomEvent("wom:totp-changed"));
    } catch {}
    return { ok: true };
  }
  return { ok: false, error: res?.err || res?.error || "denied" };
}

/* A small handle for debugging from the browser console (and for future
   sessions): window.__churchCms.socket() gives the raw server socket. */
(window as any).__churchCms = {
  state: () => stateObj,
  socket: () => socket,
  draft: () => draft,
  getDraft: () => getDraft(),
  applied: () => applied,
  overrides: () => overrides,
  sync: () => syncFromServer(),
  apply: (snap: Snapshot) => applySnapshot(snap),
  set: (id: string, value: any) => setSectionValue(id, value),
  unsaved: () => websiteIsUnsaved(),
  pending: () => pendingEdits(),
  revert: (id: string) => revertSection(id),
  planned: () => plannedPublish(),
  finishPlanned: () => finishPlannedPublish(),
};

/* ------------------------------------------------------------------- draft */

export function getDraft(): Snapshot {
  if (!draft) {
    draft = clone(applied);
    draftFromRev = rev;
  }
  dropLapsedSlides();
  migrateTestimonies();
  /* Stale flags first, so no healer below trips over a flag left by an older
     save instead of by the office (see clearPhantomDirty). */
  clearPhantomDirty();
  healDraftChannel();
  healDraftRecents();
  healDraftSlides();
  healDraftStreamLink();
  healDraftGuest();
  healDraftLiveTransport();
  return draft;
}

/** Old wall-shaped saves are folded into the section on first touch. */
function migrateTestimonies() {
  if (!draft || !Array.isArray(draft.testimonies)) return;
  const items = draft.testimonies;
  const prev = applied.testimonies;
  const categories =
    prev && !Array.isArray(prev) && Array.isArray(prev.categories) ? prev.categories : clone(TESTIMONY_CATEGORIES);
  draft.testimonies = { items, categories };
  dirty.testimonies = true;
  persistDraft();
}

/** A flag left over from an older save must never fake an unsaved change: any
    section whose draft already says exactly what is published is not dirty,
    whatever its flag claims — the flag goes the way a revert takes it. Runs
    on read (first, before the healers below), persists only when a flag
    actually cleared, never notifies. */
function clearPhantomDirty() {
  try {
    if (!draft) return;
    let cleared = false;
    for (const def of SECTION_DEFS) {
      if (!(dirty as any)[def.id]) continue;
      let same = false;
      try {
        same = sameJSON((draft as any)[def.id], publishedSection(def.id));
      } catch {
        same = false;
      }
      if (same) {
        delete (dirty as any)[def.id];
        cleared = true;
      }
    }
    if (cleared) persistDraft();
  } catch {
    /* never break the drawer */
  }
}

/** The update itself moves stored words to @twocorg (note 352) — a draft the
    office saved before that still names the old handle. An untouched live
    section follows the published words here; the office's own edits always
    win (dirty.live returns early), so the channel stays editable. Link-only
    fields (update 8): a bare handle in an untouched draft clears to empty —
    empty watches the church, so no handle ever sits in the field. A pasted
    link is kept exactly as the office left it. Runs on read, persists only
    when something actually moved, never notifies. */
function healDraftChannel() {
  try {
    if (!draft || dirty.live) return;
    const pubLive = (applied as any)?.live;
    const pubCh = String(pubLive?.youtubeChannel || "").trim();
    if (pubCh) {
      const dLive = (draft as any).live;
      if (dLive && typeof dLive === "object" && !Array.isArray(dLive)) {
        if (String(dLive.youtubeChannel || "") !== pubCh) {
          (draft as any).live = { ...dLive, youtubeChannel: pubCh };
          persistDraft();
        }
      }
    }
    try {
      const dLive = (draft as any)?.live;
      if (dLive && typeof dLive === "object" && !Array.isArray(dLive)) {
        const cur = String(dLive.youtubeChannel || "");
        if (cur && !parseYoutubeId(cur)) {
          (draft as any).live = { ...dLive, youtubeChannel: "" };
          persistDraft();
        }
      }
    } catch {
      /* never break the drawer */
    }
  } catch {
    /* never break the drawer */
  }
}

/** The update itself clears stored take-offs (note 360) — a draft the office
    saved before that still hides videos. An untouched live section follows
    the published words here (cleared stays cleared); the office's own edits
    always win (dirty.live returns early). Runs on read, persists only when
    something actually moved, never notifies. */
function healDraftRecents() {
  try {
    if (!draft || dirty.live) return;
    const pubHidden = (applied as any)?.live?.hiddenReplays;
    if (Array.isArray(pubHidden) && pubHidden.length) return;
    const dLive = (draft as any).live;
    if (!dLive || typeof dLive !== "object" || Array.isArray(dLive)) return;
    if (!Array.isArray(dLive.hiddenReplays) || !dLive.hiddenReplays.length) return;
    (draft as any).live = { ...dLive, hiddenReplays: [] };
    persistDraft();
  } catch {
    /* never break the drawer */
  }
}

/** Every fix arrives fresh, new and clean (note 386): the update itself clears
    the temporary guest channel (see the override stamp in
    scripts/cms-server.js) — a draft the office saved before that still names
    one follows the published words here (cleared stays cleared); the office's
    own edits always win (dirty.live returns early). Runs on read, persists
    only when something actually moved, never notifies. */
/** A proven new update empties the guest slot in the draft too (note 408),
    even a dirty one: the office retypes a guest per event, so a carried-over
    guest is never work worth keeping — while every other draft edit is left
    exactly as the office left it. Runs once per update (freshEyes below),
    persists only when something actually moved, never notifies. */
function clearDraftGuestSlot() {
  try {
    const dLive = (draft as any)?.live;
    if (!dLive || typeof dLive !== "object" || Array.isArray(dLive)) return;
    if (!String(dLive.externalYoutubeChannel || "") && !(dLive as any).guestIsLive && !(dLive as any).guestCommandAt) return;
    (draft as any).live = { ...dLive, externalYoutubeChannel: "", guestIsLive: false, guestCommandAt: 0 };
    persistDraft();
  } catch {
    /* never break boot */
  }
}
function healDraftGuest() {
  try {
    if (!draft || dirty.live) return;
    const pubGuest = String((applied as any)?.live?.externalYoutubeChannel || "");
    if (pubGuest) return;
    const dLive = (draft as any).live;
    if (!dLive || typeof dLive !== "object" || Array.isArray(dLive)) return;
    /* A draft guest with nowhere published follows the published words home
       (cleared stays cleared); a leftover guest override with no guest
       anywhere is off too (note 404). */
    const dGuest = String(dLive.externalYoutubeChannel || "");
    const dOn = !!(dLive as any).guestIsLive;
    if (!dGuest && !dOn) return;
    if (dGuest) {
      (draft as any).live = { ...dLive, externalYoutubeChannel: "" };
    }
    if (dOn) {
      const cur = (draft as any).live;
      if (!String((cur as any).externalYoutubeChannel || "")) (draft as any).live = { ...cur, guestIsLive: false };
    }
    persistDraft();
  } catch {
    /* never break the drawer */
  }
}

/** This update overrides the last one (note 362): a stray stream link the
    office saved before the clear follows the published words here (cleared stays
    cleared while the channel space names the handle); the office's own edits
    always win (dirty.live returns early). Runs on read, persists only when
    something actually moved, never notifies. */
function healDraftStreamLink() {
  // Never wipe the office's livestream link while it is a valid selection.
  try {
    if (!draft || dirty.live) return;
    const dLive = (draft as any).live;
    if (!dLive || typeof dLive !== "object" || Array.isArray(dLive)) return;
    try {
      const v = String((dLive as any).youtubeId || "").trim();
      if (v && parseYoutubeId(v)) return;
    } catch {}
    const pubId = String((applied as any)?.live?.youtubeId || "");
    if (pubId) return;
    if (!String(dLive.youtubeId || "")) return;
    // A valid typed id is a pending selection, not stray text — keep it.
    try {
      const v = String(dLive.youtubeId || "").trim();
      if (/^[\w-]{11}$/.test(v) || /[?&]v=([\w-]{11})/.test(v) || /youtu\.be\/([\w-]{11})/.test(v) || /youtube\.com\/(live|embed|shorts|watch|v)\/([\w-]{11})/.test(v)) return;
    } catch {}
    (draft as any).live = { ...dLive, youtubeId: "" };
    persistDraft();
  } catch {
    /* never break the drawer */
  }
}

/** A natural end needs no publish (note 394) — an unstamped on-air change
    the stream filed by itself must never sit as an unsaved Live stream row
    (the attached screenshot: On-air switch / Session end / Ended by with
    Delete). An untouched live section follows the published words here for
    the gated on-air fields; a clicked command (stamped liveCommandAt /
    guestCommandAt) always wins. Runs on read, persists only when something
    actually moved, never notifies. */
function healDraftLiveTransport() {
  try {
    if (!draft) return;
    const dLive = (draft as any).live;
    if (!dLive || typeof dLive !== "object" || Array.isArray(dLive)) return;
    let pub: any = null;
    try { pub = publishedSection("live"); } catch { return; }
    if (!pub || typeof pub !== "object") return;
    const at = Number((dLive as any).liveCommandAt) || 0;
    const pat = Number((pub as any).liveCommandAt) || 0;
    const gat = Number((dLive as any).guestCommandAt) || 0;
    const gpat = Number((pub as any).guestCommandAt) || 0;
    const next: any = { ...dLive };
    let moved = false;
    if (!(at > pat)) {
      for (const k of ["isLive", "liveSince", "liveCut", "liveCommandAt", "liveEndedBy"]) {
        try {
          if (!sameJSON((next as any)[k], (pub as any)[k])) { (next as any)[k] = clone((pub as any)[k]); moved = true; }
        } catch {}
      }
    }
    if (!(gat > gpat)) {
      for (const k of ["guestIsLive", "guestCommandAt"]) {
        try {
          if (!sameJSON((next as any)[k], (pub as any)[k])) { (next as any)[k] = clone((pub as any)[k]); moved = true; }
        } catch {}
      }
    }
    if (!(at > pat) && !(gat > gpat)) {
      try {
        if (!sameJSON((next as any).liveReloadAt, (pub as any).liveReloadAt)) { (next as any).liveReloadAt = clone((pub as any).liveReloadAt); moved = true; }
      } catch {}
    }
    if (!moved) return;
    (draft as any).live = next;
    try {
      if (sameJSON((draft as any).live, pub)) delete (dirty as any).live;
    } catch {}
    persistDraft();
  } catch {
    /* never break the drawer */
  }
}

/** The update itself replants the lone welcome card (note 360) — a draft the
    office saved before that still carries the old uploads. An untouched
    slides section follows the published words here; the office's own edits
    always win (dirty.slides returns early). Runs on read, persists only when
    something actually moved, never notifies. */
function healDraftSlides() {
  try {
    if (!draft) return;
    const pubSlides = (applied as any)?.slides;
    const loneWelcome =
      Array.isArray(pubSlides) && pubSlides.length === 1 && String((pubSlides[0] as any)?.id || "") === "welcome-home";
    const dSlides = (draft as any).slides;
    /* An empty box is the blank-black bug, never an office edit worth keeping:
       when the published words are the lone welcome card, a stored empty
       slides list heals even past a stale flag (the flag goes with it). */
    if (loneWelcome && Array.isArray(dSlides) && dSlides.length === 0) {
      (draft as any).slides = JSON.parse(JSON.stringify(pubSlides));
      delete (dirty as any).slides;
      persistDraft();
      return;
    }
    if ((dirty as any).slides) return;
    if (!loneWelcome) return;
    if (Array.isArray(dSlides) && dSlides.length === 1 && String((dSlides[0] as any)?.id || "") === "welcome-home") return;
    (draft as any).slides = JSON.parse(JSON.stringify(pubSlides));
    persistDraft();
  } catch {
    /* never break the drawer */
  }
}
/* Deploy lock, slides edition: every new deploy the announcement slides in
   the admin start over as only the welcome card — old uploads never ride
   into the new deploy's drawer. Once per deploy per browser, office only
   (called from the admin console mount — visitors never run it). Staged clean,
   never unsaved: the welcome card lands in the staged set with no draft edit,
   so the unsaved list opens empty ("Everything is published") — Publish still
   carries it live and lifts maintenance; the reset itself blesses nothing, so
   the notice stays until Publish. */
const SLIDES_RESET_KEY = "wom.cms.slidesReset";
export function resetSlidesForNewDeploy(): boolean {
  try {
    /* Per-deploy token (office request: every new deploy is fresh, clean and
       new): stamped builds reset once per deploy ID, so old slides never
       ride a rebuild — while the boot clean-stage (no dirty) means the
       drawer usually already holds welcome-only and this is a quiet no-op,
       so rebuilds never re-mark slides as unsaved. Local dev keeps the
       code token (no stamped deploy there). */
    const token = deployFromMeta && currentDeployId ? "d" + currentDeployId : runningCode ? "c" + runningCode : "n" + BUILD_NOTES;
    let done = "";
    try {
      done = localStorage.getItem(SLIDES_RESET_KEY) || "";
    } catch {}
    if (done === token) return false;
    const mark = () => {
      try {
        localStorage.setItem(SLIDES_RESET_KEY, token);
      } catch {}
    };
    /* Every new deploy starts from the welcome-home photo slide only — on
       every browser, fresh or returning. The boot clean-stage already holds
       welcome-only, so this is usually a quiet no-op; old uploads never ride
       into the new deploy's drawer. */
    const welcome = SLIDES.find((x) => x.id === "welcome-home") || SLIDES[0];
    /* No welcome card shipped would be a blank box — but one always ships, so
       reaching here without one means a bad build: hold the draft untouched. */
    if (!welcome) {
      mark();
      return false;
    }
    const only = [clone(welcome)];
    /* Read without creating: a fresh deploy cleared the draft, and creating one
       here would persist a clean clone and end the clean stage early. */
    const stagedSlides = (overrides as any)?.slides !== undefined ? (overrides as any).slides : (applied as any)?.slides;
    const draftSlides = draft ? (draft as any).slides : undefined;
    if (sameJSON(stagedSlides !== undefined ? stagedSlides : (defaults as any)?.slides, only) && (draft === null || sameJSON(draftSlides, only))) {
      mark();
      return false;
    }
    /* Stage the welcome card as clean content — not as an office edit: no undo
       entry, no dirty flag, no draft creation, and no persistDraft (which would
       end the clean stage). The unsaved list stays empty; Publish carries the
       staged set live like any clean deploy. */
    try {
      (overrides as any).slides = clone(only);
    } catch {}
    try {
      applySnapshot(merge(overrides));
    } catch {}
    /* A carried-over draft follows the staged card home without becoming
       unsaved: aligned clean, never flagged dirty. No draft means no write. */
    if (draft) {
      try {
        (draft as any).slides = clone(only);
      } catch {}
      try {
        delete (dirty as any).slides;
      } catch {}
      try {
        writeJSON(DRAFT_KEY, { rev: draftFromRev, content: draft, dirty });
      } catch {}
    }
    mark();
    fireToast("Slides reset to welcome.", "info");
    notify();
    return true;
  } catch {
    return false;
  }
}

/** Lapsed slides and notices clear out of the draft (throttled; the site never shows them anyway). */
let lastSlidePurge = 0;
function dropLapsedSlides(force = false): boolean {
  const now = Date.now();
  if (!force && now - lastSlidePurge < 5000) return false;
  lastSlidePurge = now;
  if (!draft) return false;
  let dropped = false;
  if (Array.isArray(draft.slides)) {
    const kept = purgeExpiredSlides(draft.slides);
    if (kept.length !== draft.slides.length) {
      draft.slides = kept;
      /* Unpublished work, like any other deletion: without this the next
         server answer rebases the row straight back into the drawer. */
      dirty.slides = true;
      dropped = true;
    }
  }
  if (Array.isArray(draft.announcements)) {
    const kept = purgeExpiredAnnouncements(draft.announcements);
    if (kept.length !== draft.announcements.length) {
      draft.announcements = kept;
      /* Unpublished work, like any other deletion: without this the next
         server answer rebases the row straight back into the drawer. */
      dirty.announcements = true;
      dropped = true;
    }
  }
  if (!dropped) return false;
  persistDraft();
  /* Deferred: getDraft() runs during render, so never notify synchronously. */
  queueMicrotask(() => notify());
  return true;
}

export function setSectionValue(sectionId: string, value: any) {
  const d = getDraft();
  /* The channel the office pasted is cleaned on the way in (note 321): a
     doubled "@" or stray spaces can never reach the published words again. */
  if (sectionId === "live" && value && typeof value === "object" && typeof value.youtubeChannel === "string") {
    const clean = cleanChannelInput(value.youtubeChannel);
    if (clean !== value.youtubeChannel) value = { ...value, youtubeChannel: clean };
  }
  /* The temporary guest pastes clean too (note 380): a doubled "@" or stray
     spaces can never point the guest slot at nothing either. */
  if (sectionId === "live" && value && typeof value === "object" && typeof value.externalYoutubeChannel === "string") {
    const cleanGuest = cleanChannelInput(value.externalYoutubeChannel);
    if (cleanGuest !== value.externalYoutubeChannel) value = { ...value, externalYoutubeChannel: cleanGuest };
  }
  const prev = clone(d[sectionId]);
  if (sameJSON(prev, value)) return;
  pushEditUndo(sectionId, prev);
  d[sectionId] = value;
  dirty[sectionId] = true;
  /* A card's own upload is also its shared photo: leadership rows fill their
     slots in order, and any other row that swapped a shared photo carries its
     slot with it — Photos and Banners stays in step either way. */
  if (sectionId === "leadership") {
    syncRecordImagesIntoPhotoSlots(d, sectionId, prev, value);
    carryLeadershipIntoPhotoSlots(d);
  } else if (sectionId === "ministries" || sectionId === "branches" || sectionId === "events") {
    syncRecordImagesIntoPhotoSlots(d, sectionId, prev, value);
  }
  persistDraft();
  /* The drawer reads the draft, so its field updates on this notify; the page
     behind it is re-drawn on the paced preview (see applyDraftLiveSoon). */
  notify();
  applyDraftLiveSoon();
  /* Every admin shares this edit (same backend): stage it for the others. */
  stageSharedDraftSoon();
}

export function resetSection(sectionId: string) {
  const d = getDraft();
  const prev = clone(d[sectionId]);
  if (JSON.stringify(prev) === JSON.stringify(defaults[sectionId])) return;
  pushEditUndo(sectionId, prev);
  d[sectionId] = clone(defaults[sectionId]);
  dirty[sectionId] = true;
  if (sectionId === "leadership" && d) carryLeadershipIntoPhotoSlots(d);
  persistDraft();
  notify();
  applyDraftLiveSoon();
  stageSharedDraftSoon();
}

/* --------------------------------------------------------------- undo edits */

function pushEditUndo(sectionId: string, prev: any) {
  const last = editUndos[editUndos.length - 1];
  const now = Date.now();
  /* Coalesce a burst of edits to the same section (typing a sentence) into one
     undo, keeping the value from before the burst. */
  if (last && last.sectionId === sectionId && now - last.at < EDIT_COALESCE_MS) {
    last.at = now;
    return;
  }
  editUndos.push({ sectionId, prev, at: now });
  if (editUndos.length > 60) editUndos.shift();
}

/** True while there is a change the office can take back. */
export function canUndoEdit(): boolean {
  return editUndos.length > 0;
}

/** Take back the last change to the draft. Returns the section it restored. */
export function undoEdit(): { ok: boolean; label?: string } {
  const entry = editUndos.pop();
  if (!entry) return { ok: false };
  const d = getDraft();
  const undone = clone(d[entry.sectionId]);
  d[entry.sectionId] = entry.prev;
  dirty[entry.sectionId] = true;
  /* Taking back a card change takes back its photo-slot shadow too. */
  if (entry.sectionId === "leadership") {
    syncRecordImagesIntoPhotoSlots(d, entry.sectionId, undone, entry.prev);
    carryLeadershipIntoPhotoSlots(d);
  } else if (entry.sectionId === "ministries" || entry.sectionId === "branches" || entry.sectionId === "events") {
    syncRecordImagesIntoPhotoSlots(d, entry.sectionId, undone, entry.prev);
  }
  persistDraft();
  /* A discrete step, not typing: show it now rather than on the paced preview. */
  if (autoPreview) {
    dropLivePreview();
    applyDraftLive();
  } else notify();
  stageSharedDraftSoon();
  const def = sectionById(entry.sectionId);
  return { ok: true, label: def ? def.label : entry.sectionId };
}

function persistDraft() {
  if (!draft || !draftLoaded) return;
  /* Staging anything ends a clean stage (office request): the moment an edit,
     a fold or a Recover holds staged words, inbound words stage normally
     again — clean-until-staged, never clean-forever. */
  cleanStageForNewCode = false;
  /* A section the site no longer offers (a renamed id from an older save) can
     never be published or cleared, so its flag must not linger forever. */
  for (const id of Object.keys(dirty)) if (!sectionById(id)) delete dirty[id];
  writeJSON(DRAFT_KEY, { rev: draftFromRev, content: draft, dirty });
}

export function discardDraft() {
  draft = null;
  dirty = {};
  editUndos = [];
  previewing = false;
  previewBase = null;
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {}
  // Put the published content back on screen (the pages have been showing the
  // draft the whole time the office was here).
  applyOverrides(overrides);
  notify();
}

export function hasChanges(): boolean {
  return pendingSections().length > 0;
}

export function changedSections(a: Snapshot, b: Snapshot): string[] {
  const out: string[] = [];
  for (const def of SECTION_DEFS) {
    if (!sameJSON(a?.[def.id], b?.[def.id])) out.push(def.id);
  }
  return out;
}

export function exportSnapshot(): string {
  return JSON.stringify(
    { site: "world-overcomers", exportedAt: Date.now(), rev, content: draft || applied },
    null,
    2
  );
}

export function importSnapshot(text: string): { ok: boolean; error?: string } {  try {
    const parsed = JSON.parse(text);
    const content = parsed?.content && typeof parsed.content === "object" ? parsed.content : parsed;
    if (!content || typeof content !== "object") return { ok: false, error: "That file does not look like a content export." };
    const known = SECTION_DEFS.filter((d) => content[d.id] !== undefined).length;
    if (!known) return { ok: false, error: "No recognised sections in that file." };
    draft = normalizeDraft({ ...clone(defaults), ...content });
    dirty = {};
    editUndos = [];
    for (const def of SECTION_DEFS) if (content[def.id] !== undefined) dirty[def.id] = true;
    persistDraft();
    notify();
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || "Could not read that file." };
  }
}

/* --------------------------------------- backup file + restore (with images) */

type BackupFile = { name: string; type: string; data: string };

/** Every office-server upload the published content points at. Remote links
    (video pages, stills, pasted addresses, CDN photos) travel as words and
    need nothing — only /data/uploads/ files live on the office disk. */
function localUploadNames(content: Snapshot): string[] {
  const seen = new Set<string>();
  const re = /\/data\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]*)/g;
  const text = JSON.stringify(content);
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) seen.add(m[1]);
  return [...seen];
}

/* Restore repair (blank-photo fix): absolute office addresses name the host
   that held the bytes — when this disk lacks the file, that host is the best
   source after this browser's cache (the admin frame painting it proves it
   still serves). Distinct origins only, capped, never this copy itself (the
   missing check already proved this disk lacks it). */
function storedUploadOrigins(content: Snapshot, cap = 5): string[] {
  const out: string[] = [];
  let own = "";
  try { own = String(window.location?.origin || ""); } catch {}
  let text = "";
  try { text = JSON.stringify(content); } catch { return out; }
  const re = /(https?:\/\/[^/"'\s\\]+)\/data\/uploads\/[A-Za-z0-9][A-Za-z0-9._-]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const origin = String(m[1] || "");
    if (!origin || origin === own || out.indexOf(origin) !== -1) continue;
    out.push(origin);
    if (out.length >= cap) break;
  }
  return out;
}

/** First absolute /data/uploads/ address seen per file name (restore repair:
   files this disk cannot be healed with keep pointing at the host that holds
   them instead of blanking every frame that paints them). */
function storedUploadAddresses(content: Snapshot): Map<string, string> {
  const map = new Map<string, string>();
  let text = "";
  try { text = JSON.stringify(content); } catch { return map; }
  const re = /(https?:\/\/[^/"'\s\\]+\/data\/uploads\/([A-Za-z0-9][A-Za-z0-9._-]*))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = String(m[2] || "");
    if (name && !map.has(name)) map.set(name, String(m[1] || ""));
  }
  return map;
}

/* GET a remote upload into validated bytes (errors, html bodies, empties,
   oversize files and magic-mismatched bodies are all "no"). Used by the
   restore/publish repair loops for non-mirror hosts. Never throws. */
async function fetchUploadBytes(url: string): Promise<Blob | null> {
  try {
    const res = await timedFetch(url, UPLOAD_GET_MS);
    if (!res.ok) return null;
    if (String(res.headers.get("content-type") || "").toLowerCase().includes("text/html")) return null;
    const blob = await res.blob();
    if (!blob || !(blob as any).size || (blob as any).size > BACKUP_FILE_MAX_BYTES) return null;
    if (String((blob as any).type || "").toLowerCase().includes("text/html")) return null;
    /* Byte truth: headers lie — a poisoned door serves the fallback page as
       image/jpeg. Magic bytes decide, or the bytes are refused. */
    try {
      const nm = uploadNameOf(url) || url;
      if (!(await blobUploadBytesOk(blob as Blob, nm))) return null;
    } catch {
      return null;
    }
    return blob as Blob;
  } catch {
    return null;
  }
}

/* First host wins: try each origin base for this file name, caching what
   lands so this tab paints instantly and can heal other copies. Returns the
   bytes or null. Bounded by the caller's own clock. Never throws. */
async function fetchUploadFromOrigins(origins: string[], name: string): Promise<Blob | null> {
  for (const base of origins || []) {
    const root = String(base || "").replace(/\/+$/, "");
    if (!root) continue;
    try {
      const blob = await fetchUploadBytes(root + "/data/uploads/" + encodeURIComponent(name));
      /* fetchUploadBytes already byte-checks, but never cache unproven bytes. */
      if (blob) {
        let ok = false;
        try { ok = await blobUploadBytesOk(blob as Blob, name); } catch { ok = false; }
        if (!ok) continue;
        try { await cacheUploadBlob(name, blob); } catch {}
        return blob;
      }
    } catch {}
  }
  return null;
}

function escRe(s: string): string {
  return String(s || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function guessUploadType(name: string): string {  const ext = (name.split(".").pop() || "").toLowerCase();
  return (
    ({
      jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", svg: "image/svg+xml",
      mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", m4v: "video/x-m4v", ogv: "video/ogg",
      mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", oga: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", opus: "audio/opus", mid: "audio/midi", midi: "audio/midi",
    } as Record<string, string>)[ext] || "application/octet-stream"
  );
}
/** One file is never allowed to sink a whole backup: past this the tab would
    risk running out of memory while encoding, so it is named, not embedded. */
const BACKUP_FILE_MAX_BYTES = 200 * 1024 * 1024;

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const s = String(r.result || "");
      resolve(s.includes(",") ? s.slice(s.indexOf(",") + 1) : s);
    };
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function base64ToBlob(b64: string, type: string): Blob {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

/* Backup media guard (blank-page fix, note 440): the app fallback is an HTML
   page. A wiped disk answers 200 with that page, so a backup taken while
   uploads were missing used to embed the page as if it were a photo — and the
   restore then showed blank images. These helpers reject HTML bodies even when
   the headers lie, and check magic bytes per extension so only real media
   rides in backups and back onto disk. SVG is refused server-side, so it never
   counts as valid backup media here either. */
function backupBytesFromB64(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
function backupBytesLookLikeHtml(bytes: Uint8Array): boolean {
  try {
    const n = Math.min(bytes.length, 2048);
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]);
    s = s.toLowerCase();
    if (
      s.indexOf("<!doctype") !== -1 ||
      s.indexOf("<html") !== -1 ||
      s.indexOf("<head") !== -1 ||
      s.indexOf("<meta") !== -1 ||
      s.indexOf("<script") !== -1 ||
      s.indexOf("<link") !== -1 ||
      s.indexOf("wom-deploy") !== -1 ||
      s.indexOf("wom-notes") !== -1 ||
      s.indexOf("__wom") !== -1
    ) return true;
    let i = 0;
    while (i < s.length && (s[i] === " " || s[i] === "\n" || s[i] === "\r" || s[i] === "\t")) i++;
    if (s[i] === "<") return true;
    return false;
  } catch {
    return false;
  }
}
function backupBytesMatchExtension(name: string, bytes: Uint8Array): boolean {
  try {
    if (!bytes || bytes.length < 4) return false;
    const ext = (String(name).split(".").pop() || "").toLowerCase();
    const b = bytes;
    if (ext === "jpg" || ext === "jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    if (ext === "png") return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
    if (ext === "gif") return b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38;
    if (ext === "webp")
      return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
    if (ext === "avif") {
      if (b.length < 12) return false;
      const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
      const brand = String.fromCharCode(b[8], b[9], b[10], b[11]).toLowerCase();
      return box === "ftyp" && (brand.indexOf("avif") !== -1 || brand.indexOf("heic") !== -1 || brand.indexOf("mif1") !== -1 || brand.indexOf("msf1") !== -1);
    }
    if (ext === "mp4" || ext === "mov" || ext === "m4v" || ext === "m4a") {
      if (b.length < 8) return false;
      return String.fromCharCode(b[4], b[5], b[6], b[7]) === "ftyp";
    }
    if (ext === "webm") return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    if (ext === "ogv" || ext === "ogg" || ext === "oga" || ext === "opus")
      return b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53;
    if (ext === "mp3") {
      if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true;
      return b[0] === 0xff && (b[1] === 0xfb || b[1] === 0xf3 || b[1] === 0xf2 || (b[1] & 0xe0) === 0xe0);
    }
    if (ext === "wav")
      return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x41 && b[10] === 0x56 && b[11] === 0x45;
    if (ext === "flac") return b[0] === 0x66 && b[1] === 0x4c && b[2] === 0x61 && b[3] === 0x43;
    if (ext === "aac") return b[0] === 0xff && (b[1] === 0xf1 || b[1] === 0xf9);
    if (ext === "mid" || ext === "midi") return b[0] === 0x4d && b[1] === 0x54 && b[2] === 0x68 && b[3] === 0x64;
    if (ext === "svg" || ext === "svgz") return false;
    return true;
  } catch {
    return false;
  }
}

/* Byte truth for heal/restore writes (broken/infected repair): a fetched blob
   is only a repair when its decoded bytes look like the extension they ride
   under and never like the app fallback page — headers and extensions lie (a
   poisoned mirror serves HTML as image/jpeg), magic bytes do not. Blob-based
   (fetch/cache/feed answers); never throws. */
async function blobUploadBytesOk(blob: Blob | null, name: string): Promise<boolean> {
  try {
    if (!blob || !(blob as any).size) return false;
    if (String((blob as any).type || "").toLowerCase().includes("text/html")) return false;
    const head = new Uint8Array(await (blob as Blob).slice(0, 2048).arrayBuffer().catch(() => new ArrayBuffer(0)));
    if (!head.length) return false;
    if (backupBytesLookLikeHtml(head)) return false;
    if (!backupBytesMatchExtension(name, head)) return false;
    return true;
  } catch {
    return false;
  }
}

/** The latest PUBLISHED content as a downloadable backup — never draft edits.
    Every office-server photo/video the content uses rides inside the file, so
    a restore brings everything back exactly as stored. Uploads are never
    deleted server-side: they sit in data/uploads/ until the office removes
    them, and every backup carries copies regardless. */
/** Every upload the backup must carry (note 346): the published words' files
    plus anything the current draft points at — a backup taken before
    publishing used to skip unsaved uploads, and the restore then showed
    blank photos/videos on the new copy. */
function allBackupNames(content: Snapshot): string[] {
  const seen = new Set<string>(localUploadNames(content));
  try {
    if (draft) for (const name of localUploadNames(draft)) seen.add(name);
  } catch {
    /* the published set alone still backs up */
  }
  return [...seen];
}
export async function exportPublished(): Promise<string> {
  const content = merge(overrides);
  const base = serverUrl();
  /* Same per-file sources and byte gates as the one-by-one version — up to
     four files in flight, each wait bounded. files[]/missingFiles[] keep the
     allBackupNames order. */
  const names = allBackupNames(content);
  const perFile = async (name: string): Promise<{ file?: BackupFile; missing?: string }> => {
    try {
      const res = await timedFetch((base ? base : "") + "/data/uploads/" + name, UPLOAD_GET_MS);
      if (!res.ok) throw 0;
      if (String(res.headers.get("content-type") || "").toLowerCase().includes("text/html")) throw 0;
      const blob = await res.blob();
      if (!blob.size) throw 0;
      if (String((blob as any).type || "").toLowerCase().includes("text/html")) throw 0;
      if (blob.size > BACKUP_FILE_MAX_BYTES) return { missing: name + " (too large: " + Math.round(blob.size / 1048576) + " MB)" };
      const data = await blobToBase64(blob);
      const bytes = backupBytesFromB64(data);
      if (!bytes || !bytes.length) throw 0;
      if (backupBytesLookLikeHtml(bytes)) throw 0;
      if (!backupBytesMatchExtension(name, bytes)) throw 0;
      return { file: { name, type: blob.type || guessUploadType(name), data } };
    } catch {}
    try {
      let blob = null;
      try {
        const cached = await getCachedDataUrl(name);
        const b = dataUrlToBlob(cached || "");
        if (b && b.size) blob = b;
      } catch {}
      if (!blob || !blob.size) {
        for (const u of await feedUrlsForUpload(name)) {
          try {
            const r = await timedFetch(u, UPLOAD_GET_MS);
            if (!r.ok) continue;
            const b = await r.blob();
            if (!b || !b.size) continue;
            if (String(b.type || "").toLowerCase().includes("text/html")) continue;
            blob = b;
            try { await cacheUploadBlob(name, b); } catch {}
            break;
          } catch {}
        }
      }
      if (!blob || !blob.size) throw 0;
      if (String(blob.type || "").toLowerCase().includes("text/html")) throw 0;
      if (blob.size > BACKUP_FILE_MAX_BYTES) return { missing: name + " (too large: " + Math.round(blob.size / 1048576) + " MB)" };
      const data = await blobToBase64(blob);
      const bytes = backupBytesFromB64(data);
      if (!bytes || !bytes.length) throw 0;
      if (backupBytesLookLikeHtml(bytes)) throw 0;
      if (!backupBytesMatchExtension(name, bytes)) throw 0;
      return { file: { name, type: blob.type || guessUploadType(name), data } };
    } catch {
      return { missing: name };
    }
  };
  const results = await mapLimit(names, 4, perFile);
  const files: BackupFile[] = [];
  const missingFiles: string[] = [];
  for (const r of results) {
    if (r.file) files.push(r.file);
    else if (r.missing) missingFiles.push(r.missing);
  }
  return JSON.stringify(
    { site: "world-overcomers", kind: "content-backup", exportedAt: Date.now(), rev, content, files, missingFiles },
    null,
    2
  );
}
export type ImportResult = {
  ok: boolean;
  error?: string;
  restored?: string[];
  skipped?: string[];
  filesRestored?: number;
  filesFailed?: string[];
  filesMissing?: string[];
  filesPoisoned?: string[];
  channelMoved?: string;
  guestCleared?: string;
  /** Retired photo-section values folded into the current Photos & banners frames. */
  migratedPhotos?: number;
  /** Restored card uploads linked into their Photos and Banners slots. */
  linkedPhotos?: number;
};

/**
 * Restore an uploaded backup into the draft — review, then Publish to put it
 * live. Only sections this update still carries come back: anything the update
 * cleared is left out (and named, so the office sees what stayed behind).
 * Dropped fields inside kept sections never resurrect either — the merge keeps
 * this update's shape and ignores stored keys it no longer knows.
 * Embedded uploads are written back under their exact stored names, so the
 * restored words point at working photos from the first Publish.
 */
export async function importBackup(text: string): Promise<ImportResult> {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "That file could not be read." };
  }
  const content = parsed?.content && typeof parsed.content === "object" && !Array.isArray(parsed.content) ? parsed.content : parsed;
  if (!content || typeof content !== "object" || Array.isArray(content)) {
    return { ok: false, error: "That file does not look like a content backup." };
  }
  if (parsed?.site && parsed.site !== "world-overcomers") {
    return { ok: false, error: "That backup belongs to a different site." };
  }
  const known = new Set(SECTION_DEFS.map((d) => d.id));
  const kept: Snapshot = {};
  const skipped: string[] = [];
  for (const key of Object.keys(content)) {
    if (known.has(key)) kept[key] = content[key];
    else skipped.push(key);
  }
  /* Retired photo sections ride along: very old backups keep their pictures
     under section ids this update no longer carries (e.g. `photos-main`),
     which used to be dropped — emptying every Photos & banners frame after
     a restore even though the backup held the uploads. Any skipped object
     whose keys are known photo slots folds into the matching current photo
     section (only where that slot is still empty there), so the uploads land
     on their frames with no re-linking. Fully-consumed sections stop being
     reported as left out. */
  let migratedPhotos = 0;
  try {
    for (let i = skipped.length - 1; i >= 0; i--) {
      const key = skipped[i];
      const obj = (content as any)[key];
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
      let consumed = true;
      let moved = 0;
      for (const slotKey of Object.keys(obj)) {
        const val = (obj as any)[slotKey];
        /* Empty values carry nothing — never block the section folding away. */
        if (val === "" || val === undefined || val === null) continue;
        const sectionId = photoSectionId(slotKey);
        if (!sectionId || typeof val !== "string" || !val.trim()) { consumed = false; continue; }
        const target = (kept as any)[sectionId];
        if (target && typeof target === "object" && !Array.isArray(target)) {
          const cur = (target as any)[slotKey];
          /* The backup's newer-schema value wins; the legacy twin is shadowed, not lost. */
          if (typeof cur === "string" && cur.trim()) continue;
          (target as any)[slotKey] = val;
        } else if (target === undefined) {
          (kept as any)[sectionId] = { [slotKey]: val };
        } else {
          consumed = false;
          continue;
        }
        moved++;
      }
      if (moved > 0) migratedPhotos += moved;
      if (consumed) skipped.splice(i, 1);
    }
  } catch {}
  /* An emptied topics list in the backup means "nothing saved", not "the office
     deleted every desk" — keeping the defaults here is what keeps the contact
     page working after the restore (it used to crash on the empty list). */
  try {
    if (Array.isArray((kept as any).contactTopics) && !(kept as any).contactTopics.length) delete (kept as any).contactTopics;
  } catch {}
  /* Device-proof uploads: absolute office addresses name the old host — point
     them at this copy's own disk so the restored words paint the files the
     restore writes here, on any device. Pasted links never match and ride on.
     Remembered first (below): files this disk cannot be healed with keep the
     absolute address that still serves them instead of blanking. */
  let keptOrigins: string[] = [];
  let keptAddresses: Map<string, string> = new Map();
  try {
    keptOrigins = storedUploadOrigins(kept);
    keptAddresses = storedUploadAddresses(kept);
  } catch {
    keptOrigins = [];
    keptAddresses = new Map();
  }
  try {
    const flat = JSON.parse(JSON.stringify(kept).replace(/https?:\/\/[^/"'\s\\]+\/data\/uploads\//g, "/data/uploads/"));
    for (const k of Object.keys(kept)) delete (kept as any)[k];
    Object.assign(kept, flat);
  } catch {}
  const restored = SECTION_DEFS.filter((d) => kept[d.id] !== undefined).map((d) => d.id);
  if (!restored.length) return { ok: false, error: "No recognised sections in that file." };
  draft = normalizeDraft({ ...clone(defaults), ...kept });
  draftFromRev = rev;
  dirty = {};
  editUndos = [];
  for (const id of restored) dirty[id] = true;
  /* A restored leadership wall carries its own photos into the Leadership
     slots (in order), so the frames match the wall with no re-linking. */
  try {
    if (draft && (dirty as any)["leadership"] && syncLeadershipSlotsFromDraft(draft)) dirty["photos-leadership"] = true;
  } catch {}
  /* Restored cards link back into Photos and Banners the same way live edits
     do: a backup saved before the two-way sync (or hand-edited since) can hold
     a card upload whose slot is still empty — fill only those gaps, never
     rewrite a slot the backup set on purpose. Returns the number filled. */
  let linkedPhotos = 0;
  try {
    if (draft) linkedPhotos = healRestoredRecordSlots(draft);
  } catch {}
  /* Link-only fields (update 8): a backup holding a handle must not re-put one in the field — restoring it must not re-put
     a handle (empty watches the church), kept dirty so Review shows it and Publish carries it; the
     result names the clear, and the field stays editable afterwards. A
     restored pasted link is kept exactly as it was. */
  let channelMoved = "";
  /* Every fix arrives fresh (note 386): a backup saved while a guest event
     was set must not re-put it — the guest slot clears on every update, so a
     restored guest is dropped here, kept dirty so Review shows it and Publish
     carries it; the result names the clear, and the field stays editable
     afterwards for the next one-off. */
  let guestCleared = "";
  try {
    const rl = (draft as any)?.live;
    if (rl && typeof rl === "object" && !Array.isArray(rl)) {
      const rc = String(rl.youtubeChannel || "").trim().replace(/@@+/g, "@").replace(/\s+/g, "");
      if (rc && !parseYoutubeId(rc)) {
        channelMoved = String(rl.youtubeChannel || "");
        (draft as any).live = { ...rl, youtubeChannel: "" };
      }
      const rg = String((draft as any)?.live?.externalYoutubeChannel || "");
      if (rg) {
        guestCleared = rg;
        (draft as any).live = { ...(draft as any).live, externalYoutubeChannel: "" };
      }
    }
  } catch {
    /* a failed clean keeps the backup's words as-is */
  }
  persistDraft();
  notify();
  /* Restored words belong to every admin too: stage them for the others. */
  stageSharedDraftSoon();
  /* The photos ride home: each embedded upload is written back under its
     exact stored name. Old backups without embedded files still import —
     their words simply point at whatever the server still holds. */
  const incoming: BackupFile[] = Array.isArray(parsed?.files) ? parsed.files : [];
  const filesMissing: string[] = Array.isArray(parsed?.missingFiles)
    ? parsed.missingFiles.filter((n: any) => typeof n === "string")
    : [];
  const filesFailed: string[] = [];
  const filesPoisoned: string[] = [];
  let filesRestored = 0;
  /* Same-origin counts (restore+publish must reach every copy): on a
     server-backed tab with no office address — live/admin talking to its
     own backend — the files belong to THIS backend. Refusing them published
     words that pointed at photos only the restoring tab could paint, so a
     restore+publish "worked" on one tab and nowhere else. An office
     address still wins when one is set; localhost keeps its old pass. */
  let reachable = false;
  try {
    reachable = !!serverUrl();
    if (!reachable) reachable = !!(socket && status === "online");
  } catch {
    reachable = false;
  }
  if (!reachable) {
    try {
      const host = window.location?.hostname || "";
      reachable = host === "localhost" || host === "127.0.0.1" || host === "";
    } catch {
      reachable = false;
    }
  }
  if (incoming.length) {
    const base = serverUrl();
    if (!reachable) {
      /* No server to write to (static host, no backend): keep every embedded
         file in this browser's cache so the restored draft paints here
         instead of blank — Publish (or a server copy) still carries it to
         other devices. Counted as failed server writes, not lost files. */
      for (const f of incoming) {
        if (!f || typeof f.name !== "string") continue;
        try {
          const type = typeof f?.type === "string" && f.type ? f.type : guessUploadType(f.name);
          const __b = backupBytesFromB64(String(f.data || ""));
          if (!__b || !__b.length) throw 0;
          if (/text\/html/i.test(String(type || "")) || backupBytesLookLikeHtml(__b)) {
            try { filesPoisoned.push(f.name); } catch {}
            throw 0;
          }
          if (!backupBytesMatchExtension(f.name, __b)) throw 0;
          const blob = base64ToBlob(String(f.data || ""), type);
          if (!blob.size) throw 0;
          try { await cacheUploadBlob(f.name, blob); } catch {}
        } catch {}
        filesFailed.push(f.name);
      }
    } else {
      /* Same per-file checks, PUT and read-back as the one-by-one version —
         up to four files in flight, each wait bounded. filesFailed keeps
         input order; poisoned names are still reported alongside. */
      const outcomes = await mapLimit(incoming, 4, async (f): Promise<{ failed: string; poisoned: string }> => {
        const failName = f && typeof f.name === "string" ? f.name : "";
        try {
          const name = String(f?.name || "");
          if (!name || typeof f?.data !== "string" || !f.data) throw 0;
          const type = typeof f?.type === "string" && f.type ? f.type : guessUploadType(name);
          const __bytes = backupBytesFromB64(String(f.data || ""));
          if (!__bytes || !__bytes.length) throw 0;
          if (/text\/html/i.test(String(type || "")) || backupBytesLookLikeHtml(__bytes)) {
            try {
              if (f && typeof f.name === "string") return { failed: failName, poisoned: f.name };
            } catch {}
            throw 0;
          }
          if (!backupBytesMatchExtension(name, __bytes)) throw 0;
          const blob = base64ToBlob(f.data, type);
          if (!blob.size) throw 0;
          try { await cacheUploadBlob(name, blob); } catch {}
          const res = await timedFetch(`${base}/__restore-file?conn=${encodeURIComponent(officeFileConn())}&name=${encodeURIComponent(name)}`, UPLOAD_PUT_MS, {
            method: "POST",
            headers: { "content-type": type },
            body: blob,
          });
          if (!res.ok) throw 0;
          let verified = false;
          try {
            const check = await timedFetch(`${base}/data/uploads/${name}`, UPLOAD_VERIFY_MS);
            if (check.ok && !String(check.headers.get("content-type") || "").toLowerCase().includes("text/html")) {
              const vBlob = await check.blob().catch(() => null);
              if (vBlob && vBlob.size) {
                const vText = await vBlob.slice(0, 2048).text().catch(() => "");
                const vLow = String(vText || "").toLowerCase();
                if (vLow.indexOf("<!doctype") === -1 && vLow.indexOf("<html") === -1 && vLow.indexOf("<meta") === -1 && vLow.indexOf("wom-deploy") === -1) verified = true;
              } else if (vBlob) {
                verified = true;
              }
            }
          } catch {
            verified = false;
          }
          if (!verified) throw 0;
          filesRestored++;
          try {
            await cacheUploadBlob(name, blob);
          } catch {}
          try { rememberUploadPreview(name, blob); } catch {}
          return { failed: "", poisoned: "" };
        } catch {
          return { failed: failName, poisoned: "" };
        }
      });
      for (const o of outcomes) {
        if (o.poisoned) { try { filesPoisoned.push(o.poisoned); } catch {} }
        if (o.failed) filesFailed.push(o.failed);
      }
    }
  }
  /* Automatic redownload (office request): faulty uploads the backup names —
     missing, failed or poisoned — come back by themselves at this click, so
     visitors and every admin frame paint them after Publish with no manual
     redownload and reupload. The publish click rides the same fetch and
     retries whatever is still faulty then. Bounded, never throws; the counts
     below stay truthful about what this click actually fixed. */
  if (reachable) {
    try {
      let refs: string[] = [];
      try { refs = localUploadNames(draft); } catch { refs = []; }
      const cands: string[] = [];
      for (const n of [...refs, ...filesMissing, ...filesFailed, ...filesPoisoned]) {
        if (typeof n === "string" && n && cands.indexOf(n) < 0) cands.push(n);
      }
      if (cands.length) {
        /* The backup's own absolute addresses name hosts proven to hold these
           bytes (the admin frame painting them proves they still serve) —
           tried after the live box, before the mirrors. */
        const pass = redownloadUploads(cands, keptOrigins).catch((): { restored: string[]; failed: string[]; present: string[] } => ({ restored: [], failed: [], present: [] }));
        const done = await Promise.race([pass, new Promise<null>((resT) => window.setTimeout(() => resT(null), 20000))]).catch(() => null);
        if (done) {
          const okSet = new Set<string>([...done.present, ...done.restored]);
          for (const arr of [filesMissing, filesFailed, filesPoisoned]) {
            for (let i = arr.length - 1; i >= 0; i--) {
              if (okSet.has(arr[i])) arr.splice(i, 1);
            }
          }
          filesRestored += done.restored.length;
          /* Files this disk still cannot serve keep the host that holds
             them: point the restored words back at the stored absolute
             address instead of blanking every frame that paints them. Only
             names never verified present are touched; absolute addresses
             already pointing at a host are left exactly as they are. */
          try {
            const faulty: string[] = [];
            const seenF = new Set<string>();
            const pushF = (n: any) => {
              const s = String(n || "");
              if (s && !seenF.has(s)) { seenF.add(s); faulty.push(s); }
            };
            for (const n of done.failed) pushF(n);
            for (const arr of [filesMissing, filesFailed, filesPoisoned]) for (const n of arr) pushF(n);
            const fixes: Array<[string, string]> = [];
            for (const n of faulty) {
              const abs = keptAddresses.get(n);
              if (abs) fixes.push([n, abs]);
            }
            if (fixes.length) {
              let text = "";
              try { text = JSON.stringify(draft); } catch { text = ""; }
              if (text) {
                let changed = false;
                for (const [n, abs] of fixes) {
                  const re = new RegExp("(https?:\\/\\/[^\\/\"'\\s\\\\]+)?\\/data\\/uploads\\/" + escRe(n) + "(?![A-Za-z0-9._-])", "g");
                  const next = text.replace(re, (m: string, host: string) => (host ? m : abs));
                  if (next !== text) { text = next; changed = true; }
                }
                if (changed) {
                  const fixed = JSON.parse(text);
                  for (const k of Object.keys(draft)) delete (draft as any)[k];
                  Object.assign(draft, fixed);
                  /* Photo overrides follow the draft, so banners and cards
                     paint the repaired address at once — not after the next
                     edit — on this frame and every admin frame it stages to. */
                  try {
                    for (const def of SECTION_DEFS) {
                      if (def.id === "photos-banners" || def.id === "photos-ministries" || def.id === "photos-leadership") {
                        const v = (draft as any)[def.id];
                        if (v !== undefined) def.bind(clone(v));
                      }
                    }
                  } catch {}
                  persistDraft();
                  notify();
                  stageSharedDraftSoon();
                }
              }
            }
          } catch {}
        }
      }
    } catch {}
  }
  /* Photo overrides follow the restored draft, so banners, cards and the
     leadership rows paint the restored uploads at once — on this frame and
     every admin frame it stages to — whether or not any address needed
     repairing above. The page behind the drawer follows on the same beat. */
  try {
    for (const def of SECTION_DEFS) {
      if (def.id === "photos-banners" || def.id === "photos-ministries" || def.id === "photos-leadership") {
        const v = (draft as any)[def.id];
        if (v !== undefined) def.bind(clone(v));
      }
    }
  } catch {}
  try { persistDraft(); } catch {}
  try { applyDraftLiveSoon(); } catch {}
  try { notify(); } catch {}
  try { stageSharedDraftSoon(); } catch {}
  return { ok: true, restored, skipped, filesRestored, filesFailed, filesMissing, filesPoisoned, channelMoved: channelMoved || undefined, guestCleared: guestCleared || undefined, migratedPhotos: migratedPhotos || undefined, linkedPhotos: linkedPhotos || undefined };
}

/* ----------------------------------------------------------------- publish */

export type PublishResult = { ok: boolean; error?: string; local?: boolean; live?: boolean; relayMsg?: string; staged?: boolean };

/** Only the sections that differ from what is live are sent. */
function buildPatch(target: Snapshot): { sections: Record<string, string | null>; changed: string[] } {
  const sections: Record<string, string | null> = {};
  const changed: string[] = [];
  for (const def of SECTION_DEFS) {
    const next = JSON.stringify(target[def.id]);
    if (next !== JSON.stringify(publishedSection(def.id))) {
      sections[def.id] = next;
      changed.push(def.id);
    }
  }
  return { sections, changed };
}

function rememberHistory() {
  history = [{ rev, at: updatedAt, by: updatedBy, overrides: clone(overrides) }, ...history].slice(0, 5);
  writeJSON(HISTORY_KEY, history);
}

const BATCH_CHARS = 120000;
const BATCH_SECTIONS = 24;

/* Publish-at-once convergence, run after every deliberate publish: pull live's
   concurrent words, the feed mirror and the Tools numbers right away instead
   of waiting for each lane's next tick. Same guarded paths the loops take;
   best-effort, never throws. */
function convergeNow(): void {
  try {
    pullFromLive().catch(() => {});
  } catch {}
  try {
    syncFromFeed().catch(() => {});
  } catch {}
  try {
    refreshLiveSiteNotes().catch(() => {});
  } catch {}
  try {
    refreshLiveBake().catch(() => {});
  } catch {}
}

/* Every publish reflects everywhere (office request: a Publish click saves to
   the visitors website from live/admin AND local/admin, and clears the
   notice on live AND local — either direction, no second click): the office
   copy's backend reaches the live box on its own (minute follow + instant
   push), but the live box cannot reach a localhost office — so without a
   public mirror an office publish only reached live after the rebuild,
   minutes later. The publishing tab itself can reach BOTH (it reads live for
   the fold already), so after every deliberate office publish it relays the
   same words straight to the live backend with this tab's own session — live
   visitors and live/admin land it in seconds via the live backend's own
   shout, with no feed and no rebuild. The other way runs on the office tab
   itself (note 437): every open tab re-reads live by itself — stamps, words
   and notice follow a live publish within seconds with no session and no
   clean desk, and the office record catches up once the desk allows.
   Best-effort: a denied login (live password differs), 2FA on live, or an
   unreachable live box simply leaves the minute loops, the feed and the
   rebuild to carry the publish as before — and the click now SAYS so instead
   of claiming every visitor is updated. */
/** Where live is for a relay: "" on the live box itself (it IS live — the
    backend loop owns that direction, nothing to reach). */
async function relayLiveBase(): Promise<string> {
  try {
    const base = await liveBaseUrl().catch(() => "");
    if (!base || !/^https?:\/\/[^/\s]+$/i.test(base)) return "";
    return base;
  } catch {
    return "";
  }
}
/* One relay fetch with its own deadline, so awaiting the relay can never
   hold a Publish click hostage on a stalled network. */
async function relayFetch(url: string, body: string, ms = 4000): Promise<Response> {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = ctrl ? window.setTimeout(() => ctrl.abort(), ms) : 0;
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body,
      signal: ctrl ? ctrl.signal : undefined,
    });
  } finally {
    if (timer) window.clearTimeout(timer as ReturnType<typeof setTimeout>);
  }
}
/* The relay's word leg, awaited by explicit Publish clicks and bounded end to
   end: "landed" (live took the words — its visitors and its notice follow at
   once), "unneeded" (this IS live, or no session to knock with — the loops
   own it), or "missed" (denied, 2FA, unreachable, timed out — the minute
   loops, the feed and the rebuild carry it). Never throws. */
/* Live's own deploy id, best-effort with its own deadline: names the build the
   live box actually serves, so a publish from an unstamped copy (local/dev)
   can still stamp the durable record with the deploy visitors run. Never
   throws; "" when unknown (words still ride without the witness). */
async function fetchLiveDeployId(base: string, ms = 2500): Promise<string> {
  try {
    if (!base || !/^https?:\/\/[^/\s]+$/i.test(base)) return "";
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? window.setTimeout(() => ctrl.abort(), ms) : 0;
    try {
      const res = await fetch(base + "/version.json?t=" + Date.now(), {
        cache: "no-store",
        headers: { pragma: "no-cache", "cache-control": "no-cache" },
        signal: ctrl ? ctrl.signal : undefined,
      });
      if (!res.ok) return "";
      const data = await res.json().catch(() => null);
      const d = String((data && (data as any).deployId) || "");
      return /^[A-Za-z0-9_-]{1,80}$/.test(d) ? d : "";
    } finally {
      if (timer) window.clearTimeout(timer as ReturnType<typeof setTimeout>);
    }
  } catch {
    return "";
  }
}
/* Durable deploy stamp for an office publish from an unstamped copy: local/dev
   runs carry no deploy id of their own, so the office record (store, seed,
   origin push, rebuild bake) would name no deploy and wakes could never match
   it. Stamping the live deploy the relay blesses makes the durable record name
   the build visitors run — sleep-wakes then serve its release, not just words.
   Stamped copies (live/admin, deployed office) always use their own id. */
async function deployStampForOfficePublish(): Promise<string> {
  try {
    /* Stamped real builds carry their own id (their own deploy wins in
       sendPatch); dev-boot IDs and unstamped copies fetch live's instead, so
       the office record and the relay both name the build visitors run. */
    if (currentDeployId && deployFromMeta && !ownDeployIsDevBoot()) return "";
    const base = await relayLiveBase().catch(() => "");
    if (!base) return "";
    return await fetchLiveDeployId(base, 2500);
  } catch {
    return "";
  }
}
/* Bless-only convergence (first-publish-clears-all): an explicit Publish with
   no changed sections (a fresh deploy's first click, a no-change bless) still
   promises every visitor the new content — so the live relay carries the words
   this copy holds instead of an empty stamp. Without this the live box learns
   the stamp but keeps no words, and its visitors wait on maintenance while the
   clicking browser lifts. Overrides only (never defaults): a clean-staged copy
   stages nothing, exactly like the office record. Never throws. */
function fillBlessRelay(
  sections: Record<string, string | null>,
  changed: string[]
): { sections: Record<string, string | null>; changed: string[] } {
  try {
    if (sections && Object.keys(sections).length) return { sections, changed };
    const ids = Object.keys(overrides || {}).filter((id) => /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id));
    if (!ids.length) return { sections, changed };
    const full: Record<string, string | null> = {};
    for (const id of ids) {
      try {
        full[id] = JSON.stringify((overrides as any)[id]);
      } catch {}
    }
    if (!Object.keys(full).length) return { sections, changed };
    return { sections: full, changed: Object.keys(full) };
  } catch {
    return { sections, changed };
  }
}
async function relayPublishWordsToLive(
  sections: Record<string, string | null>,
  changed: string[],
  note: string,
  knownDeploy?: string,
  /* Per-fetch deadline: clicks wait seconds, background retries wait out a
     sleep-wake (Render naps take a while to answer). `bounded` caps an
     awaited click end to end; background attempts carry their own per-fetch
     bounds instead. Never throws. */
  ms = 6000,
  bounded = true
): Promise<"landed" | "missed" | "unneeded"> {
  try {
    const filled = fillBlessRelay(sections, changed);
    sections = filled.sections;
    changed = filled.changed;
  } catch {}
  const run = async (): Promise<"landed" | "missed" | "unneeded"> => {
    const base = await relayLiveBase();
    if (!base) return "unneeded";
    let pw = "";
    try {
      pw = sessionPassword();
    } catch {
      pw = "";
    }
    /* The live box's own password, typed once on the Status tab (office
       request: one click lands everywhere — a differing live password used
       to deny this relay forever). Tried after the session; the session
       stays first so this tab's own sign-in keeps working unchanged. */
    let livePw = "";
    try {
      livePw = savedLivePassword(base);
    } catch {
      livePw = "";
    }
    if (!pw && !livePw) {
      noteRelay("Live site not reached — unlock the console and publish again.");
      return "unneeded";
    }
    const conn = "relay-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    /* Either password opens whichever account matches (the server tries the
       office password first, then sub-admins) — a denied answer only means
       NEITHER password tried here opens the live box. A rate answer is the
       live box asking for quiet, not a wrong password. */
    let authed = false;
    let needCode = false;
    let rateLimited = false;
    let transportFailed = false;
    let timedOut = false;
    for (const candidate of [pw, livePw]) {
      if (authed || !candidate) continue;
      try {
        const login = await relayFetch(base + "/__cms/login?conn=" + encodeURIComponent(conn), JSON.stringify({ password: candidate, want: "main" }), ms);
        if (!login.ok) {
          transportFailed = true;
          break;
        }
        const data = await login.json().catch(() => null);
        if (!data) {
          /* Answered but unreadable (a proxy error page, not the box) — the
             next attempt re-reads it; never the password's fault. */
          transportFailed = true;
          break;
        }
        if ((data as any).ok === true && !(data as any).needCode) {
          authed = true;
          break;
        }
        if ((data as any).needCode) needCode = true;
        else if ((data as any).err === "rate") rateLimited = true;
      } catch (e: any) {
        transportFailed = true;
        timedOut = !!e && (e as any).name === "AbortError";
        break;
      }
    }
    if (transportFailed) {
      noteRelay(
        timedOut
          ? "Live site timed out (it may be waking) — retrying in the background."
          : "Live site unreachable — retrying in the background."
      );
      return "missed";
    }
    if (!authed) {
      if (needCode) {
        noteRelay("Live site needs a two-factor code — the relay cannot sign in, the rebuild carries it.");
        return "missed";
      }
      if (rateLimited) {
        noteRelay("Live site is rate-limiting sign-ins — retrying in the background.");
        return "missed";
      }
      /* Denied with every password tried: remember it needs the human, keep
         the words owed (the caller schedules the retry), and say exactly
         where the one-time fix lives. */
      relayNeedsLivePw = true;
      noteRelay("Live login denied — the live admin password differs from this console's. Type the live password once on the Status tab and it sends by itself.");
      return "missed";
    }
    relayNeedsLivePw = false;
    try {
      relayUploadConn = conn;
    } catch {}
    /* Live-newer guard: the live box may have published newer (a Publish on
       live/admin, or a faster loop) while this carry waited — an older bless
       must never regress it, not even its stamp. A newer UPDATE there is an
       absolute stop (this copy is behind: apply the zip first). Otherwise the
       wall clock arbitrates with a skew margin; an unreadable stamp never
       blocks delivery. */
    try {
      const stampRes = await relayFetch(base + "/__cms/contentRev?conn=relay-stamp-" + encodeURIComponent(conn), "", Math.min(ms, 3000));
      if (stampRes && (stampRes as any).ok) {
        const sj = await (stampRes as any).json().catch(() => null);
        const liveNotes = Math.floor(Number(sj && (sj as any).notes));
        if (Number.isFinite(liveNotes) && liveNotes > BUILD_NOTES) {
          noteRelay("Live site runs a newer update — kept the live words.");
          return "landed";
        }
        const liveAt = Number(sj && (sj as any).at);
        const officeAt = lastPublishAt || Date.now();
        if (Number.isFinite(liveAt) && liveAt > 0 && Number.isFinite(officeAt) && officeAt > 0 && liveAt > officeAt + 30000) {
          noteRelay("Live site published newer while this copy was shut — kept the live words.");
          return "landed";
        }
      }
    } catch {}
    /* The relay blesses LIVE's own deploy, never ours: our deploy id would
       name a build the live box never served, and its visitors would keep
       waiting. Unknown deploy still rides the words (old-deploys see them);
       the witness just waits for the rebuild. A pre-fetched deploy (stamped
       on the office record too) is reused so both records name the same
       build. */
    let liveDeploy = typeof knownDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(knownDeploy) ? knownDeploy : "";
    if (!liveDeploy) {
      liveDeploy = await fetchLiveDeployId(base, ms);
    }
    const ids = (Array.isArray(changed) ? changed : []).filter((id) => /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id));
    const batches: string[][] = [];
    let cur: string[] = [];
    let size = 0;
    for (const id of ids) {
      const chars = sections[id] ? (sections[id] as string).length : 0;
      if (cur.length && (size + chars > BATCH_CHARS || cur.length >= BATCH_SECTIONS)) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(id);
      size += chars;
    }
    if (cur.length) batches.push(cur);
    if (!batches.length) batches.push([]);
    for (let b = 0; b < batches.length; b++) {
      const part: Record<string, string | null> = {};
      batches[b].forEach((id) => (part[id] = sections[id]));
      try {
        const res = await relayFetch(
          base + "/__cms/publish?conn=" + encodeURIComponent(conn),
          JSON.stringify({
            sections: part,
            note: String(note || "").slice(0, 160),
            by: editorName(),
            changed: batches[b],
            notes: BUILD_NOTES,
            deploy: liveDeploy,
            /* The word this publish was blessed from (publish reaches
               everywhere, note 430): the relay used to send words without it,
               so the live box attested nothing — copies that opened after the
               click held forever while earlier ones lifted on the clock. The
               server stamps it like any publish (admin-only, format-checked). */
            code: runningCode || "",
            first: b === 0,
            quiet: b < batches.length - 1,
          }),
          ms
        );
        if (!res.ok) {
          noteRelay("Live site unreachable while sending — retrying in the background.");
          return "missed";
        }
        const data = await res.json().catch(() => null);
        if (!data || data.ok !== true) {
          noteRelay("Live site refused the words — retrying in the background.");
          return "missed";
        }
      } catch (e: any) {
        noteRelay(
          e && e.name === "AbortError"
            ? "Live site timed out while sending — retrying in the background."
            : "Live site unreachable while sending — retrying in the background."
        );
        return "missed";
      }
    }
    noteRelay(
      liveDeploy
        ? "Live site updated with your publish."
        : "Live site has the words — its notice lifts on the rebuild."
    );
    return "landed";
  };
  try {
    /* Bounded end to end for awaited clicks: the words usually land in a
       couple of seconds; past the bound the loops are already carrying them,
       so report missed. Background retries run unbounded (each fetch keeps
       its own deadline) so a sleep-wake landing still counts and still
       announces instead of re-sending on the next tick. */
    if (!bounded) return await run();
    return await Promise.race([
      run(),
      new Promise<"missed">((res) => window.setTimeout(() => res("missed"), 30000)),
    ]);
  } catch {
    return "missed";
  }
}
/* The relay's photo leg: every upload the relayed sections point at is read
   off this copy's own disk and written straight to the live disk under its
   exact name, so the relayed words point at working photos at once instead
   of waiting out the mirror push. Always background (photos can be big) —
   oversize files stay where published (the backfill/mirror log names them);
   failures leave the minute loops to carry them. Kicked off once the words
   land; never throws, never awaits. */
function relayUploadsToLive(sections: Record<string, string | null>): void {
  (async () => {
    const base = await relayLiveBase();
    if (!base) return;
    try {
      const names = localUploadNames(sections).slice(0, 30);
      for (const name of names) {
        let blob: Blob | null = null;
        let blobType = "";
        try {
          const got = await fetch("/data/uploads/" + name, { cache: "no-store" });
          if (got.ok) {
            const ct = String(got.headers.get("content-type") || "").toLowerCase();
            if (!ct.includes("text/html")) {
              const b = await got.blob();
              if (b && b.size && b.size <= 90 * 1024 * 1024 && !String((b as any).type || "").toLowerCase().includes("text/html")) {
                blob = b;
                blobType = (b as any).type || "";
              }
            }
          }
        } catch {}
        /* Wiped office disk (sleep/reset between upload and publish): the
           words still reference the file, so carry this browser's own cached
           bytes — or the public mirror's — instead of skipping the photo leg
           and leaving live visitors blank until the next rebuild. */
        if (!blob) {
          try {
            const dataUrl = await getCachedDataUrl(name);
            const b = dataUrlToBlob(dataUrl || "");
            if (b && (b as any).size && (b as any).size <= 90 * 1024 * 1024) {
              blob = b;
              blobType = (b as any).type || "";
            }
          } catch {}
        }
        if (!blob) {
          try {
            for (const u of await feedUrlsForUpload(name)) {
              try {
                const r = await fetch(u, { cache: "no-store" });
                if (!r.ok) continue;
                const b = await r.blob();
                if (!b || !(b as any).size || (b as any).size > 90 * 1024 * 1024) continue;
                if (String((b as any).type || "").toLowerCase().includes("text/html")) continue;
                blob = b;
                blobType = (b as any).type || "";
                break;
              } catch {}
            }
          } catch {}
        }
        if (!blob) continue;
        try {
          await fetch(base + "/__restore-file?conn=" + encodeURIComponent(relayUploadConnId()) + "&name=" + encodeURIComponent(name), {
            method: "POST",
            headers: { "content-type": blobType || guessUploadType(name) },
            body: blob,
          }).catch(() => null);
        } catch {
          /* next file — the loops backstop */
        }
      }
    } catch {
      /* words already landed above */
    }
  })().catch(() => {});
}
/* The background chain for automatic sends (live pull, offline flush): words
   ride when they can, photos chase them, and nothing ever waits. */
function relayInBackground(sections: Record<string, string | null>, changed: string[], note: string, knownDeploy?: string): void {
  try {
    relayPublishWordsToLive(sections, changed, note, knownDeploy)
      .then((outcome) => {
        if (outcome === "landed") {
          try {
            relayUploadsToLive(sections);
          } catch {}
        }
      })
      .catch(() => {});
  } catch {
    /* the loops carry the publish */
  }
}
/* A missed live relay must not strand live visitors on maintenance until the
   next rebuild: keep carrying this publish to the live box in the background
   (sleep wake, Render nap, slow mobile) until it lands or a newer publish
   supersedes it. Explicit clicks only — background sends already ride the
   minute loops. Never throws. */
/* HIGH fix: the relay's own live-box conn id (logged in during the relay),
   sent with the photo leg so live accepts it. Empty until a relay logs in. */
let relayUploadConn = "";
/** The relay's live-box conn id ("" until a relay logs in). */
export function relayUploadConnId(): string {
  return relayUploadConn;
}
let relayRetryTimer = 0;
let relayAttemptRunning = false;
let relayRetryPayload: { sections: Record<string, string | null>; changed: string[]; note: string; rev: number; deploy: string } | null = null;
/* One background carry of the owed words to the live box: unbounded end to
   end (each fetch keeps its own wake-aware deadline) so a sleep-wake landing
   still counts. True when nothing is owed anymore. Never throws. */
async function attemptRelayRetry(): Promise<boolean> {
  /* One carry at a time: a wake-aware attempt can outlast the tick, and two
     overlapping carries would log the same publish twice on the live box. */
  if (relayAttemptRunning) return false;
  relayAttemptRunning = true;
  try {
    const payload = relayRetryPayload;
    if (!payload) {
      return true;
    }
    /* Superseded: a newer publish took over — stop retrying the old one. */
    try {
      if (payload.rev !== rev) {
        relayRetryPayload = null;
        clearRelayPersist();
        return true;
      }
    } catch {}
    let outcome: string = "missed";
    try {
      /* Fast bound (very fast): each background attempt gets a short deadline
         so a miss fails fast and the 4s retry carries it — awake live lands
         in 1-2s, sleepy live lands via quick retries, never a long stall. */
      outcome = await relayPublishWordsToLive(payload.sections, payload.changed, payload.note, payload.deploy, 8000, false);
    } catch {
      outcome = "missed";
    }
    if (outcome === "landed") {
      try {
        relayUploadsToLive(payload.sections);
      } catch {}
      relayRetryPayload = null;
      clearRelayPersist();
      /* A retry that lands after the click told the office "within a minute":
         say so out loud so the office knows live visitors are updated. */
      try {
        fireToast("Site updated.", "success");
      } catch {}
      return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    relayAttemptRunning = false;
  }
}
function scheduleRelayRetry(sections: Record<string, string | null>, changed: string[], note: string, knownDeploy?: string): void {
  try {
    const filled = fillBlessRelay(sections, changed);
    sections = filled.sections;
    changed = filled.changed;
  } catch {}
  try {
    relayRetryPayload = {
      sections: clone(sections),
      changed: [...changed],
      note: String(note || "").slice(0, 160),
      rev,
      deploy: typeof knownDeploy === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(knownDeploy) ? knownDeploy : "",
    };
    /* A closed tab must not strand the live site: the owed words persist so
       the next boot keeps carrying them (see resumeRelayRetry). */
    persistRelayPending();
  } catch {
    return;
  }
  if (relayRetryTimer) return;
  const tick = () => {
    attemptRelayRetry()
      .then((done) => {
        if (done) {
          if (relayRetryTimer) {
            window.clearInterval(relayRetryTimer);
            relayRetryTimer = 0;
          }
          return;
        }
      })
      .catch(() => {});
  };
  try {
    relayRetryTimer = window.setInterval(tick, 4000);
  } catch {
    return;
  }
  /* Added once: every schedule used to add them again. */
  if (!retryListenersOn) {
    retryListenersOn = true;
    try {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") tick();
      });
    } catch {}
    try {
      window.addEventListener("online", () => tick());
    } catch {}
  }
}
let retryListenersOn = false;
/* True while the last relay was denied and the live password is still owed. */
let relayNeedsLivePw = false;
/** Whether the Status tab should ask for the live box's own admin password. */
export function relayNeedsPassword(): boolean {
  return relayNeedsLivePw;
}
/** Whether words are still owed to the live box (looping, owed password, or
    a pending carry saved by an earlier session). */
export function relayPending(): boolean {
  try {
    if (relayNeedsLivePw || relayRetryPayload) return true;
    return !!readRelayPending();
  } catch {
    return relayNeedsLivePw || !!relayRetryPayload;
  }
}
/* The live box's own admin password, typed once on the Status tab: kept in
   this browser only, posted only to the live origin itself over HTTPS, never
   anywhere else. The session stays first — this is only the second key. */
const LIVEPW_KEY = "wom.cms.livepw";
function savedLivePassword(base: string): string {
  try {
    const raw = localStorage.getItem(LIVEPW_KEY);
    if (!raw) return "";
    const o = JSON.parse(raw);
    if (!o || (o as any).base !== base || typeof (o as any).pw !== "string" || !(o as any).pw) return "";
    return (o as any).pw;
  } catch {
    return "";
  }
}
/** Forget the saved live password; the relay uses this console's session again. */
export function clearLivePassword(): void {
  try {
    localStorage.removeItem(LIVEPW_KEY);
  } catch {}
  try {
    if (relayNeedsLivePw) {
      relayNeedsLivePw = false;
      noteRelay("Live password cleared — the relay uses this console's session again.");
    } else {
      notify();
    }
  } catch {}
}
/** Carry the owed words to the live box right now (Status tab "Send now"). */
export function retryLiveNow(): Promise<boolean> {
  try {
    if (!relayRetryPayload) restorePersistedPayload();
    if (!relayRetryPayload) return Promise.resolve(false);
    ensureRetryLoop();
    return attemptRelayRetry().catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}
function ensureRetryLoop(): void {
  try {
    if (relayRetryTimer || !relayRetryPayload) return;
    relayRetryTimer = window.setInterval(() => {
      attemptRelayRetry()
        .then((done) => {
          if (done && relayRetryTimer) {
            window.clearInterval(relayRetryTimer);
            relayRetryTimer = 0;
          }
        })
        .catch(() => {});
    }, 4000);
  } catch {}
}
/** Type the live box's own admin password once: saved in this browser only,
    then the owed words send at once and future publishes relay by
    themselves. Returns whether the live box took the words. Never throws. */
export async function submitLivePassword(pw: string): Promise<{ ok: boolean; msg: string }> {
  try {
    const clean = String(pw || "");
    if (!clean) return { ok: false, msg: "Enter live password." };
    const base = await relayLiveBase().catch(() => "");
    if (!base) return { ok: false, msg: "No live address." };
    try {
      localStorage.setItem(LIVEPW_KEY, JSON.stringify({ base, pw: clean }));
    } catch {
      return { ok: false, msg: "Password not saved." };
    }
    relayNeedsLivePw = false;
    if (!relayRetryPayload) restorePersistedPayload();
    if (!relayRetryPayload) {
      noteRelay("Live password saved — your next publish sends to the live site at once.");
      return { ok: true, msg: "Live password saved." };
    }
    ensureRetryLoop();
    let done = false;
    try {
      done = await attemptRelayRetry();
    } catch {
      done = false;
    }
    if (done && !relayRetryPayload) {
      return { ok: true, msg: "Live site updated." };
    }
    return { ok: false, msg: relayStatus().msg || "Still owed to the live site — retrying in the background." };
  } catch {
    return { ok: false, msg: "Sending in background." };
  }
}
/* The owed words, durable across reloads (office request: one click lands
   everywhere even when the tab closes or the live box sleeps through the
   click). Oversize carries skip the bin and ride the loops; anything older
   than a day belongs to the loops and the rebuild. Never throws. */
const RELAY_PENDING_KEY = "wom.cms.relayPending";
function persistRelayPending(): void {
  try {
    if (!relayRetryPayload) {
      try {
        localStorage.removeItem(RELAY_PENDING_KEY);
      } catch {}
      return;
    }
    const raw = JSON.stringify({ ...relayRetryPayload, at: Date.now() });
    if (raw.length > 1200 * 1024) return;
    try {
      localStorage.setItem(RELAY_PENDING_KEY, raw);
    } catch {
      /* quota — memory only, the loops carry it */
    }
  } catch {}
}
function clearRelayPersist(): void {
  try {
    localStorage.removeItem(RELAY_PENDING_KEY);
  } catch {}
}
function readRelayPending(): { sections: Record<string, string | null>; changed: string[]; note: string; rev: number; deploy: string; at: number } | null {
  try {
    const raw = localStorage.getItem(RELAY_PENDING_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw);
    if (!o || typeof o !== "object") return null;
    if (!Array.isArray((o as any).changed) || typeof (o as any).sections !== "object" || !(o as any).sections) return null;
    const changed = ((o as any).changed as unknown[]).filter((id): id is string => typeof id === "string" && /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id));
    const sections: Record<string, string | null> = {};
    for (const id of changed) {
      const v = ((o as any).sections as Record<string, unknown>)[id];
      if (typeof v === "string" || v === null) sections[id] = v;
    }
    if (!Object.keys(sections).length) return null;
    return {
      sections,
      changed,
      note: typeof (o as any).note === "string" ? (o as any).note.slice(0, 160) : "",
      rev: typeof (o as any).rev === "number" ? (o as any).rev : 0,
      deploy: typeof (o as any).deploy === "string" ? (o as any).deploy : "",
      at: typeof (o as any).at === "number" ? (o as any).at : 0,
    };
  } catch {
    return null;
  }
}
/* Rebuild the owed carry from the store this copy holds now, so a resumed
   retry never pushes older words over a newer office publish. The saved
   words only fill ids this copy no longer holds. False when nothing is
   owed. Never throws. */
function restorePersistedPayload(): boolean {
  try {
    if (relayRetryPayload) return true;
    const saved = readRelayPending();
    if (!saved) return false;
    let sections: Record<string, string | null> = {};
    try {
      sections = buildRelaySections(overrides, saved.changed);
    } catch {
      sections = {};
    }
    if (!Object.keys(sections).length) {
      for (const id of saved.changed) {
        if (saved.sections[id] !== undefined) sections[id] = saved.sections[id];
      }
    }
    if (!Object.keys(sections).length) {
      clearRelayPersist();
      return false;
    }
    relayRetryPayload = { sections, changed: [...saved.changed], note: saved.note, rev, deploy: saved.deploy };
    persistRelayPending();
    return true;
  } catch {
    return !!relayRetryPayload;
  }
}
let relayResumeTried = false;
/* Pick up the owed carry after a reload or a fresh unlock (the retry used to
   die with the tab): the office words come first so the carry rebuilds from
   what this copy holds now, and a live box that published newer while this
   copy was shut keeps its words — the carry is dropped instead of
   regressing it. Never throws. */
export function resumeRelayRetry(): void {
  try {
    if (relayResumeTried || relayRetryPayload) return;
    const saved = readRelayPending();
    if (!saved) return;
    if (!saved.changed.length && !Object.keys(saved.sections).length) {
      clearRelayPersist();
      return;
    }
    if (saved.at > 0 && Date.now() - saved.at > 24 * 60 * 60 * 1000) {
      clearRelayPersist();
      return;
    }
    relayResumeTried = true;
    (async () => {
      try {
        await syncFromServer().catch(() => {});
      } catch {}
      try {
        const base = await relayLiveBase().catch(() => "");
        if (base) {
          const live = await fetchLiveContent(base).catch(() => null);
          const liveAt = live && typeof (live as any).at === "number" ? (live as any).at : 0;
          let mine = 0;
          try {
            mine = Number(JSON.parse(localStorage.getItem(PUBLISH_AT_KEY) || "0")) || 0;
          } catch {}
          if (liveAt > 0 && mine > 0 && liveAt > mine) {
            relayRetryPayload = null;
            clearRelayPersist();
            noteRelay("Live site published newer while this copy was shut — kept the live words.");
            return;
          }
        }
      } catch {}
      if (!restorePersistedPayload()) return;
      ensureRetryLoop();
      try {
        window.setTimeout(() => {
          attemptRelayRetry().catch(() => {});
        }, 1500);
      } catch {}
    })().catch(() => {});
  } catch {}
}
/* Local-only publishes have a snapshot + changed ids (not the wire sections):
   encode them for the live-relay retry. Never throws. */
function buildRelaySections(snapshot: Snapshot | null, changed: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  try {
    const snap = snapshot || {};
    for (const id of changed) {
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) continue;
      const v = (snap as any)[id];
      out[id] = v === undefined || v === null ? null : JSON.stringify(v);
    }
  } catch {}
  return out;
}

/** Send a patch in batches that stay well inside the server's CPU budget.
    `awaitRelay` is for explicit Publish clicks only: the click waits
    (bounded) for the live relay's word leg and reports whether live visitors
    got it — background sends (live pull, offline flush) never wait. */
/* Empty-stamp heal (one-publish-clears-all): an office publish from an
   unstamped copy (local/dev) stamps the live deploy it relays to — but when
   live is asleep at click time the stamp is empty ("") and fresh visitor
   devices can never match it by deploy id, so only the clicking browser lifts
   while every other browser keeps waiting. The heal retries the live deploy in
   the background and, once known, sends a bless-only patch to the office
   server so its publishDeploy names the build visitors run. Sleep-wakes then
   serve its release, not just its words. New deploys still wipe (a different
   deploy id never matches), the maintenance notice still holds until a publish,
   and fresh-clean-new staging is untouched — this only fills an empty stamp
   for the same update. */
let deployHealTimer = 0;
function scheduleDeployStampHeal(): void {
  try {
    if (deployHealTimer) return;
    const tick = async () => {
      try {
        if (!socket || status !== "online" || !authed) return;
        const liveDeploy = await deployStampForOfficePublish().catch(() => "");
        if (!liveDeploy) return;
        const res = await sendPatch({}, [], "Deploy stamp heal", true, false, liveDeploy).catch(() => null);
        if (res && (res as any).ok) {
          try {
            if (deployHealTimer) window.clearInterval(deployHealTimer);
          } catch {}
          deployHealTimer = 0;
        }
      } catch {}
    };
    try {
      deployHealTimer = window.setInterval(() => void tick(), 5000);
    } catch {
      return;
    }
    window.setTimeout(() => void tick(), 1000);
    try {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") void tick();
      });
      window.addEventListener("online", () => void tick());
    } catch {}
  } catch {}
}

async function sendPatch(
  sections: Record<string, string | null>,
  changed: string[],
  note: string,
  /* Bless the running update (note 293): true for a deliberate office action
     (publish, undo click, bless, offline flush) — the server's publish stamp
     moves to this code and waiting visitors are released. False for the
     automatic heal that puts words back on an emptied server: the words
     return but the notice stays until the office really publishes. */
  bless = true,
  awaitRelay = false,
  /* Durable deploy stamp override: an unstamped copy (local/dev) stamps the
     live deploy its relay blesses, so the office record — store, seed, origin
     push, rebuild bake — names the build visitors run. Sleep-wakes then serve
     its release, not just its words. Stamped copies ignore this (their own id
     always wins). */
  deployStamp?: string
): Promise<{ ok: boolean; error?: string; rev?: number; sent: string[]; failed?: string[]; relay?: "landed" | "missed" | "unneeded" }> {
  /* The durable stamp for this send. Stamped copies name their own deploy
     for both the server and the relay. Dev-boot copies (npm run dev) split
     them: the local server is blessed with this boot's own dev ID so fresh
     local visitors match it at once (a Publish clears the local maintenance
     notice), while the live relay carries the live deploy it blesses, never
     ours — live visitors release on their own build. Unstamped copies use the
     live stamp for both, else unstamped. */
  let durableDeploy = "";
  let relayDeploy = "";
  try {
    if (bless) {
      if (currentDeployId && deployFromMeta && !ownDeployIsDevBoot()) {
        durableDeploy = currentDeployId;
        relayDeploy = currentDeployId;
        /* One-click stale fix: same notes/code but a newer deploy id — stamp
           the FRESH id visitors run so one Publish clears every browser/device
           instead of blessing the old deploy and leaving the new one waiting
           for a second click. Real updates (newer notes/code) still reload. */
        try {
          if (isDeployOnlyStale()) {
            const fresh = getFreshDeployId();
            if (fresh) {
              durableDeploy = fresh;
              relayDeploy = fresh;
            }
          }
        } catch {}
      } else if (ownDeployIsDevBoot() && currentDeployId && deployFromMeta) {
        durableDeploy = currentDeployId;
        if (typeof deployStamp === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(deployStamp)) relayDeploy = deployStamp;
      } else if (typeof deployStamp === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(deployStamp)) {
        durableDeploy = deployStamp;
        relayDeploy = deployStamp;
      }
    }
  } catch {
    durableDeploy = "";
    relayDeploy = "";
  }
  const batches: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const id of changed) {
    const chars = sections[id] ? (sections[id] as string).length : 0;
    if (current.length && (size + chars > BATCH_CHARS || current.length >= BATCH_SECTIONS)) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(id);
    size += chars;
  }
  if (current.length) batches.push(current);
  /* No content changes still syncs the update number, so a Publish click
     while visitors wait lifts maintenance (note 249). */
  if (!batches.length) batches.push([]);

  const sent: string[] = [];
  let lastRev: number | undefined;
  for (let b = 0; b < batches.length; b++) {
    const ids = batches[b];
    const part: Record<string, string | null> = {};
    ids.forEach((id) => (part[id] = sections[id]));
    const raw = JSON.stringify({
      sections: part,
      note: note.slice(0, 160),
      by: editorName(),
      changed: ids,
      notes: bless ? BUILD_NOTES : 0,
      deploy: bless ? durableDeploy : "",
      /* The code this copy runs (publish reaches everywhere): the server
         stamps the word the publish was blessed from, so its answers attest
         on any backend — even one whose host never told it its own word. */
      code: bless ? runningCode : "",
      /* Only the first batch snapshots the superseded publish for the
         server-side ~15-minute undo (note 291) — later batches must not
         re-snapshot mid-publish. */
      first: b === 0,
      /* Every batch stores its sections, but only the last one records the
         history entry — otherwise one Publish shows up as several rows. */
      quiet: b < batches.length - 1,
    });
    let res: any;
    try {
      res = JSON.parse(await socket.rpc.publish(raw));
    } catch (err: any) {
      return { ok: false, error: err?.message || "error", sent, failed: ids };
    }
    if (!res?.ok) {
      /* A changed/retired password ends the session here too (note 297) —
         the held words stay; only an explicit office delete may clear
         last-published (note 300). A 15-minute-idle session ends the same
         way (note 433) — the next publish waits for a fresh sign-in. */
      if (res?.err === "unauthorized") clearSession();
      else if (res?.err === "idle-expired") clearSession("idle");
      return { ok: false, error: res?.err || "failed", sent, failed: ids };
    }
    lastRev = res.rev;
    ids.forEach((id) => {
      sent.push(id);
      const value = sections[id];
      if (value === null) delete overrides[id];
      else overrides[id] = JSON.parse(value);
    });
  }
  /* A landed publish is admin activity (note 433): it re-stamps the
     15-minute session, so an afternoon of publishing never signs out. */
  touchAdminActivity();
  if (bless) {
    markDeployPublished();
    /* One click lifts every deploy (not just this tab): stamp the publish
       clock so copies on other deploy ids release via the post-deploy witness
       instead of waiting for their own click — and carry the click across this
       tab's own stale reload. */
    try {
      notePublishAt(Date.now());
    } catch {}
    try {
      markJustPublished();
    } catch {}
    /* Empty-stamp heal: unstamped publishes with no live deploy yet (live
       asleep at click time) leave no durable deploy for fresh devices to
       match — heal it in the background once live answers. */
    try {
      if (!durableDeploy) scheduleDeployStampHeal();
    } catch {}
  }
  /* Publish-at-once convergence: this copy just published, so pull every
     other lane at once instead of waiting for its next tick — live's
     concurrent words, the feed mirror, the Tools numbers. Same guarded paths
     the minute loops take; best-effort, never throws. */
  if (bless) convergeNow();
  /* Every publish reflects everywhere: relay these same words straight to the
     live backend (office -> live in seconds, no feed or rebuild wait). The
     office publish above already succeeded. Explicit clicks await the word
     leg (bounded) and report it, so the toast can say whether live visitors
     got it or the loops are carrying it; background sends never wait. */
  let relay: "landed" | "missed" | "unneeded" = "unneeded";
  if (bless) {
    if (awaitRelay) {
      try {
        relay = await relayPublishWordsToLive(sections, changed, note, relayDeploy || durableDeploy, 2500);
      } catch {
        relay = "missed";
      }
      if (relay === "landed") {
        try {
          relayUploadsToLive(sections);
        } catch {}
      } else if (relay === "missed") {
        /* Live was unreachable (asleep, slow mobile): keep carrying these exact
           words there in the background so live visitors leave maintenance
           without needing another click. */
        try {
          scheduleRelayRetry(sections, changed, note, relayDeploy || durableDeploy);
        } catch {}
      }
    } else {
      try {
        relayInBackground(sections, changed, note, relayDeploy || durableDeploy);
      } catch {
        /* the loops carry the publish */
      }
    }
  }
  /* An explicit publish may have landed from a stale bundle: re-check the
     version at once so this tab reloads onto the new code promptly instead of
     sitting on maintenance until the next 30s poll. The just-published flag
     carries the click across that reload. */
  if (bless && awaitRelay) {
    try {
      checkStaleBuild().catch(() => {});
    } catch {}
  }
  return { ok: true, rev: lastRev, sent, relay };
}

/** Put the draft live. `content` is only for the publish that waited on a save. */
export async function publish(note: string, content?: Snapshot): Promise<PublishResult> {
  /* One-click publish (attached 422 behavior): the click itself always runs —
     no stale/sign-in refusal at the door. The dialog's pre-check still walks
     a stale tab onto the new build first, and the branches below silently
     re-log-in with the saved session; only a truly password-less tab reports
     unauthorized. Signed-out/offline clicks publish device-locally and the
     queue + relay carry the words to the other copy, so one click in live
     lands in local and one click in local lands in live. */
  if (!content && draft) {
    dropLapsedSlides(true);
    migrateTestimonies();
  }
  /* The upload fetch rides this click (no manual retry button): missing
     server files come home from this browser's cache, the live box or the
     mirror before the words go out. Runs alongside the fold/join waits below
     and is awaited before the send — bounded, so it never holds the click. */
  const healP: Promise<void> = healUploadsBeforePublish();
  if (content && Array.isArray(content.slides)) content.slides = purgeExpiredSlides(content.slides);
  if (content && Array.isArray(content.announcements)) content.announcements = purgeExpiredAnnouncements(content.announcements);
  if (draft && Array.isArray(draft.sermons)) stampSermonPublishTimes(draft.sermons);
  if (content && Array.isArray(content.sermons)) stampSermonPublishTimes(content.sermons);
  /* Publish folds live's newer words in first (note 309): sections the office
     did not touch take live's words, the office's own edits win. Never fails —
     anything unclear publishes exactly as before. */
  /* Durable deploy stamp (sleep-wake survival): an unstamped copy (local/dev)
     names the live deploy it relays to, so the office record — store, seed,
     origin push, rebuild bake — carries the build visitors run. Fetched
     alongside the fold so the click waits for no extra round trip; "" when
     stamped or unreachable (words still ride without the witness). */
  const officeStampP: Promise<string> = deployStampForOfficePublish().catch(() => "");
  /* Fast stamp: never hold the click for a slow live read (healed behind). */
  const fastStampP: Promise<string> = Promise.race([officeStampP, new Promise<string>((res) => window.setTimeout(() => res(""), 150))]);
  const foldP = foldLiveInto(content || draft, undefined, 300);
  const joinP: Promise<boolean> = joinBeforePublish().catch(() => false);
  const fold = await foldP;
  /* Disk whole before words move: the fetch above ran alongside the fold and
     lands here, so the send below — and the bake, push and relay behind it —
     carries real files. Bounded above; the loops backstop the rest. */
  try {
    await healP;
  } catch {}
  /* The transport arms the send (notes 390, 392, 394): without a play, pause,
     stop or stamped natural end newer than what is published, the on-air
     state stays out of the patch — a natural end stamps its own stop, which
     travels like a click, while the screen itself closes with no publish. */
  const snapshot = gateLiveSnapshot(fold.snapshot || applied);
  const { sections, changed } = buildPatch(snapshot);
  const officeStamp = await fastStampP.catch(() => "");

  if (!changed.length) {
    draft = null;
    /* A Publish click always counts everywhere (office request: the click
       must apply to the visitors website — live and local): even when this
       copy already holds the stamp, the server and the live box may not — a
       restart wiped the server's stamp, the live box blesses its own deploy
       — so a no-change Publish still blesses THIS deploy through the same
       bless-only sendPatch every other publish rides (server stamp,
       converge, live relay), instead of stopping at this browser with a
       success toast while visitors elsewhere keep waiting. Copies with no
       server anywhere keep the local bless below. */
    /* One click publishes to visitors: the join gets a few seconds first
       (see joinBeforePublish) before this copy settles for device-only. */
    if (!(await joinP)) {
      setPublishedNotes(BUILD_NOTES);
      blessRunningCode();
      /* An offline bless ends the clean stage on this copy too — the office
         published, so inbound words may stage again like any other publish.
         The stamp is cached with the words (note 306), so a host sleep
         afterwards changes nothing. */
      markDeployPublished();
      /* Device-only click still lifts every tab of this browser at once, and
         keeps carrying the words to live in the background. */
      try {
        notePublishAt(Date.now());
      } catch {}
      try {
        markJustPublished();
      } catch {}
      try {
        scheduleRelayRetry({}, [], note.slice(0, 160), officeStamp);
      } catch {}
      try {
        if (!officeStamp) scheduleDeployStampHeal();
      } catch {}
      try {
        checkStaleBuild().catch(() => {});
      } catch {}
      writeCache();
      notify();
      return { ok: true, local: true };
    }
    if (!authed) {
      const saved = sessionPassword();
      const res = saved ? await login(saved, true) : ({ ok: false as const });
      if (!res.ok) {
        /* A changed/retired password ends the session here (note 297) but
           keeps every held word, queue entry and stamp — only an explicit
           office delete may clear last-published (note 300). */
        if ((res as any).error === "denied") clearSession();
        return { ok: false, error: "unauthorized" };
      }
    }
    const bless = await sendPatch({}, [], note.slice(0, 160), true, true, officeStamp);
    if (!bless.ok) return { ok: false, error: bless.error };
    rev = bless.rev ?? rev + 1;
    setPublishedNotes(BUILD_NOTES);
    clearUnrecordedLive();
    writeCache();
    notify();
    return { ok: true, live: bless.relay !== "missed", relayMsg: relayStatus().msg };
  }

  /* One click publishes to visitors: the join gets a few seconds first
     (see joinBeforePublish) before this copy settles for device-only. */
  if (!(await joinP)) {
    // No server reachable: keep the site working locally and remember the
    // override set so it can be sent the moment the connection returns.
    // This still blesses the current update on this copy, so a local Publish
    // lifts maintenance here (note 250).
    rememberHistory();
    overrides = { ...overrides, ...pick(snapshot, changed) };
    applyOverrides(overrides);
    setPublishedNotes(BUILD_NOTES);
    writeCache();
    pending = clone(overrides);
    markDeployPublished();
    /* Device-only click still lifts every tab of this browser at once; the
       queued words flush to the office server on reconnect, and the live box
       is retried in the background meanwhile. */
    try {
      notePublishAt(Date.now());
    } catch {}
    try {
      markJustPublished();
    } catch {}
    try {
      scheduleRelayRetry(buildRelaySections(snapshot, changed), changed, note.slice(0, 160), officeStamp);
    } catch {}
    try {
      checkStaleBuild().catch(() => {});
    } catch {}
    writeJSON(PENDING_KEY, pending);
    localOnly = true;
    draft = null;
    dirty = {};
    editUndos = [];
    previewBase = null;
    previewing = false;
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch {}
    notify();
    return { ok: true, local: true };
  }

  const payloadNote = note.slice(0, 160);

  // If the socket reconnected but this connection has not been authenticated
  // yet, restore the tab's session first so a publish is not lost.
  if (!authed) {
    const saved = sessionPassword();
    const res = saved ? await login(saved, true) : { ok: false as const };
    if (!res.ok) {
      /* A changed/retired password ends the session here (note 297) but
         keeps every held word, queue entry and stamp — only an explicit
         office delete may clear last-published (note 300). */
      if ((res as any).error === "denied") clearSession();
      return { ok: false, error: "unauthorized" };
    }
  }

  rememberHistory();
  const result = await sendPatch(sections, changed, payloadNote, true, true, officeStamp);
  if (!result.ok) {
    if (result.sent.length) {
      // Part of the patch landed; keep the site consistent with what is stored.
      rev = result.rev ?? rev;
      applyOverrides(overrides, false);
      writeCache();
      notify();
    }
    return { ok: false, error: result.error };
  }

  rev = result.rev ?? rev + 1;
  updatedAt = Date.now();
  updatedBy = editorName();
  setPublishedNotes(BUILD_NOTES);
  clearUnrecordedLive();
  applyOverrides(overrides, false);
  writeCache();
  log = [{ rev, at: updatedAt, by: editorName(), role: myRole === "sub" ? "sub" : "main", note: payloadNote, changed }, ...log].slice(0, 20);
  draft = null;
  dirty = {};
  editUndos = [];
  previewBase = null;
  previewing = false;
  try {
    localStorage.removeItem(DRAFT_KEY);
  } catch {}
  notify();
  return { ok: true, live: result.relay !== "missed", relayMsg: relayStatus().msg };
}

export async function clearLog(): Promise<{ ok: boolean; error?: string }> {
  /* Sign-in first (office request): history clears only signed in. */
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    const res = JSON.parse(await socket.rpc.clearLog(""));
    if (!res?.ok) {
      if (res?.err === "unauthorized") clearSession();
      else if (res?.err === "idle-expired") clearSession("idle");
      return { ok: false, error: res?.err || "failed" };
    }
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
  log = [];
  rev = 0;
  updatedAt = 0;
  updatedBy = "";
  writeCache();
  notify();
  return { ok: true };
}

/* Delete one history row (main admin only). Content is untouched — only the
   record is forgotten. Server enforces the main-only rule. */
export async function deleteLogEntry(entry: LogEntry): Promise<{ ok: boolean; error?: string }> {
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  const at = Math.floor(Number((entry as any)?.at)) || 0;
  const revOf = Math.floor(Number((entry as any)?.rev)) || 0;
  if (!at) return { ok: false, error: "bad-entry" };
  try {
    const res = JSON.parse(await socket.rpc.deleteLogEntry(JSON.stringify({ at, rev: revOf })));
    if (!res?.ok) {
      if (res?.err === "unauthorized") clearSession();
      else if (res?.err === "idle-expired") clearSession("idle");
      return { ok: false, error: res?.err || "failed" };
    }
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
  log = log.filter((e) => !(Math.floor(Number(e.at)) === at && Math.floor(Number(e.rev)) === revOf));
  writeCache();
  notify();
  return { ok: true };
}

function pick(snap: Snapshot, ids: string[]): Snapshot {
  const out: Snapshot = {};
  for (const id of ids) out[id] = clone(snap[id]);
  return out;
}

/* ------------------------------------------------- saving the website itself */

/** One-click publish (office request): the CMS publish never waits on the
 * outer editor save. Content publish and site save are independent —
 * either Publish button alone puts the words live for every visitor. */
export function websiteIsUnsaved(): boolean {
  return false;
}

/** Ask the editor tab to save this generator. False when there is no editor. */
export function requestWebsiteSave(): boolean {
  try {
    if (window.parent === window) return false;
    window.parent.postMessage({ type: "saveKeyboardShortcut" }, "*");
    return true;
  } catch {
    return false;
  }
}

/** Hold a publish until the site is saved; the content travels with the plan. */
export function planPublishAfterSave(note: string) {
  writeJSON(AFTER_SAVE_KEY, {
    note: String(note || "").slice(0, 300),
    at: Date.now(),
    content: clone(draft || applied),
  });
}

export function plannedPublish(): { note: string; at: number; content?: Snapshot } | null {
  return readJSON<{ note: string; at: number; content?: Snapshot } | null>(AFTER_SAVE_KEY, null);
}

export function clearPlannedPublish() {
  try {
    localStorage.removeItem(AFTER_SAVE_KEY);
  } catch {}
}

/** Finish a publish that waited on a save; no-op unless a fresh plan exists. */
export async function finishPlannedPublish(): Promise<PublishResult | null> {
  const plan = plannedPublish();
  if (!plan) return null;
  if (Date.now() - (plan.at || 0) > AFTER_SAVE_MAX_AGE_MS) {
    clearPlannedPublish();
    return null;
  }
  /* Still unsaved (the save has not landed yet, or it was never allowed):
     keep the plan so the next reload can finish the job. */
  if (websiteIsUnsaved()) return null;
  /* Never stamp from a stale bundle — and keep the plan: it rides the reload
     in localStorage and finishes on the new build by itself. */
  if (await stopIfStale()) return { ok: false, error: "stale-reload" };
  clearPlannedPublish();
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  return await publish(plan.note || "", plan.content);
}

/** After the editor saved the website: send the content that was waiting. */
async function resumePlannedPublish() {
  if (!plannedPublish()) return;
  const res = await finishPlannedPublish().catch(() => null);
  if (!res) return;
  if (res.ok) {
    fireToast(
      res.local
        ? "Saved on this device."
        : "Saved. Now live.",
      res.local ? "info" : "success"
    );
  } else if (res.error === "unauthorized" || res.error === "idle-expired") {
    fireToast("Saved. Sign in again.", "info");
  } else if (res.error === "stale-reload") {
    /* The tab is reloading onto the new build (or waiting on it): the plan
       rides along in localStorage and finishes there by itself — stay quiet
       instead of reporting a failure. */
  } else {
    fireToast("Saved. Publish again.", "error");
  }
}

/** Send overrides that were published while the server was unreachable. */
export async function flushPending(): Promise<boolean> {
  if (!pending) return false;
  if (!socket || status !== "online" || !authed) return false;

  const ids: string[] = [];
  const sections: Record<string, string | null> = {};
  const seen: Record<string, true> = {};
  const consider = (id: string) => {
    if (seen[id]) return;
    seen[id] = true;
    const mine = pending ? pending[id] : undefined;
    if (JSON.stringify(mine) === JSON.stringify(overrides[id])) return;
    ids.push(id);
    sections[id] = mine === undefined ? null : JSON.stringify(mine);
  };
  Object.keys(pending).forEach(consider);
  Object.keys(overrides).forEach(consider);
  if (!ids.length) {
    pending = null;
    try {
      localStorage.removeItem(PENDING_KEY);
    } catch {}
    notify();
    return true;
  }

  const snapshot = pending;
  applyOverrides(snapshot);
  /* Durable stamp like any office publish: unstamped copies name the live
     deploy so the seed and rebuild bake carry the build visitors run. */
  const flushStamp = await deployStampForOfficePublish().catch(() => "");
  const res = await sendPatch(sections, ids, `Offline changes published (${ids.length} section${ids.length === 1 ? "" : "s"})`, true, false, flushStamp);
  if (!res.ok) return false;
  rev = res.rev ?? rev;
  /* An offline flush is a deliberate office publish (note 293): it blesses
     the running update like any other publish (note 300). */
  setPublishedNotes(BUILD_NOTES);
  blessRunningCode();
  pending = null;
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {}
  writeCache();
  applyOverrides(overrides);
  log = [{ rev, at: Date.now(), by: editorName(), role: myRole === "sub" ? "sub" : "main", note: "Offline changes published", changed: ids }, ...log].slice(0, 30);
  /* One click publishes to visitors: a device-only publish that finally lands
     says so out loud — otherwise the office never knows the visitors caught
     up. Only on a real send (the empty-queue clear above stays quiet). */
  fireToast("Back online. Changes live.", "success");
  notify();
  return true;
}

/** Roll the whole site back to the override set from the previous publish.
    The server keeps one previous publish for about 15 minutes (note 291), so
    an undo from any signed-in device takes back the same publish — the local
    per-browser entry is only the fallback while it is still fresh. */
export async function undoLastPublish(): Promise<PublishResult> {
  /* Never stamp from a stale bundle: reload onto the new build instead. */
  if (await stopIfStale()) return { ok: false, error: "stale-reload" };
  /* Sign-in first (office request): an undo stages the other way. */
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  pruneHistory();
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };

  /* Server window first: exact, any device. Peek only — Publish is the final
     push for every edit, fix, rollback and undo, so the superseded words
     stage into the shared draft here and ride the next Publish; the window
     stays unconsumed and nothing is logged yet. */
  if (socket && status === "online" && authed && undoCountdownSec() > 0) {
    try {
      const res = JSON.parse(await socket.rpc.undoPublish(JSON.stringify({ by: editorName(), deploy: currentDeployId || "", peek: true })));
      /* A changed/retired password ends the session here too (note 297) —
         the held words stay; only an explicit office delete may clear
         last-published (note 300). A 15-minute-idle session ends the same
         way (note 433). */
      if (res?.err === "unauthorized") clearSession();
      else if (res?.err === "idle-expired") clearSession("idle");
      if (res?.ok && res.sections && typeof res.sections === "object") {
        const staged = stageWordsIntoDraft(res.sections);
        if (!staged.length) return { ok: false, error: "empty" };
        return { ok: true, staged: true };
      }
      if (res?.err !== "expired") return { ok: false, error: res?.err || "failed" };
      undoUntilAt = 0;
    } catch (err: any) {
      return { ok: false, error: err?.message || "error" };
    }
  }

  /* Fallback: this browser's own memory of the previous publish — only while
     that memory is still inside the same ~15-minute window. Stages into the
     shared draft like the server path; Publish carries it. */
  const entry = history[0];
  if (!entry || Date.now() - entry.at > UNDO_MS) {
    if (entry) pruneHistory();
    return { ok: false, error: "nothing-to-undo" };
  }
  const stagedIds = stageWordsIntoDraft(entry.overrides || {});
  if (!stagedIds.length) return { ok: false, error: "empty" };
  history = history.slice(1);
  writeJSON(HISTORY_KEY, history);
  return { ok: true, staged: true };
}

/* Record a trashed upload in the shared history (after /__delete-file moved
   it to data/.trash/). The history row carries the 72h Roll back button. */
export async function noteFileDelete(name: string, trash: string): Promise<{ ok: boolean; error?: string }> {
  try {
    if (!socket || status !== "online") return { ok: false, error: "offline" };
    if (!authed) return { ok: false, error: authDenyReason() };
    const res = JSON.parse(await socket.rpc.noteFileDelete(JSON.stringify({ name, trash })));
    if (!res?.ok) return { ok: false, error: res?.err || "failed" };
    try {
      await syncFromServer();
    } catch {}
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

export type RollbackResult = { ok: boolean; error?: string; live?: boolean; relayMsg?: string; restored?: string; staged?: boolean };
/** Stage server-kept words into the shared draft (History rollback / undo).
    Publish stays the final push for every edit, fix, rollback and undo —
    nothing here touches the live site. Accepts raw stored section JSON
    (strings, as the server keeps them) or parsed values (local memory);
    unknown sections and unparsable values are skipped, never forced. */
function stageWordsIntoDraft(sections: Record<string, any>): string[] {
  const staged: string[] = [];
  const known: Record<string, boolean> = {};
  try {
    for (const def of SECTION_DEFS) known[def.id] = true;
  } catch {}
  for (const id of Object.keys(sections || {})) {
    if (!known[id]) continue;
    let value = (sections as any)[id];
    if (typeof value === "string") {
      try {
        value = JSON.parse(value);
      } catch {
        continue;
      }
    }
    if (value !== null && (value === undefined || typeof value !== "object")) continue;
    try {
      setSectionValue(id, clone(value));
      staged.push(id);
    } catch {}
  }
  return staged;
}
/** Copy trashed bytes home from the host and log the restore (History file
    rows). The bytes ride the next Publish — same final push as the words. */
async function restoreTrashedFiles(files: { name: string; trash: string }[]): Promise<RollbackResult> {
  const base = serverUrl();
  for (const f of files) {
    const nm = String(f?.name || "");
    const tr = String(f?.trash || "");
    if (!nm || !tr) return { ok: false, error: "failed" };
    const put = await fetch(`${base}/__restore-trash?conn=${encodeURIComponent(officeFileConn())}&trash=${encodeURIComponent(tr)}&name=${encodeURIComponent(nm)}`, { method: "POST" });
    if (put.status === 403) {
      clearSession();
      return { ok: false, error: "unauthorized" };
    }
    if (!put.ok) return { ok: false, error: put.status === 404 ? "expired" : "failed" };
    try {
      const back = await fetch(`${base}/data/uploads/${nm}`, { cache: "no-store" });
      if (back.ok) await cacheUploadBlob(nm, await back.blob());
    } catch {}
  }
  try {
    const names = files.map((f) => String(f.name)).slice(0, 3).join(", ") + (files.length > 3 ? "…" : "");
    await socket.rpc.noteActivity(JSON.stringify({ kind: "restore", note: `Restored ${names} to the office`.slice(0, 120) }));
  } catch {}
  await syncFromServer().catch(() => {});
  try {
    healMissingUploads().catch(() => {});
  } catch {}
  return { ok: true, restored: "files" };
}
/** Put back a deletion from the History panel (72h window, server-enforced).
    Replaced words stage into the shared draft — Publish is the final push
    for every edit, fix, rollback and undo; trashed files copy home from
    data/.trash/ and ride the next Publish too. Only admin records (no draft
    holds them) apply at once. */
export async function rollbackHistoryEntry(entry: LogEntry): Promise<RollbackResult> {
  if (!entry?.rb) return { ok: false, error: "unknown" };
  if (Date.now() - Math.floor(Number(entry.at)) > ROLLBACK_WINDOW_MS) return { ok: false, error: "expired" };
  if (await stopIfStale()) return { ok: false, error: "stale-reload" };
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  if ((!socket || status !== "online") && !(await ensureOnline())) return { ok: false, error: "offline" };
  try {
    /* Peek first: words stage as draft edits, files hand back their trash
       pointers. "immediate" means an admin record (sub-admin, invite) that
       no draft can hold — the direct call below applies it at once. */
    const peeked = JSON.parse(await socket.rpc.rollback(JSON.stringify({ id: entry.rb, by: editorName(), peek: true })));
    if (peeked?.ok && peeked.sections && typeof peeked.sections === "object") {
      const staged = stageWordsIntoDraft(peeked.sections);
      if (!staged.length) return { ok: false, error: "empty" };
      return { ok: true, staged: true };
    }
    if (peeked?.ok && peeked.files && Array.isArray(peeked.files) && peeked.files.length) {
      return restoreTrashedFiles(peeked.files);
    }
    if (peeked && !peeked.ok && peeked.err !== "immediate") {
      if (peeked.err === "unauthorized") clearSession();
      else if (peeked.err === "idle-expired") clearSession("idle");
      return { ok: false, error: peeked.err || "failed" };
    }
    const res = JSON.parse(await socket.rpc.rollback(JSON.stringify({ id: entry.rb, by: editorName() })));
    if (!res?.ok) {
      if (res?.err === "unauthorized") clearSession();
      else if (res?.err === "idle-expired") clearSession("idle");
      return { ok: false, error: res?.err || "failed" };
    }
    if (res.files && Array.isArray(res.files) && res.files.length) {
      return restoreTrashedFiles(res.files);
    }
    /* Admin records: the server already applied and logged them. */
    rev = typeof res.rev === "number" ? res.rev : rev;
    await syncFromServer().catch(() => {});
    try {
      healMissingUploads().catch(() => {});
    } catch {}
    return { ok: true, restored: typeof res.restored === "string" ? res.restored : "sections" };
  } catch (err: any) {
    return { ok: false, error: err?.message || "error" };
  }
}

/** Drop every stored override, so the site shows exactly the shipped content. */
export async function clearAllOverrides(): Promise<PublishResult> {
  /* Never stamp from a stale bundle: reload onto the new build instead. */
  if (await stopIfStale()) return { ok: false, error: "stale-reload" };
  /* Sign-in first (office request): restoring the defaults publishes too. */
  if (!(await requireSignedIn())) return { ok: false, error: authDenyReason() };
  const ids = Object.keys(overrides);
  if (!ids.length) return { ok: true };
  if (!socket || status !== "online") {
    rememberHistory();
    overrides = {};
    applyOverrides({}, false);
    /* A local restore still moves the copy onto this update (note 250). */
    setPublishedNotes(BUILD_NOTES);
    markDeployPublished();
    writeCache();
    localOnly = true;
    notify();
    return { ok: true, local: true };
  }
  const sections: Record<string, string | null> = {};
  ids.forEach((id) => (sections[id] = null));
  rememberHistory();
  const result = await sendPatch(sections, ids, "Restored the shipped defaults", true, true);
  if (!result.ok) return { ok: false, error: result.error };
  rev = result.rev ?? rev + 1;
  setPublishedNotes(BUILD_NOTES);
  overrides = {};
  applyOverrides({}, false);
  writeCache();
  notify();
  return { ok: true, live: result.relay !== "missed", relayMsg: relayStatus().msg };
}

/* ----------------------------------------------------------------- helpers */

export function timeAgo(ms: number): string {
  if (!ms) return "never";
  const diff = Date.now() - ms;
  if (diff < 45000) return "just now";
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  return fmtDate(ms);
}
