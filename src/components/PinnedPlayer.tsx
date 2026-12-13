/* InstantLivePlayer (kept under the old PinnedLivePlayer name so callers keep working).
 *
 * Simple rule: paste the link, Publish, visitors see it playing at once.
 * Sound rule (gestures unmute, never pause/play): the live opens immediately —
 * audible when the browser allows it, muted-motion when it does not — and any
 * gesture anywhere on the page (click, tap, touch, hover, key) unmutes it.
 * Gestures NEVER call play or pause: an intentional pause stays paused.
 * - The embed starts audible; when the browser blocks that, muted-motion
 *   starts instead so the picture moves at once, and the first gesture
 *   unmutes it WITH sound.
 * - Pause -> Play always resumes WITH sound: the YT player forces unMute +
 *   volume 100 on every audible PLAYING transition (covers play-button taps
 *   inside the iframe, which never bubble to the page).
 *
 * Retry rule (hung-frame fix): the frame's host div is keyed per attempt, so
 * a retry mounts a genuinely fresh frame — the previous player (whose API
 * node replaced the old div) can never trap the next attempt on a detached
 * node. A failed API load clears the cached promise so the retry loads the
 * script again instead of replaying a cached null forever.
 */

import React, { useRef, useState } from "react";
import { parseYoutubeId, youtubeThumb } from "../lib/embed";

const SOUND_KEY = "wom.soundUnlocked";

function markSoundUnlocked() {
  try { localStorage.setItem(SOUND_KEY, "1"); } catch {}
}

function soundWasUnlocked(): boolean {
  try { return localStorage.getItem(SOUND_KEY) === "1"; } catch { return false; }
}

let ytApiPromise: Promise<any> | null = null;
function loadYtPlayerApi(): Promise<any> {
  try {
    const w = window as any;
    if (w.YT && w.YT.Player) return Promise.resolve(w.YT);
    if (ytApiPromise) return ytApiPromise;
    const inner = new Promise<any>((resolve) => {
      try {
        const prev = w.onYouTubeIframeAPIReady;
        w.onYouTubeIframeAPIReady = () => {
          try { if (typeof prev === "function") prev(); } catch {}
          resolve(w.YT);
        };
        try {
          /* One script tag only (StrictMode double-mounts, fast retries): a
             tag already on its way is reused instead of appended again. */
          if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
            const tag = document.createElement("script");
            tag.src = "https://www.youtube.com/iframe_api";
            tag.async = true;
            try { (tag as any).onerror = () => resolve(null); } catch {}
            document.head.appendChild(tag);
          }
        } catch {
          resolve(null);
          return;
        }
        window.setTimeout(() => resolve(w.YT || null), 6000);
      } catch { resolve(null); }
    });
    /* A failed load must not stick: clear the cache so the visitor's retry
       (and any later mount) loads the script again instead of replaying a
       cached null after the network recovers or the blocker lifts. */
    ytApiPromise = inner.then((api) => {
      if (!api || !(api as any).Player) ytApiPromise = null;
      return api;
    });
    return ytApiPromise;
  } catch { return Promise.resolve(null); }
}

export function PinnedLivePlayer({
  videoId,
  title,
  poster,
  autoPlay = true,
  onPlaying,
  onErrorCause,
}: {
  videoId: string;
  title?: string;
  poster?: string;
  autoPlay?: boolean;
  onPlaying?: (videoId: string) => void;
  onErrorCause?: (message: string, code: number | string, permanent: boolean) => void;
}) {
  /* Cover/error/blocked states (immediate-play fix): the frame used to be a
     bare black box while the API loaded or the browser held audible autoplay
     for want of a gesture — no poster, no spinner, and errors were
     swallowed. Now the latest still + spinner paint at once, a blocked
     autoplay plays muted-motion until the first gesture anywhere unmutes it,
     and a failed frame offers a retry. */
  const [ready, setReady] = useState(false);
  /* Muted-motion fallback flag (write-only): a blocked audible autoplay
     plays muted-motion until the first gesture unmutes it — no button reads
     this, the picture + spinner simply keep showing meanwhile. */
  const [, setBlocked] = useState(false);
  const [failed, setFailed] = useState("");
  /* CUED-but-not-playing (an upcoming premiere / a live that has not started
     yet): a healthy signal, not a hang — the frame waits for the broadcast
     instead of failing, and PLAYING still lifts the cover when it starts. */
  const [waiting, setWaiting] = useState(false);
  /* Embedding disabled / removed (101/150/100): retrying the same embed can
     never work — the way out is Watch on YouTube, not another attempt. */
  const [deadLink, setDeadLink] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const still = String(poster || "").trim() || youtubeThumb(parseYoutubeId(String(videoId || "")));
  const id = parseYoutubeId(String(videoId || ""));
  const shown = String(title || "Live stream");
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<any>(null);
  const reportedRef = useRef("");
  const unlockedRef = useRef(false);

  /* Force audible on the player object — safe to call any time. */
  const forceAudible = () => {
    try {
      const p = playerRef.current;
      if (!p) return;
      try { if (typeof p.unMute === "function") p.unMute(); } catch {}
      try { if (typeof p.setVolume === "function") p.setVolume(100); } catch {}
    } catch {}
  };

  React.useEffect(() => {
    if (!id) return;
    if (reportedRef.current !== id) {
      reportedRef.current = id;
      try { onPlaying?.(id); } catch {}
    }
    let cancelled = false;
    let player: any = null;
    let settled = false;
    /* CUED seen (local): the video exists but has not started — the watchdog
       below waits instead of failing. */
    let cued = false;
    /* Late-API race: the blocked net below may fire before this player loads
       (slow script) — onReady then starts muted-motion itself. */
    let mutedFallback = false;
    const host = hostRef.current;
    setReady(false);
    setBlocked(false);
    setFailed("");
    setWaiting(false);
    setDeadLink(false);
    if (!host) {
      settled = true;
      try { setFailed("The live video is taking too long to start."); } catch {}
      try { onErrorCause?.("no-host", "no-host", false); } catch {}
      return;
    }

    /* PLAYING is the only proof the video is really there — shared by the
       ready-at-once check and the state handler below. */
    const markPlaying = (target: any) => {
      let wasMuted = false;
      try {
        wasMuted = typeof target?.isMuted === "function" ? !!target.isMuted() : false;
      } catch {}
      try { target?.unMute?.(); } catch {}
      try { target?.setVolume?.(100); } catch {}
      if (!wasMuted) {
        markSoundUnlocked();
        unlockedRef.current = true;
        detach();
        try { setBlocked(false); } catch {}
      }
      if (!settled) {
        settled = true;
        try { window.clearTimeout(watchdog); } catch {}
        try { window.clearTimeout(blockedTimer); } catch {}
      }
      try { setWaiting(false); } catch {}
      try { setReady(true); } catch {}
    };

    /* Gesture unlock (unmute only): any gesture anywhere unmutes. It NEVER
       calls play or pause — an intentional pause stays paused. After it fires
       (or sound was already unlocked) all window listeners are removed. */
    const gestureEvents = ["pointerdown", "touchstart", "click", "keydown", "mouseover"] as const;
    function detach() {
      for (const ev of gestureEvents) {
        try { window.removeEventListener(ev as any, unlockOnce as any); } catch {}
      }
    }
    function unlockOnce() {
      if (unlockedRef.current) return;
      unlockedRef.current = true;
      markSoundUnlocked();
      try { forceAudible(); } catch {}
      /* Unmute only — never play, never pause. Muted-motion (below) already
         keeps the picture moving; this only restores the sound. */
      detach();
    };
    /* Watchdog: a frame that reports neither PLAYING nor error within 12s is
       hung (blocked API, stalled load) — offer the retry instead of a silent
       black box. Normal loads settle far sooner. A CUED frame (broadcast not
       started yet) is not hung — it waits instead of failing. */
    const watchdog = window.setTimeout(() => {
      if (settled || cancelled) return;
      if (cued) {
        try { setWaiting(true); } catch {}
        try { onErrorCause?.("cued-waiting", "cued", false); } catch {}
        return;
      }
      settled = true;
      try { setFailed("The live video is taking too long to start."); } catch {}
      try { onErrorCause?.("watchdog", "watchdog", false); } catch {}
    }, 12_000);
    /* Autoplay-blocked net: a fresh visit has no gesture, so the browser may
       hold the audible autoplay — after 2.5s a non-playing, non-error player
       starts muted-motion at once (muted autoplay is always allowed) and the
       first gesture anywhere unmutes it — gestures never pause or play. */
    const blockedTimer = window.setTimeout(() => {
      if (settled || cancelled) return;
      try {
        const st = player && typeof player.getPlayerState === "function" ? Number(player.getPlayerState()) : -99;
        if (st !== 0) {
          mutedFallback = true;
          try { if (player && typeof player.mute === "function") player.mute(); } catch {}
          try { if (player && typeof player.playVideo === "function") player.playVideo(); } catch {}
          try { setBlocked(true); } catch {}
        }
      } catch {}
    }, 2500);
    loadYtPlayerApi()
      .then((api) => {
        if (cancelled) return;
        if (!api || !api.Player) {
          /* API still unavailable (blocked/offline): end the wait at once so
             the retry + Watch on YouTube appear without the full 12s. */
          if (!settled) {
            settled = true;
            try { window.clearTimeout(watchdog); } catch {}
            try { window.clearTimeout(blockedTimer); } catch {}
            try { setFailed("The live video is taking too long to start."); } catch {}
            try { onErrorCause?.("api-unavailable", "api", false); } catch {}
          }
          return;
        }
        /* A retry mounts a fresh host div (keyed below) — a stale callback
           from the previous attempt must never claim it. */
        if (hostRef.current !== host) return;
        try {
          let apiOrigin = "";
          try {
            const w = window as any;
            apiOrigin = w && w.location && w.location.origin ? String(w.location.origin) : "";
          } catch {}
          player = new api.Player(host, {
            videoId: id,
            playerVars: { autoplay: autoPlay ? 1 : 0, rel: 0, modestbranding: 1, playsinline: 1, ...(apiOrigin ? { origin: apiOrigin } : {}) },
            events: {
              onReady: (e: any) => {
                try { playerRef.current = e?.target || player; } catch { playerRef.current = player; }
                try {
                  const st = Number(e && e.target && typeof e.target.getPlayerState === "function" ? e.target.getPlayerState() : -99);
                  /* Ready-and-already-playing (cached/fast embeds): the only
                     proof counts at once. */
                  if (st === 1) {
                    markPlaying(e?.target || player);
                    return;
                  }
                  if (st === 5) {
                    cued = true;
                    try { setWaiting(true); } catch {}
                    return;
                  }
                } catch {}
                if (mutedFallback) {
                  /* Blocked before this player loaded: muted-motion at once. */
                  try { (e?.target || player)?.mute?.(); } catch {}
                  if (autoPlay) {
                    try { (e?.target || player)?.playVideo?.(); } catch {}
                  }
                } else {
                  /* Audible attempt first. */
                  try { forceAudible(); } catch {}
                  if (autoPlay) {
                    try { (e?.target || player)?.playVideo?.(); } catch {}
                    /* playVideo can re-mute on some browsers — force audible again. */
                    try { forceAudible(); } catch {}
                  }
                }
              },
              onStateChange: (e: any) => {
                /* PLAYING is the proof — muted-motion counts as motion, so the
                   cover lifts on it at once. Sound only when audible: a PLAYING
                   that arrived muted keeps the gesture listeners (no fake
                   unlock), and the next gesture unmutes it.
                   Pause -> Play (including taps inside the iframe, which never
                   reach window listeners) resumes WITH sound when audible.
                   Never calls play — only unmutes. */
                try {
                  const st = Number(e && (e as any).data);
                  if (st === 5) {
                    /* CUED: the video exists but has not started (upcoming
                       premiere / live not yet on air) — wait for it. */
                    cued = true;
                    try { setWaiting(true); } catch {}
                    return;
                  }
                  if (st === 1) {
                    markPlaying(e?.target || player);
                  }
                } catch {}
              },
              onError: (e: any) => {
                const code = Number(e && (e as any).data);
                if (!settled) {
                  settled = true;
                  try { window.clearTimeout(watchdog); } catch {}
                  try { window.clearTimeout(blockedTimer); } catch {}
                }
                const gone = code === 100;
                const blockedHere = code === 101 || code === 105 || code === 150;
                const permanent = gone || blockedHere;
                try { setWaiting(false); } catch {}
                try { setDeadLink(permanent); } catch {}
                try { setFailed(gone ? "This video can't play here." : blockedHere ? "The owner doesn't allow this video to play on other sites." : "Playback failed."); } catch {}
                try { onErrorCause?.("playback failure", code, permanent); } catch {}
              },
            },
          });
          try { playerRef.current = player; } catch {}
        } catch {}
      })
      .catch(() => {});

    /* If sound was already unlocked on a prior visit/page, no window gesture
       is needed at all — the PLAYING handler keeps every resume audible. Only
       attach the one-time unlock when we still need a first gesture. */
    if (!soundWasUnlocked() && !unlockedRef.current) {
      for (const ev of gestureEvents) {
        try { window.addEventListener(ev as any, unlockOnce, { once: true, passive: true } as AddEventListenerOptions); } catch {
          try { window.addEventListener(ev as any, unlockOnce); } catch {}
        }
      }
    } else {
      unlockedRef.current = true;
    }

    return () => {
      cancelled = true;
      detach();
      try { window.clearTimeout(watchdog); } catch {}
      try { window.clearTimeout(blockedTimer); } catch {}
      try { if (player && typeof player.destroy === "function") player.destroy(); } catch {}
      try { if (playerRef.current === player) playerRef.current = null; } catch {}
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, attempt]);

  if (!id) return null;

  const retry = () => {
    try { setFailed(""); } catch {}
    try { setWaiting(false); } catch {}
    try { setDeadLink(false); } catch {}
    try { setBlocked(false); } catch {}
    /* A new key mounts a fresh host div (see below), so this attempt can
       never inherit the previous player's replaced node. */
    try { setAttempt((a) => a + 1); } catch {}
  };
  /* No visible sound button: when the browser holds audible autoplay, the
     frame plays muted-motion and the first gesture anywhere on the page
     unmutes it (window listeners above) — never a tap target. */

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        {/* Fresh host per attempt (retry fix): YouTube replaces this div with
            its own frame, so reusing it across attempts mounts the next
            player on a detached node that never plays. */}
        <div key={id + "|" + attempt} ref={hostRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} title={shown} />
        {/* Latest still + spinner paint at once — the frame never sits black. */}
        {!ready && !failed && still ? (
          <img
            src={still}
            alt=""
            aria-hidden="true"
            loading="eager"
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", filter: "brightness(0.55)", pointerEvents: "none" }}
            onError={(e) => { try { e.currentTarget.style.display = "none"; } catch {} }}
          />
        ) : null}
        {!ready && !failed ? (
          <span
            aria-hidden="true"
            style={{ position: "absolute", inset: 0, margin: "auto", width: 44, height: 44, borderRadius: "50%", border: "3px solid rgba(255,255,255,0.25)", borderTopColor: "#e3b75c", animation: "player-reload-spin 0.9s linear infinite", pointerEvents: "none" }}
          />
        ) : null}
        {waiting && !ready && !failed ? (
          <div style={{ position: "absolute", left: 0, right: 0, bottom: 12, zIndex: 2, display: "flex", justifyContent: "center", pointerEvents: "none" }}>
            <span style={{ background: "rgba(4,4,7,0.72)", color: "#f4e9d2", borderRadius: 999, padding: "6px 14px", fontSize: 13, fontWeight: 600 }}>
              Waiting for the broadcast to start…
            </span>
          </div>
        ) : null}
        {failed ? (
          <div style={{ position: "absolute", inset: 0, zIndex: 3, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, background: "rgba(4,4,7,0.72)", color: "#f4e9d2", textAlign: "center", padding: 16 }}>
            <div style={{ fontWeight: 700 }}>{failed}</div>
            {!deadLink ? (
              <button
                type="button"
                onClick={retry}
                style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "10px 18px", border: "1px solid rgba(227,183,92,0.65)", borderRadius: 999, background: "rgba(8,8,14,0.82)", color: "#f4e9d2", font: "inherit", fontWeight: 650, cursor: "pointer" }}
              >
                ↻ Try again
              </button>
            ) : null}
            <a href={"https://www.youtube.com/watch?v=" + id} target="_blank" rel="noreferrer" style={{ color: "#e3b75c" }}>
              Watch on YouTube
            </a>
          </div>
        ) : null}
      </div>
    </div>
  );
}
