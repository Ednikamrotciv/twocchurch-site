/* Pinned livestream selection — the ABSOLUTE rule lives here.
 *
 * The website must NEVER automatically select, substitute, discover or play
 * another YouTube livestream the administrator did not explicitly select.
 * Only the YouTube video ID saved + approved in the CMS (published words)
 * may play. Everything else — channel detection, typed links, fallbacks,
 * recommended videos, restarted-stream ids, cached ids — is status
 * information ONLY and must never reach the player.
 *
 * Preservation: this file is ADDITIVE. It does not change any existing
 * behaviour when no pinned selection exists — the legacy channel-detection
 * path below keeps working exactly as before. When a pinned selection
 * exists in the PUBLISHED live section, it takes precedence exclusively.
 *
 * Persistence + survival:
 * - Published words (cms-server durable state + data/cms-state.bin + baked
 *   seed.json + feed mirror) are the source of truth. Draft words never play.
 * - Local caches (localStorage) are rev-gated: a cached config whose
 *   publishedRev is older than the current publishedRev is ignored, so a
 *   stale cache can never override a newer administrator selection, and a
 *   backend restart/sleep/wake/redeploy restores the latest published pin.
 * - Render Free (ephemeral disk) and Persistent Disk both work: state file
 *   when present, seed/feed bake otherwise. No code path wipes the pin.
 */

import { parseYoutubeId } from "./embed";

export type PinnedLiveStatus =
  | "idle"
  | "scheduled"
  | "starting"
  | "active"
  | "live"
  | "ended"
  | "unavailable"
  | "private"
  | "unverified"
  | "error";

export type PinnedPlayerError = {
  /** YouTube IFrame onError code (2/5/100/101/150/153) or "watchdog"/"network"/"verify". */
  code: number | string;
  message: string;
  /** The exact selected video ID that failed — recovery retries THIS id only. */
  videoId: string;
  at: number;
  /** True = retrying is pointless (embedding disabled, removed, invalid). */
  permanent: boolean;
};

export type PinnedRecoveryState = {
  state: "idle" | "connecting" | "reconnecting" | "failed";
  attempt: number;
  nextRetryAt: number;
  lastError: PinnedPlayerError | null;
};

export type PinnedLiveConfig = {
  /** The EXACT admin-selected 11-char YouTube video ID. Empty = no pin. */
  videoId: string;
  /** The URL the office pasted (kept for display; videoId is what plays). */
  url: string;
  /** Selected livestream title where available. */
  title: string;
  /** When the pin was published (ms). */
  publishedAt: number;
  /** Monotonic revision of the pin (Date.now() at publish). Newer wins. */
  publishedRev: number;
  /** Who published (office name, best-effort). */
  publishedBy: string;
  /** Last accurately-computed playback status (never "live" merely because the id exists). */
  status: PinnedLiveStatus;
  /** Last time the selection validated successfully. */
  lastValidatedAt: number;
  /** Last time the selection actually played. */
  lastPlaybackAt: number;
  /** Last playback error + cause. */
  lastError: PinnedPlayerError | null;
  /** Automatic recovery status. */
  recovery: PinnedRecoveryState;
};

/** localStorage key for the pin mirror (rev-gated, best-effort only). */
export const PINNED_KEY = "wom.pinnedLive.v1";

export function emptyPinned(): PinnedLiveConfig {
  return {
    videoId: "",
    url: "",
    title: "",
    publishedAt: 0,
    publishedRev: 0,
    publishedBy: "",
    status: "idle",
    lastValidatedAt: 0,
    lastPlaybackAt: 0,
    lastError: null,
    recovery: { state: "idle", attempt: 0, nextRetryAt: 0, lastError: null },
  };
}

/** Strict: only exact 11-char IDs count. Channel pages, handles, sentences never parse. */
export function extractPinnedId(input: string): string {
  return parseYoutubeId(input);
}

/** Canonical watch URL for a pinned id (display + Watch-on-YouTube escape, same id). */
export function pinnedWatchUrl(videoId: string): string {
  const id = parseYoutubeId(videoId);
  return id ? "https://www.youtube.com/watch?v=" + id : "";
}

/** Canonical embed URL is built by embed.ts youtubeEmbed() — never hand-rolled here. */

/* ------------------------------------------------ YouTube error codes ----
 * 2: invalid video ID or parameter. 5: HTML5 playback error.
 * 100: video unavailable / deleted / private. 101 + 150: embedding disabled.
 * 153: missing HTTP Referer (platform sends none — the player opts back in
 * via EMBED_REFERRER_POLICY in embed.ts; a 153 names the client, not the video).
 */
export function describePlayerError(code: number | string, videoId = ""): PinnedPlayerError {
  const id = parseYoutubeId(videoId);
  const at = Date.now();
  const n = typeof code === "string" ? code : Number(code);
  if (n === 2)
    return { code: 2, videoId: id, at, permanent: true, message: "Error 2: invalid video ID or player parameter. The saved selection cannot be opened — check the CMS link and publish a valid YouTube video ID." };
  if (n === 5)
    return { code: 5, videoId: id, at, permanent: false, message: "Error 5: HTML5 player error (temporary playback fault). Retrying the same selected stream." };
  if (n === 100)
    return { code: 100, videoId: id, at, permanent: true, message: "Error 100: video unavailable — deleted, private, or never existed. The selected stream cannot play; publish a different selection." };
  if (n === 101 || n === 150)
    return { code: 101, videoId: id, at, permanent: true, message: "Embedding disabled (101/150): the video owner disallows playback on other websites. Open it on YouTube, or publish a selection that allows embedding." };
  if (n === 153 || n === "153")
    return { code: 153, videoId: id, at, permanent: false, message: "Error 153: missing client identification (no Referer sent). Retrying with the identifying policy; if it persists the network is stripping the referrer." };
  if (n === "watchdog")
    return { code: "watchdog", videoId: id, at, permanent: false, message: "Player timed out without confirming playback (temporary). Retrying the same selected stream." };
  if (n === "network")
    return { code: "network", videoId: id, at, permanent: false, message: "Network failure while loading the selected stream (temporary). Retrying the same selected stream." };
  if (n === "verify")
    return { code: "verify", videoId: id, at, permanent: false, message: "The selected video could not be verified as playable (temporary check failure). Retrying the same selected stream." };
  return { code: typeof n === "number" && isFinite(n) ? n : "unknown", videoId: id, at, permanent: false, message: "Playback error (" + String(code) + ", temporary). Retrying the same selected stream." };
}

export function isPermanentPlayerError(code: number | string): boolean {
  return describePlayerError(code).permanent;
}

/* ------------------------------------------- published <-> config ----
 * The CMS live section carries the pin as plain optional fields (backward
 * compatible — older copies simply ignore them). Published words win; draft
 * words only preview inside /admin and never play publicly.
 */
export function readPinnedFromLiveSection(live: any): PinnedLiveConfig {
  const base = emptyPinned();
  try {
    if (!live || typeof live !== "object") return base;
    const g = live as any;
    // The office pastes the Livestream URL (youtubeId) and hits Publish — that URL
    // alone selects the stream. Older pinnedUrl/pinnedVideoId values migrate here.
    const videoId = extractPinnedId(String(g.pinnedVideoId || g.pinnedUrl || g.liveVideoId || g.youtubeId || ""));
    // Prefer the explicit pin when present; otherwise fall back to the
    // legacy stamped/typed id ONCE (migration read, never a substitute:
    // whatever id is here was admin-approved via Play/Publish or typed link).
    if (!videoId) return base;
    const rev = Math.floor(Number(g.pinnedRev) || Number(g.liveVideoAt) || Number(g.liveCommandAt) || 0);
    return {
      videoId,
      url: String(g.pinnedUrl || g.youtubeId || (videoId ? pinnedWatchUrl(videoId) : "")),
      title: String(g.pinnedTitle || g.liveVideoTitle || g.liveTitle || ""),
      publishedAt: Number(g.pinnedAt) || Number(g.liveVideoAt) || 0,
      publishedRev: rev > 0 ? rev : 0,
      publishedBy: String(g.pinnedBy || ""),
      status: "unverified",
      lastValidatedAt: Number(g.pinnedLastValidatedAt) || 0,
      lastPlaybackAt: Number(g.pinnedLastPlaybackAt) || 0,
      lastError: null,
      recovery: { state: "idle", attempt: 0, nextRetryAt: 0, lastError: null },
    };
  } catch {
    return base;
  }
}

/** Draft-only preview of what WOULD publish (admin drawer, never public). */
export function readPinnedDraft(liveDraft: any): PinnedLiveConfig {
  return readPinnedFromLiveSection(liveDraft);
}

/* ----------------------------------------------- rev-gated cache ----
 * A cached pin whose rev is older than the published pin is ignored, so an
 * old cache can never override a newer administrator selection after sleep,
 * restart, redeploy, or multi-device sync. Newer-or-equal wins.
 */
export function readCachedPinned(): PinnedLiveConfig | null {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (!p || typeof p !== "object" || !extractPinnedId(String(p.videoId || ""))) return null;
    return { ...emptyPinned(), ...p, videoId: extractPinnedId(String(p.videoId)) };
  } catch {
    return null;
  }
}

export function writeCachedPinned(cfg: PinnedLiveConfig): void {
  try {
    if (!cfg || !extractPinnedId(cfg.videoId)) return;
    localStorage.setItem(PINNED_KEY, JSON.stringify({ ...cfg, cachedAt: Date.now() }));
  } catch {
    /* best-effort only */
  }
}

/** True when incoming may replace current (newer-or-equal rev, or unrevved legacy). */
export function pinIsNewer(incoming: PinnedLiveConfig, current: PinnedLiveConfig): boolean {
  try {
    if (!incoming || !incoming.videoId) return false;
    if (!current || !current.videoId) return true;
    if (incoming.videoId !== current.videoId) {
      const ir = Number(incoming.publishedRev) || 0;
      const cr = Number(current.publishedRev) || 0;
      if (ir > 0 && cr > 0) return ir >= cr;
      // Unrevved legacy pins: a different id only wins when explicitly
      // published newer (caller passes published section ordering). Be
      // conservative: allow, the publish gate already ordered them.
      return true;
    }
    return (Number(incoming.publishedRev) || 0) >= (Number(current.publishedRev) || 0);
  } catch {
    return false;
  }
}

/* --------------------------------- effective selection (public) ----
 * Returns ONLY the pinned video ID from PUBLISHED words, else "". Callers
 * must treat "" as "nothing selected — show ended/waiting, never detect".
 */
export function effectivePinnedVideoId(publishedLive: any): string {
  return readPinnedFromLiveSection(publishedLive).videoId;
}

/** Never mark LIVE merely because the id exists — status comes from real verification. */
export function statusIsProvablyLive(status: PinnedLiveStatus): boolean {
  return status === "live" || status === "active";
}
