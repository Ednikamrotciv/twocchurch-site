/* InstantLivePlayer (kept under the old PinnedLivePlayer name so callers keep working).
 *
 * Simple rule: paste the link, Publish, visitors see it playing at once — ALWAYS WITH SOUND.
 * Sound-on rule:
 * - The embed never starts muted (no mute param). Every opening is audible.
 * - ONE gesture unlocks audible autoplay once and for all (first tap/click/key).
 *   After that no window gesture listeners remain — pause stays paused.
 * - Pause -> Play always resumes WITH sound: the YT player forces unMute +
 *   volume 100 on every PLAYING transition (covers play-button taps inside the
 *   iframe, which never bubble to the page), plus the <video> onPlay path.
 */

import React, { useRef } from "react";
import { parseYoutubeId } from "../lib/embed";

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
  void poster;
  void onErrorCause;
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

    /* ONE-TIME unlock: the first real user activation hands the browser its
       gesture so a blocked audible autoplay can start WITH sound. After it
       fires (or if sound was already unlocked in a prior visit) all window
       listeners are removed for good — gestures never force-play again, so an
       intentional pause stays paused. Pause -> Play resumes with sound via
       the PLAYING handler below, not via gestures. */
    const unlockOnce = () => {
      if (unlockedRef.current) return;
      unlockedRef.current = true;
      markSoundUnlocked();
      try { forceAudible(); } catch {}
      /* Only this first gesture may press play (to release a blocked audible
         autoplay). Later gestures never call play — see cleanup below. */
      try {
        const p = playerRef.current;
        if (p && typeof p.getPlayerState === "function") {
          const st = Number(p.getPlayerState());
          if (st !== 1 && st !== 3) {
            try { if (typeof p.playVideo === "function") p.playVideo(); } catch {}
          }
        } else if (p && typeof p.playVideo === "function" && autoPlay) {
          try { p.playVideo(); } catch {}
        }
      } catch {}
      detach();
    };
    const gestureEvents = ["pointerdown", "touchstart", "click", "keydown"] as const;
    const detach = () => {
      for (const ev of gestureEvents) {
        try { window.removeEventListener(ev as any, unlockOnce); } catch {}
      }
    };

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
                /* Always sound on from the first frame. */
                try { forceAudible(); } catch {}
                if (autoPlay) {
                  try { (e?.target || player)?.playVideo?.(); } catch {}
                  /* playVideo can re-mute on some browsers — force audible again. */
                  try { forceAudible(); } catch {}
                }
              },
              onStateChange: (e: any) => {
                /* Pause -> Play (including taps on the play button INSIDE the
                   iframe, which never reach window listeners) always resumes
                   WITH sound. Never calls play — only unmutes. */
                try {
                  if (Number(e && (e as any).data) === 1) {
                    try { (e?.target || player)?.unMute?.(); } catch {}
                    try { (e?.target || player)?.setVolume?.(100); } catch {}
                    markSoundUnlocked();
                    unlockedRef.current = true;
                    detach();
                  }
                } catch {}
              },
              onError: (e: any) => {
                try { onErrorCause?.("playback failure", Number(e && (e as any).data), false); } catch {}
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
      try { if (player && typeof player.destroy === "function") player.destroy(); } catch {}
      try { if (playerRef.current === player) playerRef.current = null; } catch {}
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!id) return null;

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        <div ref={hostRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} title={shown} />
      </div>
    </div>
  );
}
