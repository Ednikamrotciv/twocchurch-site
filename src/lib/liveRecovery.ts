/* Controlled recovery engine for the pinned livestream.
 *
 * Rules (absolute):
 * - The selected video ID stays FIXED throughout the whole session. Recovery
 *   retries THE SAME id with exponential backoff; it never substitutes,
 *   discovers, or switches to another broadcast.
 * - Temporary failures (5, 153, watchdog, network, unverified) retry with
 *   backoff 1s/2s/4s/8s/16s (+jitter), capped at MAX_ATTEMPTS, preserving the
 *   existing player dimensions + page layout and showing a professional
 *   "Reconnecting…" indicator (never a stuck grey spinner).
 * - Permanent failures (2, 100, 101/150) stop at once with the real cause.
 * - A fallback is NEVER another auto-selected livestream: on exhaustion the
 *   player lands on an explicit error card for THE SAME id with its cause +
 *   a same-id "Watch on YouTube" escape. No silent id change, ever.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { describePlayerError, type PinnedPlayerError } from "./pinnedLive";

export const RECOVERY_DELAYS = [1000, 2000, 4000, 8000, 16000];
export const MAX_RECOVERY_ATTEMPTS = RECOVERY_DELAYS.length;

export type RecoveryPhase = "idle" | "connecting" | "reconnecting" | "failed";

export function nextDelay(attempt: number): number {
  const base = RECOVERY_DELAYS[Math.min(Math.max(0, attempt), RECOVERY_DELAYS.length - 1)] || 16000;
  const jitter = Math.floor(Math.random() * 500);
  return base + jitter;
}

/** Pure: should this error retry, and after how long (null = stop)? */
export function recoveryDecision(code: number | string, attempt: number): { retry: boolean; delay: number; permanent: boolean } {
  const err = describePlayerError(code);
  if (err.permanent) return { retry: false, delay: 0, permanent: true };
  if (attempt >= MAX_RECOVERY_ATTEMPTS) return { retry: false, delay: 0, permanent: false };
  return { retry: true, delay: nextDelay(attempt), permanent: false };
}

export function usePinnedRecovery(videoId: string) {
  const [phase, setPhase] = useState<RecoveryPhase>("idle");
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<PinnedPlayerError | null>(null);
  const [repairKey, setRepairKey] = useState(0);
  const timer = useRef(0);
  const attemptRef = useRef(0);
  const videoRef = useRef(videoId);
  videoRef.current = videoId;

  const clearTimer = () => {
    try {
      if (timer.current) window.clearTimeout(timer.current);
    } catch {}
    timer.current = 0;
  };

  useEffect(() => clearTimer, []);

  /* A NEW admin selection resets the whole session (only an explicit publish
     changes the id — this effect never invents one). */
  useEffect(() => {
    clearTimer();
    attemptRef.current = 0;
    setAttempt(0);
    setError(null);
    setPhase("idle");
  }, [videoId]);

  const reportPlaying = useCallback(() => {
    clearTimer();
    attemptRef.current = 0;
    setAttempt(0);
    setError(null);
    setPhase("idle");
  }, []);

  const reportError = useCallback(
    (code: number | string) => {
      const err = describePlayerError(code, videoRef.current);
      const at = attemptRef.current;
      if (err.permanent) {
        clearTimer();
        setError(err);
        setPhase("failed");
        return err;
      }
      if (at >= MAX_RECOVERY_ATTEMPTS) {
        clearTimer();
        setError(err);
        setPhase("failed");
        return err;
      }
      const delay = nextDelay(at);
      setError(err);
      setPhase(at === 0 ? "connecting" : "reconnecting");
      clearTimer();
      try {
        timer.current = window.setTimeout(() => {
          attemptRef.current = at + 1;
          setAttempt(at + 1);
          /* Same id, fresh mount (cache-busted address): the ONLY retry. */
          setRepairKey((k) => k + 1);
          setPhase("reconnecting");
        }, delay);
      } catch {}
      return err;
    },
    []
  );

  const retryNow = useCallback(() => {
    clearTimer();
    setRepairKey((k) => k + 1);
    setPhase("reconnecting");
  }, []);

  return { phase, attempt, error, repairKey, reportPlaying, reportError, retryNow, maxAttempts: MAX_RECOVERY_ATTEMPTS };
}

/* Singleton YouTube IFrame API loader: the API script loads ONCE per page,
 * never once per player, and concurrent players share the same promise. */
let ytApiPromise: Promise<any> | null = null;
export function loadYtApiOnce(): Promise<any> {
  try {
    const w = window as any;
    if (w.YT && w.YT.Player) return Promise.resolve(w.YT);
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve, reject) => {
      try {
        const done = () => {
          try {
            if (w.YT && w.YT.Player) resolve(w.YT);
            else reject(new Error("yt api missing"));
          } catch (e) {
            reject(e);
          }
        };
        if (typeof w.onYouTubeIframeAPIReady === "function") {
          const prev = w.onYouTubeIframeAPIReady;
          w.onYouTubeIframeAPIReady = () => {
            try {
              prev();
            } catch {}
            done();
          };
        } else {
          w.onYouTubeIframeAPIReady = done;
        }
        const tag = document.createElement("script");
        tag.src = "https://www.youtube.com/iframe_api";
        tag.async = true;
        tag.onerror = () => reject(new Error("yt api load failed"));
        document.head.appendChild(tag);
        window.setTimeout(() => {
          try {
            if (w.YT && w.YT.Player) resolve(w.YT);
          } catch {}
        }, 8000);
      } catch (e) {
        reject(e);
      }
    });
    ytApiPromise.catch(() => {
      ytApiPromise = null;
    });
    return ytApiPromise;
  } catch {
    return Promise.reject(new Error("yt api unavailable"));
  }
}
