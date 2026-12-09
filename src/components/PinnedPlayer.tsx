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
    ytApiPromise = new Promise((resolve) => {
      try {
        const prev = w.onYouTubeIframeAPIReady;
        w.onYouTubeIframeAPIReady = () => {
          try { if (typeof prev === "function") prev(); } catch {}
          resolve(w.YT);
        };
        const tag = document.createElement("script");
        tag.src = "https://www.youtube.com/iframe_api";
        tag.async = true;
        try { (tag as any).onerror = () => resolve(null); } catch {}
        document.head.appendChild(tag);
        window.setTimeout(() => resolve(w.YT || null), 6000);
      } catch { resolve(null); }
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
     for want of a gesture — no poster, no spinner, no tap target, and errors
     were swallowed. Now the latest still + spinner paint at once, a blocked
     autoplay names its one-tap fix, and a failed frame offers a retry. */
  const [ready, setReady] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [failed, setFailed] = useState("");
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
    /* Late-API race: the blocked net below may fire before this player loads
       (slow script) — onReady then starts muted-motion itself. */
    let mutedFallback = false;
    setReady(false);
    setBlocked(false);
    setFailed("");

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
       black box. Normal loads settle far sooner. */
    const watchdog = window.setTimeout(() => {
      if (settled || cancelled) return;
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
        if (cancelled || !api || !api.Player || !hostRef.current) return;
        try {
          let apiOrigin = "";
          try {
            const w = window as any;
            apiOrigin = w && w.location && w.location.origin ? String(w.location.origin) : "";
          } catch {}
          player = new api.Player(hostRef.current, {
            videoId: id,
            playerVars: { autoplay: autoPlay ? 1 : 0, rel: 0, modestbranding: 1, playsinline: 1, ...(apiOrigin ? { origin: apiOrigin } : {}) },
            events: {
              onReady: (e: any) => {
                try { playerRef.current = e?.target || player; } catch { playerRef.current = player; }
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
                   that arrived muted keeps the tap target and the gesture
                   listeners (no fake unlock), and the next gesture unmutes it.
                   Pause -> Play (including taps inside the iframe, which never
                   reach window listeners) resumes WITH sound when audible.
                   Never calls play — only unmutes. */
                try {
                  if (Number(e && (e as any).data) === 1) {
                    let wasMuted = false;
                    try {
                      const t = (e?.target || player) as any;
                      wasMuted = typeof t?.isMuted === "function" ? !!t.isMuted() : false;
                    } catch {}
                    try { (e?.target || player)?.unMute?.(); } catch {}
                    try { (e?.target || player)?.setVolume?.(100); } catch {}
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
                    try { setReady(true); } catch {}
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
                const permanent = code === 100 || code === 101 || code === 150;
                try { setFailed(code === 100 ? "This video can't play here." : "Playback failed."); } catch {}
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
    try { setBlocked(false); } catch {}
    try { setAttempt((a) => a + 1); } catch {}
  };
  /* One tap hands the browser the gesture a blocked autoplay waited for —
     WITH sound from here. Unmute only: it never pauses, and it only presses
     play when the frame never started at all (cued) — an intentional pause
     stays paused. */
  const tapToPlay = () => {
    try {
      const p = playerRef.current;
      try { if (p && typeof p.unMute === "function") p.unMute(); } catch {}
      try { if (p && typeof p.setVolume === "function") p.setVolume(100); } catch {}
      try {
        if (p && typeof p.getPlayerState === "function" && typeof p.playVideo === "function") {
          const st = Number(p.getPlayerState());
          if (st === -1 || st === 5) { try { p.playVideo(); } catch {} }
        }
      } catch {}
      markSoundUnlocked();
      unlockedRef.current = true;
      setBlocked(false);
    } catch {}
  };

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        <div ref={hostRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} title={shown} />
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
        {blocked && !ready && !failed ? (
          <button
            type="button"
            onClick={tapToPlay}
            style={{ position: "absolute", left: "50%", bottom: 18, transform: "translateX(-50%)", zIndex: 3, display: "inline-flex", alignItems: "center", gap: 8, padding: "10px 18px", border: "1px solid rgba(227,183,92,0.65)", borderRadius: 999, background: "rgba(8,8,14,0.82)", color: "#f4e9d2", font: "inherit", fontWeight: 650, cursor: "pointer" }}
          >
            ▶ Tap for sound
          </button>
        ) : null}
        {failed ? (
          <div style={{ position: "absolute", inset: 0, zIndex: 3, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, background: "rgba(4,4,7,0.72)", color: "#f4e9d2", textAlign: "center", padding: 16 }}>
            <div style={{ fontWeight: 700 }}>{failed}</div>
            <button
              type="button"
              onClick={retry}
              style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "10px 18px", border: "1px solid rgba(227,183,92,0.65)", borderRadius: 999, background: "rgba(8,8,14,0.82)", color: "#f4e9d2", font: "inherit", fontWeight: 650, cursor: "pointer" }}
            >
              ↻ Try again
            </button>
            <a href={"https://www.youtube.com/watch?v=" + id} target="_blank" rel="noreferrer" style={{ color: "#e3b75c" }}>
              Watch on YouTube
            </a>
          </div>
        ) : null}
      </div>
    </div>
  );
}
