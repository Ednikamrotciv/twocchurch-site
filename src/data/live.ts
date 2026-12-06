/* Live stream settings (all editable in the console): default platform, both addresses,
   and the three list numbers, clamped on read. Finished services file themselves. */

import type { VideoPlatform } from "../lib/embed";

/** What *Recent services* keeps unless the office says otherwise. */
export const RECENT_LIMIT = 6;
/** How long a finished service takes to reach *Previous sermons*, as shipped. */
export const TURNAROUND_HOURS = 5;
/** How many of the office's write-ups *Previous sermons* lists, as shipped. */
export const PAST_LIMIT = 20;
/** The most the office can ask a band to hold, and the least. */
const LIMIT_BOUNDS: [number, number] = [1, 24];
const PAST_BOUNDS: [number, number] = [1, 60];
const HOURS_BOUNDS: [number, number] = [1, 72];
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];

/** A number the office typed, kept inside `bounds`; blank or nonsense → `fallback`. */
function bounded(raw: unknown, fallback: number, bounds: [number, number]): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, bounds[0]), bounds[1]);
}

/** 6 → "six" — a page reads better with the word. Past twelve the digits speak. */
export function numberWord(n: number): string {
  return NUMBER_WORDS[n] || String(n);
}

/** How many finished services Recent services holds (console-set; oldest drops off). */
export function recentLimit(value?: unknown): number {
  return bounded(value === undefined ? LIVE.recentLimit : value, RECENT_LIMIT, LIMIT_BOUNDS);
}

/** How long the office says a write-up takes (Live stream → *Hours until it is written up*). */
export function sermonTurnaroundHours(value?: unknown): number {
  return bounded(value === undefined ? LIVE.turnaroundHours : value, TURNAROUND_HOURS, HOURS_BOUNDS);
}

/** How many write-ups Previous sermons lists, newest first (archive keeps everything). */
export function pastLimit(value?: unknown): number {
  return bounded(value === undefined ? LIVE.pastLimit : value, PAST_LIMIT, PAST_BOUNDS);
}

/** Video ids taken off Recent services; filtering happens where the list builds. */
export function hiddenReplays(): Set<string> {
  const list = Array.isArray(LIVE.hiddenReplays) ? LIVE.hiddenReplays : [];
  return new Set(list.map((id) => String(id || "").trim()).filter(Boolean));
}

/** A Ways-to-watch card; `platform` adds the Open button for that platform. */
export type WatchOption = { label: string; value: string; icon: string; platform?: VideoPlatform };

export const LIVE = {
  /** Which player opens first. The visitor can switch if both are set. */
  provider: "youtube" as VideoPlatform,
  /** Deprecated fallback (hidden from the drawer): older publishes stored the
      livestream link here. The main/guest fields take livestream links only (no @handles). */
  youtubeId: "",
  /** Main livestream link (video link only, never a @handle — handles are removed, not used).
      Empty unless the office pastes a livestream link. The church's hidden channel lives in
      Recent services (recentChannel below) so @twocorg auto-plays with nothing typed. */
  youtubeChannel: "",
  /** Hidden church channel for Recent services + auto-live (not a drawer field, never visible).
      Linked in the Recent services card but hidden — this is the @twocorg space. */
  recentChannel: "@twocorg",
  /** A temporary guest channel (note 380): a one-off livestream from another
      address. Empty unless the office sets it. It plays while IT is live,
      never reaches Recent services, and the site returns to youtubeChannel
      by itself when it ends. */
  /** Guest livestream link (video link only, never a @handle — handles are removed, not used). */
  externalYoutubeChannel: "",
  /** A public Facebook video / live-video link. */
  facebookUrl: "",
  /** Finished-service count; oldest drops off as new ones come off air. */
  recentLimit: RECENT_LIMIT,
  /** Write-up turnaround hours, as promised to the visitor. */
  turnaroundHours: TURNAROUND_HOURS,
  /** How many write-ups Previous sermons lists (oldest drops off; archive keeps all). */
  pastLimit: PAST_LIMIT,
  /** Headline while the stream is on air. */
  liveTitle: "Sunday Celebration — live",
  /** The office's on-air switch, set by the console buttons (not typed). */
  isLive: false,
  /** Start/Continue pressed at (ms); kept across Stop so Continue resumes. */
  liveSince: 0,
  /** Stop pressed at (ms); also silences the interrupted gathering's clock. */
  liveCut: 0,
  /** Who ended it: the office, or the stream itself. */
  liveEndedBy: "office" as "office" | "channel",
  /** Which video the office's Stop ended (note 440): the broadcast that was on
      air when Stop was pressed (else the pasted link, else ""). A later live
      video that is not this one is a new session, so a stale Stop can never
      trap the next service — the screen opens without anyone pressing Play. */
  stoppedVideoId: "",
  /** Last button press at (ms); endings before it never override the office. */
  liveCommandAt: 0,
  /** The guest slot's own on-air switch, set by the guest row's buttons only
      — never by the main row (note 404). */
  guestIsLive: false,
  /** Last guest-row press at (ms); the guest state travels only on it. */
  guestCommandAt: 0,
  /** Last Reload press at (ms), either row — the general fix. The visitor
      player remounts + rejoins sound on the published press; it travels only
      on a newer row press, like the on-air state. */
  liveReloadAt: 0,
  /** Verified live broadcast captured by the office at Play time (hidden, no drawer field):
      the actual YouTube video id + title playing now, so visitors open the real
      video with the real headline at once via the publish — no scrape wait, no reload. */
  liveVideoId: "",
  liveVideoTitle: "",
  liveVideoChannelId: "",
  liveVideoAt: 0,
  /** Same for the temporary guest slot. */
  guestVideoId: "",
  guestVideoTitle: "",
  guestVideoChannelId: "",
  guestVideoAt: 0,
  /** Deprecated pin fields (kept so older publishes still migrate). The live URL is `youtubeId` now. */
  pinnedVideoId: "",
  /** The URL the office pasted for the pin (display; videoId is what plays). */
  pinnedUrl: "",
  /** Livestream title where available (deprecated pin field). */
  pinnedTitle: "",
  /** When the pin was published (ms) + monotonic revision (newer wins). */
  pinnedAt: 0,
  pinnedRev: 0,
  pinnedBy: "",
  /** Accurate status bookkeeping (never "live" merely because the id exists). */
  pinnedStatus: "idle" as string,
  pinnedLastValidatedAt: 0,
  pinnedLastPlaybackAt: 0,
  pinnedLastError: "",
  pinnedRecovery: "idle" as string,
  /** Taken-off service ids; the channel keeps them, the site hides them. */
  hiddenReplays: [] as string[],
  /** The cards under "everywhere you already are". */
  watchOptions: [
    { label: "Live stream", value: "Plays here whenever our broadcast is active", icon: "live" },
    { label: "YouTube", value: "@twocorg", icon: "youtube", platform: "youtube" },
    { label: "Facebook", value: "/worldovercomers", icon: "facebook", platform: "facebook" },
    { label: "Sermon archive", value: "Every message since 2026", icon: "archive" },
  ] as WatchOption[],
};
