/* LivestreamConfig — the reliable livestream configuration card for /admin/watch-live.
 *
 * Shows the PUBLISHED pin (what the public site plays) plus the DRAFT pin
 * (what the office is editing), and implements the required workflow:
 * paste URL -> extract + validate exact ID -> preview THAT exact video ->
 * Test playback -> embedding check -> explicit Save/Publish. Never silently
 * replaces a working pin with an invalid selection; the published pin stands
 * until the office explicitly publishes the new one.
 *
 * Preservation: rendered INSIDE the existing Live stream drawer (see
 * editor.tsx integration) without removing any existing field, button, or
 * transport. All writes go through cms.setSectionValue("live", ...) like
 * every other drawer edit, so Publish/Undo/Discard behave identically.
 */

import React, { useEffect, useMemo, useState } from "react";
import { LIVE } from "../data/live";
import { parseYoutubeId } from "../lib/embed";
import { verifyYoutubeId } from "../lib/livestatus";
import { pinnedWatchUrl, readPinnedFromLiveSection } from "../lib/pinnedLive";
import * as cms from "../lib/cms";
import { useCmsTick } from "../components/editor";
import { Btn, Icon } from "../components/ui";
import { PinnedLivePlayer } from "./PinnedPlayer";

function fmtTime(ms: number): string {
  try {
    if (!ms) return "—";
    return new Date(ms).toLocaleString();
  } catch {
    return "—";
  }
}

export function LivestreamConfig() {
  useCmsTick();
  const draftLive: any = (cms.getDraft() as any)?.live || {};
  const publishedLive: any = (() => {
    try {
      return (cms as any).publishedSection ? (cms as any).publishedSection("live") : LIVE;
    } catch {
      return LIVE;
    }
  })();

  const published = useMemo(() => readPinnedFromLiveSection(publishedLive), [JSON.stringify(publishedLive)]);
  const draftPin = useMemo(() => readPinnedFromLiveSection(draftLive), [JSON.stringify(draftLive)]);

  const [input, setInput] = useState<string>(String(draftLive?.pinnedUrl || draftLive?.youtubeId || ""));
  const [candidate, setCandidate] = useState<string>("");
  const [checking, setChecking] = useState(false);
  const [verdict, setVerdict] = useState<boolean | null>(null);
  const [tested, setTested] = useState(false);
  const [note, setNote] = useState<string>("");

  useEffect(() => {
    setInput(String(draftLive?.pinnedUrl || draftLive?.youtubeId || ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftLive?.pinnedUrl, draftLive?.youtubeId]);

  const candidateId = parseYoutubeId(candidate || input);
  const publishedId = published.videoId;
  const draftId = draftPin.videoId;

  const applyCandidate = () => {
    const id = parseYoutubeId(input);
    if (!id) {
      setNote("That did not look like a YouTube video link or ID — nothing was changed. The published stream stands.");
      setCandidate("");
      setVerdict(null);
      setTested(false);
      return;
    }
    setCandidate(input);
    setTested(false);
    setNote("");
    setChecking(true);
    setVerdict(null);
    verifyYoutubeId(id)
      .then((v) => {
        setVerdict(v);
        try {
          const latest = (cms.getDraft() as any)?.live || {};
          if (v === true) cms.setSectionValue("live", { ...latest, pinnedLastValidatedAt: Date.now(), pinnedStatus: "unverified", pinnedLastError: "" });
          else if (v === false) cms.setSectionValue("live", { ...latest, pinnedLastError: "Error: YouTube says this video is unavailable (removed/private/bad ID).", pinnedStatus: "unavailable" });
        } catch {}
      })
      .catch(() => setVerdict(null))
      .finally(() => setChecking(false));
  };

  const saveDraft = () => {
    const id = parseYoutubeId(candidate || input);
    if (!id) {
      setNote("Nothing saved — paste a valid YouTube link first. The published stream stands.");
      return;
    }
    if (verdict === false) {
      setNote("Not saved — YouTube says this video is unavailable (removed/private/bad ID). The published stream stands. Publish a different selection.");
      return;
    }
    try {
      const latest = (cms.getDraft() as any)?.live || {};
      cms.setSectionValue("live", {
        ...latest,
        pinnedVideoId: id,
        pinnedUrl: String(candidate || input).trim(),
        pinnedTitle: String(latest?.pinnedTitle || latest?.liveTitle || ""),
        pinnedAt: Date.now(),
        pinnedRev: Date.now(),
        pinnedBy: (() => {
          try {
            return (cms as any).editorName ? (cms as any).editorName() : "";
          } catch {
            return "";
          }
        })(),
        // Keep the legacy typed field in sync so older readers show the same pick.
        youtubeId: String(candidate || input).trim(),
      });
      setNote("Saved to your draft — press Publish to put this exact stream live. Until then the published stream stands.");
    } catch (e) {
      setNote("Could not save the draft — nothing was changed.");
    }
  };

  const lastError: string = (() => {
    try {
      const d: any = draftLive;
      return String(d?.pinnedLastError || "");
    } catch {
      return "";
    }
  })();

  return (
    <div className="admin__livepin" style={{ border: "1px solid rgba(255,255,255,0.12)", borderRadius: 12, padding: 12, marginBottom: 12 }}>
      <h4 style={{ margin: "0 0 4px", display: "flex", alignItems: "center", gap: 8 }}>
        <Icon name="live" size={15} /> Selected livestream (exact)
      </h4>
      <p className="muted" style={{ margin: "0 0 10px" }}>
        The public site plays ONLY this exact video ID. Nothing auto-selects another stream. Paste a new link, preview it, then Publish.
      </p>

      <div style={{ display: "grid", gap: 6, fontSize: "0.88rem", marginBottom: 10 }}>
        <div>
          <b>Published (public plays this): </b>
          {publishedId ? (
            <span>
              <code>{publishedId}</code> · {published.title || "—"} · <a href={pinnedWatchUrl(publishedId)} target="_blank" rel="noreferrer">open</a>
            </span>
          ) : (
            <span>— nothing pinned yet (site shows ended/waiting, never an auto stream)</span>
          )}
        </div>
        <div>
          <b>Draft (your edit): </b>
          {draftId ? (
            <span>
              <code>{draftId}</code>
              {publishedId && draftId !== publishedId ? <span> — unpublished change (Publish to switch)</span> : null}
            </span>
          ) : (
            <span>—</span>
          )}
        </div>
        <div>
          <b>Status: </b>
          <span>{String((publishedLive as any)?.pinnedStatus || "—")}</span>
          {" · "}<b>Last validated: </b><span>{fmtTime(Number((publishedLive as any)?.pinnedLastValidatedAt) || 0)}</span>
          {" · "}<b>Last playback: </b><span>{fmtTime(Number((publishedLive as any)?.pinnedLastPlaybackAt) || 0)}</span>
        </div>
        <div>
          <b>Last error: </b>
          <span>{String((publishedLive as any)?.pinnedLastError || lastError || "—")}</span>
          {" · "}<b>Recovery: </b>
          <span>{String((publishedLive as any)?.pinnedRecovery || "idle")}</span>
        </div>
      </div>

      <label style={{ display: "grid", gap: 6 }}>
        <span>
          <b>YouTube link or video ID</b>
        </span>
        <input
          value={input}
          onChange={(e) => {
            setInput(e.target.value);
            setCandidate("");
            setVerdict(null);
            setTested(false);
            setNote("");
          }}
          placeholder="https://www.youtube.com/watch?v=…"
          inputMode="url"
          style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: "1px solid rgba(255,255,255,0.2)", background: "rgba(0,0,0,0.4)", color: "inherit" }}
        />
      </label>

      <div className="btn-row" style={{ marginTop: 8 }}>
        <Btn size="sm" variant="gold" icon="search" onClick={applyCandidate}>
          Validate + preview
        </Btn>
        <Btn
          size="sm"
          variant="ghost"
          icon="check"
          onClick={saveDraft}
        >
          Save this exact stream (draft)
        </Btn>
      </div>

      {checking ? <p className="muted">Checking that exact video with YouTube…</p> : null}
      {!checking && candidateId ? (
        <p className="muted">
          Extracted video ID: <code>{candidateId}</code> · Embedding check:{" "}
          {verdict === true ? "plays (verified)" : verdict === false ? "UNAVAILABLE — will not save over a working stream" : "unknown (offline/check down — preview below still proves it)"}
        </p>
      ) : null}
      {note ? <p className="muted">{note}</p> : null}

      {candidateId ? (
        <div style={{ marginTop: 8 }}>
          <p className="muted" style={{ margin: "0 0 6px" }}>
            Preview — this exact video only (<code>{candidateId}</code>):
          </p>
          <PinnedLivePlayer
            videoId={candidateId}
            title={published.title || "Preview"}
            onPlaying={() => {
              setTested(true);
              try {
                const latest = (cms.getDraft() as any)?.live || {};
                cms.setSectionValue("live", { ...latest, pinnedLastPlaybackAt: Date.now(), pinnedLastValidatedAt: Date.now(), pinnedStatus: "active", pinnedLastError: "" });
              } catch {}
            }}
            onErrorCause={(msg, code, permanent) => {
              try {
                const latest = (cms.getDraft() as any)?.live || {};
                cms.setSectionValue("live", {
                  ...latest,
                  pinnedLastError: String(msg || ("Playback error (" + String(code) + ")")).slice(0, 300),
                  pinnedStatus: permanent ? "unavailable" : "error",
                  pinnedRecovery: permanent ? "failed" : "reconnecting",
                });
              } catch {}
            }}
          />
          <p className="muted">{tested ? "Test playback confirmed — this exact video plays here." : "Press play in the preview to confirm test playback before publishing."}</p>
        </div>
      ) : null}
    </div>
  );
}
