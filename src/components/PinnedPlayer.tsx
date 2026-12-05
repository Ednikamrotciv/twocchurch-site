/* InstantLivePlayer (kept under the old PinnedLivePlayer name so callers keep working).
 *
 * Simple rule: paste the link, Publish, visitors see it playing at once.
 * Direct YouTube iframe — no IFrame API load, no watchdog, no reconnect loop,
 * so there is never a stuck grey spinner and no Reload press is needed.
 * The picture starts muted at once (browser rule); the FIRST interaction
 * anywhere on the page — hover, touch, click, key, scroll — brings the sound
 * back with no button to hunt for.
 */

import React, { useMemo, useRef } from "react";
import { parseYoutubeId, EMBED_REFERRER_POLICY } from "../lib/embed";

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
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  /* No one-shot: an early gesture can fire before the frame is ready to hear
     it, so EVERY gesture retries (hover/click/tap anywhere) — discrete ones
     at once, drifts throttled — until the sound is on. Cheap postMessages. */
  const lastTryRef = useRef(0);
  const reportedRef = useRef("");

  const src = useMemo(() => {
    if (!id) return "";
    const p = new URLSearchParams({
      rel: "0",
      modestbranding: "1",
      playsinline: "1",
      autoplay: autoPlay ? "1" : "0",
      mute: "1",
      enablejsapi: "1",
    });
    return "https://www.youtube.com/embed/" + id + "?" + p.toString();
  }, [id, autoPlay]);

  /* Every gesture retries the unmute in place (no reload, no button). */
  React.useEffect(() => {
    if (!id) return;
    if (reportedRef.current !== id) {
      reportedRef.current = id;
      try { onPlaying?.(id); } catch {}
    }
    const attempt = (atOnce: boolean) => {
      try {
        if (!atOnce) {
          const now = Date.now();
          if (now - lastTryRef.current < 1500) return;
          lastTryRef.current = now;
        }
        const w = frameRef.current?.contentWindow;
        if (!w) return;
        w.postMessage(JSON.stringify({ event: "command", func: "unMute", args: [] }), "*");
        w.postMessage(JSON.stringify({ event: "command", func: "setVolume", args: [100] }), "*");
        w.postMessage(JSON.stringify({ event: "command", func: "playVideo", args: [] }), "*");
      } catch {}
    };
    /* Sound on for any gesture anywhere: hover, click, tap, touch, key. */
    const nowEvents: Array<keyof WindowEventMap> = [
      "pointerdown",
      "pointerup",
      "touchstart",
      "touchend",
      "touchcancel",
      "click",
      "dblclick",
      "keydown",
      "keyup",
      "mousedown",
      "mouseup",
      "focus",
      "contextmenu",
    ];
    const soonEvents: Array<keyof WindowEventMap> = [
      "touchmove",
      "wheel",
      "mouseover",
      "mouseenter",
      "mousemove",
      "scroll",
    ];
    const fireNow = () => attempt(true);
    const fireSoon = () => attempt(false);
    for (const ev of nowEvents) {
      try { window.addEventListener(ev, fireNow, { passive: true } as AddEventListenerOptions); } catch {}
    }
    for (const ev of soonEvents) {
      try { window.addEventListener(ev, fireSoon, { passive: true } as AddEventListenerOptions); } catch {}
    }
    return () => {
      for (const ev of nowEvents) {
        try { window.removeEventListener(ev, fireNow); } catch {}
      }
      for (const ev of soonEvents) {
        try { window.removeEventListener(ev, fireSoon); } catch {}
      }
    };
  }, [id, onPlaying]);

  if (!id) return null;

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        <iframe
          ref={frameRef}
          referrerPolicy={EMBED_REFERRER_POLICY}
          title={shown}
          src={src}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
        />
      </div>
    </div>
  );
}
