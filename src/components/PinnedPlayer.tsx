/* PinnedLivePlayer — plays ONLY the exact admin-selected video ID.
 *
 * Absolute rule enforced: this player takes ONE videoId prop and never
 * changes it by itself. No channel follow, no detection, no auto-substitute,
 * no recommended/next video. Recovery retries the SAME id (see
 * liveRecovery.ts). The YouTube IFrame API reports real error codes
 * (2/5/100/101/150/153) which map to real causes via describePlayerError.
 *
 * UX: preserves dimensions + layout (aspect-ratio frame always mounted),
 * responsive desktop/mobile, single player instance per selection, a
 * professional Reconnecting indicator while retrying, and an explicit error
 * card with the cause + same-id Watch-on-YouTube escape when permanent or
 * exhausted. Never a stuck grey spinner: every branch lands somewhere.
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { youtubeEmbed, EMBED_REFERRER_POLICY } from "../lib/embed";
import { pinnedWatchUrl } from "../lib/pinnedLive";
import { loadYtApiOnce, usePinnedRecovery } from "../lib/liveRecovery";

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
  const id = String(videoId || "").trim();
  const recovery = usePinnedRecovery(id);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<any>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const shown = String(title || "Live stream");
  const watchUrl = pinnedWatchUrl(id);

  const baseSrc = useMemo(() => youtubeEmbed(id, true), [id]);
  // Cache-busted only on recovery retry (same id, fresh load — never a new id).
  const src = useMemo(
    () => (recovery.repairKey > 0 && baseSrc ? baseSrc + (baseSrc.includes("?") ? "&" : "?") + "womretry=" + recovery.repairKey : baseSrc),
    [baseSrc, recovery.repairKey]
  );

  /* One player per selection: new admin id => full reset (the ONLY id change). */
  useEffect(() => {
    setConfirmed(false);
    setBlocked(false);
    try {
      playerRef.current = null;
    } catch {}
  }, [id]);

  /* Report playback upward for lastValidatedAt / lastPlaybackAt bookkeeping. */
  const markPlaying = () => {
    try {
      recovery.reportPlaying();
    } catch {}
    setConfirmed(true);
    setBlocked(false);
    try {
      onPlaying?.(id);
    } catch {}
  };
  const markError = (code: number | string) => {
    let err: any = null;
    try {
      err = recovery.reportError(code);
    } catch {}
    try {
      onErrorCause?.(err ? err.message : "Playback error (" + String(code) + ").", code, !!err?.permanent);
    } catch {}
  };

  /* API-driven frame with real error codes + PLAYING proof. */
  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let player: any = null;
    let settled = false;
    const host = hostRef.current;
    if (!host) return;
    setConfirmed(false);
    const fail = (code: number | string) => {
      if (settled || cancelled) return;
      settled = true;
      try {
        markError(code);
      } catch {}
    };
    const watchdog = window.setTimeout(() => fail("watchdog"), 12000);
    const blockedTimer = window.setTimeout(() => {
      if (settled || cancelled) return;
      try {
        const p = player;
        const st = p && typeof p.getPlayerState === "function" ? Number(p.getPlayerState()) : -99;
        if (st !== 0 && st !== 1) setBlocked(true);
      } catch {}
    }, 2500);
    loadYtApiOnce()
      .then((api) => {
        if (cancelled || !api || !api.Player) return;
        if (hostRef.current !== host) return;
        try {
          let origin = "";
          try {
            origin = window.location && window.location.origin ? String(window.location.origin) : "";
          } catch {
            origin = "";
          }
          player = new api.Player(host, {
            videoId: id,
            width: "100%",
            height: "100%",
            playerVars: { autoplay: autoPlay ? 1 : 0, rel: 0, modestbranding: 1, playsinline: 1, ...(origin ? { origin } : {}) },
            events: {
              onReady: (e: any) => {
                try {
                  const st = Number(e && e.target && typeof e.target.getPlayerState === "function" ? e.target.getPlayerState() : -99);
                  if (st === 1 && !cancelled) {
                    settled = true;
                    window.clearTimeout(watchdog);
                    window.clearTimeout(blockedTimer);
                    markPlaying();
                  }
                } catch {}
              },
              onStateChange: (e: any) => {
                try {
                  if (Number(e && e.data) === 1 && !cancelled) {
                    settled = true;
                    window.clearTimeout(watchdog);
                    window.clearTimeout(blockedTimer);
                    markPlaying();
                  }
                } catch {}
              },
              onError: (e: any) => {
                try {
                  fail(Number(e && e.data) || "unknown");
                } catch {
                  fail("unknown");
                }
              },
            },
          });
          playerRef.current = player;
        } catch {
          fail("network");
        }
      })
      .catch(() => fail("network"));
    /* First-gesture unblock: browsers hold audible autoplay without a gesture. */
    const resume = () => {
      try {
        const p: any = playerRef.current || player;
        if (p) {
          try {
            if (typeof p.unMute === "function") p.unMute();
          } catch {}
          try {
            if (typeof p.setVolume === "function") p.setVolume(100);
          } catch {}
          try {
            if (typeof p.playVideo === "function") p.playVideo();
          } catch {}
        }
      } catch {}
      setBlocked(false);
    };
    const onKey = () => resume();
    window.addEventListener("pointerdown", onKey);
    window.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      window.clearTimeout(watchdog);
      window.clearTimeout(blockedTimer);
      window.removeEventListener("pointerdown", onKey);
      window.removeEventListener("keydown", onKey);
      try {
        if (player && typeof player.destroy === "function") player.destroy();
      } catch {}
      playerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, recovery.repairKey]);

  if (!id) return null;

  const failed = recovery.phase === "failed";
  const reconnecting = !confirmed && !failed && (recovery.phase === "reconnecting" || recovery.phase === "connecting" || recovery.attempt > 0);
  const errMsg = recovery.error ? recovery.error.message : "";

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        {/* The API owns this div (single player). The plain iframe below is the
            no-API fallback (same id) when the API script itself is blocked. */}
        <div ref={hostRef} style={{ position: "absolute", inset: 0, visibility: confirmed || !poster ? "visible" : "hidden" }} />
        {!confirmed && !failed && poster ? (
          <img
            src={poster}
            alt=""
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
            onError={(e) => {
              try {
                (e.currentTarget as HTMLImageElement).style.display = "none";
              } catch {}
            }}
          />
        ) : null}
        {reconnecting ? (
          <div
            role="status"
            aria-live="polite"
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              gap: 8,
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(0,0,0,0.55)",
              color: "#fff",
              textAlign: "center",
              padding: 16,
            }}
          >
            <span className="live-dot" aria-hidden="true" style={{ width: 12, height: 12 }} />
            <b>Reconnecting to the selected livestream…</b>
            <span style={{ opacity: 0.85, fontSize: "0.9rem" }}>
              Keeping your place — retry {Math.min(recovery.attempt + 1, 5)} of 5 for this same video.
            </span>
            {errMsg ? <span style={{ opacity: 0.75, fontSize: "0.8rem", maxWidth: 520 }}>{errMsg}</span> : null}
          </div>
        ) : null}
        {failed ? (
          <div
            role="alert"
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(8,8,10,0.92)",
              color: "#f5efe0",
              textAlign: "center",
              padding: 20,
            }}
          >
            <b style={{ fontSize: "1.05rem" }}>This selected livestream can&apos;t play here</b>
            <span style={{ opacity: 0.9, fontSize: "0.9rem", maxWidth: 560 }}>{errMsg || "Playback failed."}</span>
            <span style={{ opacity: 0.7, fontSize: "0.8rem" }}>Video ID: {id} — no other stream was substituted.</span>
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap", justifyContent: "center" }}>
              <button
                type="button"
                onClick={() => recovery.retryNow()}
                style={{ padding: "8px 14px", borderRadius: 8, border: "1px solid #a33", background: "#7a1f1f", color: "#fff", cursor: "pointer" }}
              >
                Retry this same stream
              </button>
              {watchUrl ? (
                <a
                  href={watchUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ padding: "8px 14px", borderRadius: 8, border: "1px solid #555", background: "#222", color: "#fff", textDecoration: "none" }}
                >
                  Watch on YouTube
                </a>
              ) : null}
            </div>
          </div>
        ) : null}
        {/* No-API fallback frame (same id, hidden once API confirms). Kept to
            guarantee the selected stream becomes visible fast even when the
            API script is slow; the API player above is the error authority. */}
        {!confirmed && !failed && src ? (
          <iframe
            key={src}
            title={shown}
            src={src}
            style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0, opacity: poster ? 0 : 1, pointerEvents: "none" }}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerPolicy={EMBED_REFERRER_POLICY as any}
          />
        ) : null}
      </div>
      {blocked && !failed ? (
        <p className="muted" style={{ marginTop: 8 }}>
          Tap anywhere to start the sound — your browser held autoplay until your first tap.
        </p>
      ) : null}
    </div>
  );
}
