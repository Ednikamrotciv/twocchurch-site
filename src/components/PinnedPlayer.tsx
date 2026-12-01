/* InstantLivePlayer (kept under the old PinnedLivePlayer name so callers keep working).
 *
 * Simple rule: paste the link, Publish, visitors see it playing at once.
 * Direct YouTube iframe — no IFrame API load, no watchdog, no reconnect loop,
 * so there is never a stuck grey spinner and no Reload press is needed.
 * Browsers hold AUDIBLE autoplay until the first tap, so the picture starts
 * muted at once and one tap anywhere brings the sound back.
 */

import React, { useMemo, useState } from "react";
import { parseYoutubeId } from "../lib/embed";
import { pinnedWatchUrl } from "../lib/pinnedLive";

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
  const id = parseYoutubeId(String(videoId || ""));
  const [soundOn, setSoundOn] = useState(false);
  const [reported, setReported] = useState(false);
  const shown = String(title || "Live stream");
  const watchUrl = pinnedWatchUrl(id);

  const src = useMemo(() => {
    if (!id) return "";
    const p = new URLSearchParams({
      rel: "0",
      modestbranding: "1",
      playsinline: "1",
      autoplay: autoPlay ? "1" : "0",
      mute: soundOn ? "0" : "1",
    });
    return "https://www.youtube.com/embed/" + id + "?" + p.toString();
  }, [id, soundOn, autoPlay]);

  React.useEffect(() => {
    setSoundOn(false);
    setReported(false);
  }, [id]);

  React.useEffect(() => {
    if (id && !reported) {
      setReported(true);
      try { onPlaying?.(id); } catch {}
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!id) return null;

  return (
    <div className="pinned-player" data-video={id} style={{ width: "100%" }}>
      <div
        className="pinned-player__frame"
        style={{ position: "relative", width: "100%", aspectRatio: "16 / 9", background: "#000", borderRadius: 12, overflow: "hidden" }}
      >
        <iframe
          key={src}
          title={shown}
          src={src}
          style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: 0 }}
          allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          allowFullScreen
        />
      </div>
      {!soundOn ? (
        <div style={{ marginTop: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <button
            type="button"
            onClick={() => setSoundOn(true)}
            style={{ padding: "8px 14px", borderRadius: 8, border: "1px solid #a33", background: "#7a1f1f", color: "#fff", cursor: "pointer" }}
          >
            Tap for sound
          </button>
          <span className="muted" style={{ fontSize: "0.85rem" }}>
            Playing now — your browser starts it muted until your first tap.
          </span>
        </div>
      ) : null}
      {poster ? null : null}
      {watchUrl ? (
        <p className="muted" style={{ marginTop: 6, fontSize: "0.8rem" }}>
          <a href={watchUrl} target="_blank" rel="noreferrer">Open on YouTube</a>
        </p>
      ) : null}
    </div>
  );
}
