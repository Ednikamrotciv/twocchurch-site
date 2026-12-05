/* Announcement slides: office pictures composed into designed slides, colours sampled from each one (note 122).
   One frame for all; 3D stage with a flat fallback. */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Swiper from "swiper";
import { Autoplay, EffectCreative } from "swiper/modules";
import { motion } from "framer-motion";
import { Link, isPathMode, refreshRoute } from "../lib/router";
import { Icon } from "./ui";
import { photoOr } from "../data/photos";
import { useCachedUploadUrl, useFeedUploadUrl, useFeedUploadUrls } from "../lib/uploadCache";
import { useUploadPreviewUrl } from "../lib/uploadCache";
import { localUploadFallback } from "../lib/uploadCache";
import { useCmsVersion } from "../lib/cms";
import { ct } from "../data/copy";
import { tx } from "../lib/i18n";
import { loadSlidePalette, paletteFor, type SlidePalette } from "../lib/palette";
import { SLIDE_FRAME, framedImageSync, framedImageUrl, frameLoadedPicture } from "../lib/slideFrame";
import { SLIDES, SLIDE_DESIGNS, slideDesigns, visibleSlides, slideDesignName, isSlideVideoUrl, type AnnouncementSlide, type SlideDesign } from "../data/slides";
import { useWebGLAvailable, SafeStage } from "./stageassist";
import type { CuboidApi } from "./slides3d";

const CuboidSpace3D = React.lazy(() => import("./slides3d").then((m) => ({ default: m.CuboidSpace3D })));

/** How long a slide shows before the space moves to the next one on its own. */
const ADVANCE_MS = 15000;

/** How small the auto-fit will take a poster's words before it gives up. */
const FIT_FLOOR = 0.6;

/** Everything a design centres its words on, and the block those words sit in. */
const TEXT_SELECTOR = ".aslide__headline, .aslide__line, .aslide__action, .aslide__tag, .aslide__orn, .aslide__star, .aslide__diamond, .aslide__num";

/* --------------------------------------------- desktop page-zoom tracking */

/** The zoom factor the tracker publishes on <html> (1 at load). */
function readPageZoom(): number {
  try {
    const raw = window.getComputedStyle(document.documentElement).getPropertyValue("--page-zoom");
    const z = parseFloat(raw);
    if (isFinite(z) && z > 0) return Math.min(3, Math.max(0.5, z));
  } catch {}
  return 1;
}

/** Desktop browser zoom (Ctrl + / Ctrl -) changes devicePixelRatio: a
    full-bleed vw box stays the same physical size while the rest of the page
    grows, so the announcement box looks zoom-immune. This publishes the zoom
    factor as --page-zoom on <html> (1 at load); the desktop box height
    (pages.css) and the slide auto-fit below read it back. */
function usePageZoomVar() {
  useEffect(() => {
    let base = 1;
    try {
      base = window.devicePixelRatio || 1;
    } catch {
      base = 1;
    }
    if (!(base > 0)) base = 1;
    function apply() {
      let cur = 1;
      try {
        cur = window.devicePixelRatio || 1;
      } catch {
        cur = 1;
      }
      const z = base > 0 ? cur / base : 1;
      try {
        document.documentElement.style.setProperty("--page-zoom", String(Math.min(3, Math.max(0.5, z))));
      } catch {}
    }
    function onDpr() {
      apply();
      rearm();
    }
    let mq: MediaQueryList | null = null;
    function rearm() {
      try {
        const dpr = window.devicePixelRatio || 1;
        if (mq) {
          try {
            mq.removeEventListener("change", onDpr);
          } catch {
            try {
              (mq as any).removeListener(onDpr);
            } catch {}
          }
        }
        mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
        try {
          mq.addEventListener("change", onDpr);
        } catch {
          try {
            (mq as any).addListener(onDpr);
          } catch {}
        }
      } catch {}
    }
    apply();
    rearm();
    window.addEventListener("resize", apply);
    try {
      window.visualViewport?.addEventListener("resize", apply);
    } catch {}
    return () => {
      window.removeEventListener("resize", apply);
      try {
        window.visualViewport?.removeEventListener("resize", apply);
      } catch {}
      if (mq) {
        try {
          mq.removeEventListener("change", onDpr);
        } catch {
          try {
            (mq as any).removeListener(onDpr);
          } catch {}
        }
      }
    };
  }, []);
}

/* ---------------------------------------------------------------------- colours */

/** The picture's colours, read once per address (poster palette until it lands).
    Videos keep the poster palette — their colours are never sampled. */
function useSlidePalette(url: string): SlidePalette {
  const video = isSlideVideoUrl(url);
  const [palette, setPalette] = useState(() => paletteFor(video ? "" : url));
  useEffect(() => {
    if (video) {
      setPalette(paletteFor(""));
      return;
    }
    let alive = true;
    const known = paletteFor(url);
    setPalette(known);
    if (!known.fromImage) {
      loadSlidePalette(url)
        .then((next) => {
          if (alive && next.fromImage) setPalette(next);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [url, video]);
  return palette;
}

/** The picture as the slide shows it: in the frame (cut in-browser when needed).
    Videos play as they are — no frame is ever cut from them. */
function useSlideFrame(url: string): string {
  const video = isSlideVideoUrl(url);
  const [src, setSrc] = useState(() => (video ? url : framedImageSync(url)));
  useEffect(() => {
    if (video) {
      setSrc(url);
      return;
    }
    let alive = true;
    const ready = framedImageSync(url);
    setSrc(ready);
    framedImageUrl(url)
      .then((next) => {
        if (alive && next) setSrc(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [url, video]);
  return src;
}

/** The palette as the CSS variables every design reads. */
function paletteVars(p: SlidePalette): React.CSSProperties {
  return {
    ["--poster-ink" as any]: p.ink,
    ["--poster-ink-top" as any]: p.inkTop,
    ["--poster-accent" as any]: p.accent,
    ["--poster-accent-2" as any]: p.accent2,
    ["--poster-deep" as any]: p.deep,
    ["--poster-light" as any]: p.light,
    ["--poster-light-2" as any]: p.light2,
    ["--poster-on-ink" as any]: p.onInk,
    ["--poster-on-ink-soft" as any]: p.onInkSoft,
    ["--poster-on-light" as any]: p.onLight,
    ["--poster-on-light-soft" as any]: p.onLightSoft,
    ["--poster-on-accent" as any]: p.onAccent,
    ["--poster-focus-x" as any]: p.focusX + "%",
    ["--poster-focus-y" as any]: p.focusY + "%",
  };
}

/** A film's own still and its framed ground: one frame captured a few seconds
    in (3–10s, where the film has started — never the first frame, which is
    black on most uploads), then treated exactly like an uploaded picture —
    whole in the frame, sides poured with its own colours — so a film fits
    the screen the way uploads do. The flat face plays the film contained
    over that ground, and the slide's colours are read off the same still. */
/** Where a film's thumbnail is picked: a few seconds in (3–10s), where the
    film has started — never the first frame, which is black on most uploads.
    Short films fall back to their middle. */
function thumbTime(dur: number): number {
  if (!isFinite(dur) || dur <= 0) return 5;
  if (dur >= 10.5) return 5;
  if (dur >= 3.5) return Math.max(3, dur - 0.5);
  if (dur > 0.7) return dur / 2;
  return Math.max(0.05, dur * 0.5);
}

function useVideoFrame(url: string): { poster: string; framed: string } {
  const [frame, setFrame] = useState({ poster: "", framed: "" });
  useEffect(() => {
    setFrame({ poster: "", framed: "" });
    /* Blob:/data: previews are same-tab films (a fresh upload's own bytes or
       its cached copy): no extension, but playable all the same. */
    if (!url || (!isSlideVideoUrl(url) && !url.startsWith("blob:") && !url.startsWith("data:"))) return;
    let alive = true;
    let done = false;
    let ground = "";
    const video = document.createElement("video");
    const settle = (el: HTMLVideoElement | null) => {
      if (done || !alive) return;
      done = true;
      window.clearTimeout(timer);
      (async () => {
        try {
          if (!el || el.readyState < 2 || !el.videoWidth || !el.videoHeight) {
            if (alive) setFrame({ poster: "", framed: "" });
            return;
          }
          const scale = Math.min(1, 640 / el.videoWidth);
          const cv = document.createElement("canvas");
          cv.width = Math.max(2, Math.round(el.videoWidth * scale));
          cv.height = Math.max(2, Math.round(el.videoHeight * scale));
          const c = cv.getContext("2d");
          if (!c) throw 0;
          /* A tainted still (no CORS on the host) throws here — the film
             keeps the dark ground and the poster palette instead. */
          c.drawImage(el, 0, 0, cv.width, cv.height);
          const poster = cv.toDataURL("image/jpeg", 0.72);
          ground = await frameLoadedPicture(cv);
          if (alive) setFrame({ poster, framed: ground || poster });
        } catch {
          if (alive) setFrame({ poster: "", framed: "" });
        }
      })();
    };
    const timer = window.setTimeout(() => {
      if (done || !alive) return;
      /* A host that will not seek still gives its current frame — a still
         from anywhere beats a black face. */
      try {
        if (el_ready()) settle(video);
        else settle(null);
      } catch {
        settle(null);
      }
    }, 8000);
    function el_ready(): boolean {
      try {
        return video.readyState >= 2 && !!video.videoWidth && !!video.videoHeight;
      } catch {
        return false;
      }
    }
    video.muted = true;
    try {
      (video as unknown as { playsInline?: boolean }).playsInline = true;
    } catch {}
    video.preload = "auto";
    video.crossOrigin = "anonymous";
    video.onerror = () => settle(null);
    video.onloadedmetadata = () => {
      try {
        video.currentTime = thumbTime(video.duration);
      } catch {
        settle(video.readyState >= 2 ? video : null);
      }
    };
    video.onseeked = () => settle(video.readyState >= 2 ? video : null);
    video.src = url;
    return () => {
      alive = false;
      window.clearTimeout(timer);
      try {
        video.removeAttribute("src");
        video.load();
      } catch {}
      if (ground) URL.revokeObjectURL(ground);
    };
  }, [url]);
  return frame;
}

/* --------------------------------------------------------------------- one slide */

/** Which photo a slide paints (note 376), pure for the verifier: an empty or
    unloadable address falls back to the welcome photo — never a black face. */
export function resolveSlidePhoto(named: string, welcome: string, dead: boolean): string {
  if (!named) return welcome;
  if (dead && named !== welcome) return welcome;
  return named;
}

/** True while a named photo address will never paint (note 376): probed once
    with a decoding load. Films, data/blob addresses and empties are not photos
    and never count. The composer reads the same address through the browser
    cache, so the probe costs no second download. */
function useDeadPhoto(url: string): boolean {
  const [dead, setDead] = useState(false);
  useEffect(() => {
    setDead(false);
    if (!url || isSlideVideoUrl(url) || url.startsWith("data:") || url.startsWith("blob:")) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      if (alive) setDead(false);
    };
    img.onerror = () => {
      if (alive) setDead(true);
    };
    try {
      img.src = url;
    } catch {
      if (alive) setDead(true);
    }
    return () => {
      alive = false;
      try {
        img.removeAttribute("src");
      } catch {}
    };
  }, [url]);
  return dead;
}

/**
 * One announcement, composed. `index` and `total` are the slide's place in the
 * space — the *Numbered plate* design prints them.
 */
export function AnnouncementSlide({
  slide,
  design,
  index = 1,
  total = 1,
  spotlight = false,
  onVideoState,
  videoActive,
  onVideoEnded,
}: {
  slide: AnnouncementSlide;
  design: SlideDesign;
  index?: number;
  total?: number;
  /** The face currently head-on: refit its words when it turns to face out. */
  spotlight?: boolean;
  /** Flat-face films report play/pause/end so the space can hold its 15s rhythm. */
  onVideoState?: (playing: boolean, el?: HTMLVideoElement | null) => void;
  /** True while this slide sits head-on: its film plays itself, silently. */
  videoActive?: boolean;
  /** A film that ran to its end hands the rhythm on at once. */
  onVideoEnded?: () => void;
}) {
  /* A named photo can still paint nothing (note 376): a wiped office-server
     upload answers with the app's own fallback page (HTTP 200, text/html) —
     no error status, just an unloadable "picture". The frame below would cut
     darkness round it and the space would sit black, so a photo that fails to
     decode falls back to the welcome photo exactly like an empty one. */
  const named = photoOr(slide.image, "welcome");
  const welcome = photoOr("", "welcome");
  /* Films are keyed off the stored address: a same-tab preview (blob:) or a
     cached copy (data:) carries no file extension, so the film test runs on
     the stored address and the walk below tries every copy as a film. */
  const namedIsVideo = isSlideVideoUrl(named);
  /* Instant paint (blank-upload fix): the exact bytes just uploaded in this
     tab paint before anything touches the server — the session preview leads
     the photo chain. Films skip the data-URL cache (a big film would spike
     the tab ~3x and kill it on a phone), so for films the session preview is
     the only same-tab copy, tried first in the walk below. */
  const sessionNamed = useUploadPreviewUrl(named);
  const entryNamed = namedIsVideo ? named : sessionNamed || named;
  const deadNamed = useDeadPhoto(entryNamed);
  const deadWelcome = useDeadPhoto(entryNamed === welcome ? "" : welcome);
  /* Sleep-free (note 413): while the server copy is wiped, paint the cached
     upload from this browser instead of the welcome fallback — blank-free. */
  const cachedNamed = useCachedUploadUrl(named);
  /* Wipe durability (feed): anything the office pushed lives on the public
     repo too, so when the disk copy is gone AND this browser never cached it,
     the repo copy paints — any visitor, not just the uploader's browser. */
  const feedNamed = useFeedUploadUrl(named);
  const feedNamedList = useFeedUploadUrls(named);
  const feedNamedSecond = feedNamedList.length > 1 ? feedNamedList[1] : "";
  const deadFeed = useDeadPhoto(feedNamed);
  const deadFeedSecond = useDeadPhoto(feedNamedSecond);
  /* Same-copy fallback for absolute office addresses: an absolute URL naming
     a host this visitor cannot reach still paints when THIS copy holds the
     same file (relayed live disk, moved office). Same names are the same
     bytes everywhere, so the local copy wins over the dead address. */
  const localNamed = localUploadFallback(named);
  const deadLocal = useDeadPhoto(localNamed && localNamed !== named ? localNamed : "");
  /* The repo copy paints only while the disk copy is actually gone — a healthy
     local file always wins, so no visitor depends on the repo hosts. Both
     mirrors are tried: raw first (fresh after a push), jsdelivr second. */
  const localDead = !cachedNamed && deadNamed;
  const paintableLocal = localDead && localNamed && localNamed !== named && !deadLocal ? localNamed : "";
  const paintableFeed = localDead && feedNamed && !deadFeed ? feedNamed : localDead && feedNamedSecond && !deadFeedSecond ? feedNamedSecond : "";
  const effectiveNamed = namedIsVideo
    ? cachedNamed || paintableLocal || paintableFeed || named
    : sessionNamed || cachedNamed || paintableLocal || paintableFeed || named;
  /* Photo chain note: films resolve through effectiveNamed exactly as before
     (stored address or its cached copy) — the session preview joins the film
     walk below, not this photo chain, so the film test below stays exact. */
  const original = resolveSlidePhoto(effectiveNamed, welcome, !cachedNamed && !paintableLocal && !paintableFeed && deadNamed);
  /* A face with no paintable photo paints no <img> at all (note 418): the face
     keeps its palette gradient and its words instead of a blank/broken frame —
     so the welcome slide is never a blank box, whatever the host lost. Cached
     uploads paint as before; only the truly imageless face stands down. */
  const shownPhoto = cachedNamed || paintableLocal || paintableFeed || !deadNamed ? original : deadWelcome ? "" : welcome;
  /* A film upload plays as it is — visitors work it with the player's own
     volume and time-range controls, flat face only (the 3D stage plays it
     silently while it turns, see slides3d). */
  const isVideo = namedIsVideo;
  /* A film walks every copy that could hold it — this tab's own bytes, the
     browser cache, the stored address, this copy's disk, then the repo
     mirrors — first playable wins, in order. With no feed configured there
     are simply fewer copies to try; an exhausted walk shows the play mark
     below instead of a black box. */
  const videoAddrs = useMemo(() => {
    const list: string[] = [];
    for (const c of [sessionNamed, cachedNamed, named, localNamed, feedNamed, feedNamedSecond]) {
      const s = String(c || "");
      if (s && !list.includes(s)) list.push(s);
    }
    return list;
  }, [sessionNamed, cachedNamed, named, localNamed, feedNamed, feedNamedSecond]);
  const [videoIdx, setVideoIdx] = useState(0);
  useEffect(() => {
    setVideoIdx(0);
  }, [videoAddrs.join("\0")]);
  const vSrc = videoAddrs[Math.min(videoIdx, videoAddrs.length - 1)] || "";
  const videoFailed = isVideo && (videoAddrs.length === 0 || videoIdx >= videoAddrs.length);
  /* Films carry their own background: the framed ground cut from the film's
     still (its own colours, like an upload), with the film played whole and
     contained over it. Until the still lands the ground stays dark. */
  const videoFrame = useVideoFrame(isVideo && !videoFailed ? vSrc : "");
  const videoBg = isVideo ? videoFrame.framed : "";
  /* Shown in the frame; read for its colours as it was photographed, so the
     palette is the office's own picture and not the mat the frame puts round it. */
  const photo = useSlideFrame(shownPhoto);
  const palette = useSlidePalette(isVideo ? videoFrame.poster : shownPhoto);
  /* The film element (picture slides render none — the ref stays empty). */
  const videoEl = useRef<HTMLVideoElement | null>(null);
  const videoActiveRef = useRef(!!videoActive);
  videoActiveRef.current = !!videoActive;
  /* A head-on film plays itself, silently — the visitor turns the sound on
     with the player's own volume control. Anywhere else it sits still on
     its snapshot, muted, ready for its turn. */
  useEffect(() => {
    const el = videoEl.current;
    if (!el) return;
    try {
      el.muted = true;
      (el as unknown as { defaultMuted?: boolean }).defaultMuted = true;
    } catch {}
    if (videoActiveRef.current) {
      try {
        const p = el.play() as unknown as Promise<void> | undefined;
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {}
    } else {
      try {
        el.pause();
      } catch {}
      try {
        el.muted = true;
      } catch {}
    }
  }, [videoActive, original, vSrc]);
  /* No paintable photo and no words of its own: borrow the welcome card's
     words (note 418) — “Welcome home” over the palette gradient, never blank. */
  const hasOwnWords = !!(String(slide.headline || "").trim() || String(slide.line || "").trim() || String(slide.cta || "").trim() || String(slide.link || "").trim());
  const borrowed = !photo && !hasOwnWords ? SLIDES.find((s) => s.id === "welcome-home") || null : null;
  const face = borrowed ? { ...borrowed, id: slide.id } : slide;
  /* Painted/translated with the visitor's language — every face follows it. */
  const headline = tx(String(face.headline || "").trim());
  const line = tx(String(face.line || "").trim());
  const link = String(face.link || "").trim();
  const cta = tx(String(face.cta || "").trim());

  const action = link ? (
    link.startsWith("/") ? (
      <Link className="aslide__action" to={link}>
        {cta || ct("auto.site.036376f37680ea1a")}
        <Icon name="arrowRight" size={14} />
      </Link>
    ) : (
      <a className="aslide__action" href={link} target="_blank" rel="noopener noreferrer">
        {cta || ct("auto.site.036376f37680ea1a")}
        <Icon name="external" size={13} />
      </a>
    )
  ) : null;

  const words = (
    <>
      {headline ? <h3 className="aslide__headline">{headline}</h3> : null}
      {line ? <p className="aslide__line">{line}</p> : null}
      {action}
    </>
  );

  /* The mandala the seal design draws over the picture: two rings and a ring of
     ticks, worked out once. */
  const mandalaTicks = useMemo(
    () =>
      Array.from({ length: 48 }, (_, i) => {
        const a = (i / 48) * Math.PI * 2;
        const r1 = 74;
        const r2 = i % 4 === 0 ? 66 : 70;
        return (
          <line
            key={i}
            x1={100 + Math.cos(a) * r1}
            y1={100 + Math.sin(a) * r1}
            x2={100 + Math.cos(a) * r2}
            y2={100 + Math.sin(a) * r2}
          />
        );
      }),
    []
  );

  /* Poster words never run off the poster: the block scales to fit (never past FIT_FLOOR). */
  const rootRef = useRef<HTMLDivElement>(null);
  const fitWords = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(".aslide__words"));
    const texts = Array.from(el.querySelectorAll<HTMLElement>(TEXT_SELECTOR));
    if (!blocks.length || !texts.length) return;
    const apply = (fit: number) => el.style.setProperty("--fit", String(fit));
    const fits = () =>
      blocks.every((block) => {
        const b = block.getBoundingClientRect();
        const s = window.getComputedStyle(block);
        const top = b.top + parseFloat(s.paddingTop) + parseFloat(s.borderTopWidth);
        const bottom = b.bottom - parseFloat(s.paddingBottom) - parseFloat(s.borderBottomWidth);
        const left = b.left + parseFloat(s.paddingLeft) + parseFloat(s.borderLeftWidth);
        const right = b.right - parseFloat(s.paddingRight) - parseFloat(s.borderRightWidth);
        return texts.every((t) => {
          if (!block.contains(t)) return true;
          const r = t.getBoundingClientRect();
          return r.top >= top - 1 && r.bottom <= bottom + 1 && r.left >= left - 1 && r.right <= right + 1;
        });
      });
    apply(1);
    let fit = 1;
    while (fit > FIT_FLOOR && !fits()) {
      fit = Math.max(FIT_FLOOR, fit - 0.025);
      apply(fit);
    }
    /* Desktop page zoom scales the words with the rest of the page: the box
       grows taller by the same factor (see pages.css), so the fit proportions
       hold while the poster words print bigger/smaller with the zoom. */
    try {
      if (el.closest(".split") && window.matchMedia("(min-width: 940px)").matches) {
        const z = readPageZoom();
        if (z !== 1) apply(Math.min(3, Math.max(0.5, fit * z)));
      }
    } catch {}
  }, []);

  useEffect(() => {
    fitWords();
  }, [fitWords, design, headline, line, cta, link, photo, index, total, spotlight]);

  /* The box shape can change after the first fit — measure again when it does. */
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitWords());
    });
    observer.observe(el);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [fitWords]);

  /* The display face arrives after the first paint, and it is a different shape
     from the fallback: measure again once it is really there. */
  useEffect(() => {
    let alive = true;
    const fonts = (document as any).fonts;
    if (fonts && fonts.ready && typeof fonts.ready.then === "function") {
      fonts.ready
        .then(() => {
          if (alive) fitWords();
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
    };
  }, [fitWords]);

  /* A slide with words missing (a picture with nothing typed yet) is shown as
     the picture itself — full-bleed, no empty panel — so it still looks
     finished while the office types. */
  const wordless = !headline && !line && !action;
  /* A film sits whole in the frame on the ground cut from its own still —
     the same fit as an upload — with its words in a compact caption across
     the top, so the player's own volume and time-range bar along the foot
     stays fully in view and touchable in every design. Taps on the film
     never count as taps on the box — the film's own play state holds the
     15s rhythm. */
  if (isVideo) {
    const report = (playing: boolean) => (e: React.SyntheticEvent<HTMLVideoElement>) => {
      e.stopPropagation();
      const el = e.currentTarget;
      if (playing) {
        try {
          const root = el.closest(".aslides__viewport") || document;
          root.querySelectorAll("video").forEach((v) => {
            if (v !== el && !v.paused) v.pause();
          });
        } catch {}
      }
      onVideoState?.(playing, el);
    };
    /* The film's first screen is its own snapshot; its end slides on at once. */
    const onEnded = (e: React.SyntheticEvent<HTMLVideoElement>) => {
      report(false)(e);
      if (videoActiveRef.current) {
        try {
          onVideoEnded?.();
        } catch {}
      }
    };
    return (
      <div
        ref={rootRef}
        className={"aslide aslide--" + design + " aslide--video"}
        data-design={design}
        data-calm={palette.calm}
        data-slide={slide.id || undefined}
        style={paletteVars(palette)}
      >
        {videoBg ? <img className="aslide__photo" src={videoBg} alt="" aria-hidden="true" /> : null}
        {!videoFailed ? (
          <video
            ref={videoEl}
            key={vSrc}
            className="aslide__media aslide__media--fit"
            src={vSrc}
            poster={videoFrame.poster || undefined}
            controls
            muted
            playsInline
            preload="metadata"
            onPlay={report(true)}
            onPause={report(false)}
            onEnded={onEnded}
            onError={() => {
              /* Walk the copies in order — this tab's bytes, the cache, the
                 stored address, this copy's disk, the repo mirrors — until
                 one plays. Exhausted means genuinely gone: the mark below
                 stands in, never a black frame. */
              setVideoIdx((i) => i + 1);
            }}
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onTouchStart={(e) => e.stopPropagation()}
          />
        ) : (
          <span className="aslide__media aslide__media--empty" aria-hidden="true">
            <Icon name="play" size={44} />
          </span>
        )}
        {!wordless && (
          <>
            <span className="aslide__videotop" aria-hidden="true" />
            <div className="aslide__words aslide__videocap">{words}</div>
          </>
        )}
      </div>
    );
  }
  if (wordless) {
    return (
      <div
        className={ct("auto.site.da0952ca9a0940d3")}
        data-design={design}
        data-calm={palette.calm}
        data-slide={slide.id || undefined}
        style={paletteVars(palette)}
      >
        {photo ? <img className="aslide__photo" src={photo} alt="" /> : null}
      </div>
    );
  }

  /* The picture fills the slide in every design; what changes from design to
     design is the treatment laid over it. */
  const body = () => {
    switch (design) {
      case "band":
        return (
          <>
            {photo ? <img className="aslide__photo" src={photo} alt="" /> : null}
            <span className="aslide__scrim aslide__scrim--side" />
            <div className="aslide__words aslide__band">
              <span className="aslide__orn">◆</span>
              {words}
            </div>
          </>
        );

      case "arch":
        return (
          <>
            {photo ? <img className="aslide__photo aslide__photo--under" src={photo} alt="" /> : null}
            <div className="aslide__arch">
              {photo ? <img className="aslide__photo aslide__photo--lit" src={photo} alt="" /> : null}
            </div>
            <span className="aslide__archline" />
            <span className="aslide__scrim aslide__scrim--foot" />
            <div className="aslide__words aslide__archbody">
              <span className="aslide__star">✦</span>
              {words}
            </div>
          </>
        );

      case "rays":
        return (
          <>
            {photo ? <img className="aslide__photo aslide__photo--warm" src={photo} alt="" /> : null}
            <span className="aslide__rays" />
            <span className="aslide__scrim aslide__scrim--foot" />
            <div className="aslide__words aslide__card">{words}</div>
          </>
        );

      case "seal":
        return (
          <>
            {photo ? <img className="aslide__photo aslide__photo--dim" src={photo} alt="" /> : null}
            <span className="aslide__sealscrim" />
            <svg className="aslide__mandala" viewBox="0 0 200 200" aria-hidden="true">
              <circle cx="100" cy="100" r="78" />
              <circle cx="100" cy="100" r="58" />
              <circle cx="100" cy="100" r="38" />
              {mandalaTicks}
            </svg>
            <div className="aslide__words aslide__sealbody">{words}</div>
          </>
        );

      case "split":
        return (
          <>
            {photo ? <img className="aslide__photo" src={photo} alt="" /> : null}
            <div className="aslide__words aslide__splitbottom">{words}</div>
          </>
        );

      case "numeral":
        return (
          <>
            {photo ? <img className="aslide__photo" src={photo} alt="" /> : null}
            <span className="aslide__numveil" />
            <div className="aslide__words aslide__numcol">
              <b className="aslide__num">{String(index).padStart(2, "0")}</b>
              {words}
            </div>
          </>
        );

      case "ribbon":
        return (
          <>
            {photo ? <img className="aslide__photo aslide__photo--warm" src={photo} alt="" /> : null}
            <span className="aslide__scrim aslide__scrim--foot" />
            <div className="aslide__words aslide__ribbon">{words}</div>
          </>
        );

      case "plate":
      default:
        return (
          <>
            {photo ? <img className="aslide__photo" src={photo} alt="" /> : null}
            <div className="aslide__words aslide__plate">
              <span className="aslide__tag">{ct("auto.site.b3ce73b7c12e0076")}</span>
              {words}
            </div>
          </>
        );
    }
  };

  return (
    <div
      ref={rootRef}
      className={"aslide aslide--" + design}
      data-design={design}
      data-calm={palette.calm}
      data-slide={slide.id || undefined}
      style={paletteVars(palette)}
    >
      {body()}
    </div>
  );
}

/* ---------------------------------------------------------------- the space */

/** True when the visitor has asked their device for less motion. */
function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/** True for `?slides=all` anywhere in the address — the design preview. */
function showingAllDesigns(): boolean {
  try {
    return /[?&]slides=all(&|$)/.test(window.location.hash + "&" + window.location.search);
  } catch {
    return false;
  }
}

/** Take `?slides=all` back out of the address, so the preview is never a trap. */
function leaveDesignPreview() {
  const strip = (text: string, empty: string) =>
    text.replace(/[?&]slides=all(&|$)/g, (_m, tail) => (tail ? "?" : "")).replace(/[?&]$/, "") || empty;
  try {
    if (/[?&]slides=all(&|$)/.test(window.location.hash)) {
      if (isPathMode()) {
        const rest = strip(window.location.hash, "");
        const url = window.location.pathname + window.location.search + (rest && rest !== "#" ? rest : "");
        window.history.replaceState(null, "", url);
        refreshRoute();
      } else {
        window.location.hash = strip(window.location.hash, "#/");
      }
    } else {
      window.location.search = strip(window.location.search, "");
    }
  } catch {
    if (isPathMode()) window.history.replaceState(null, "", "/");
    else window.location.hash = "#/";
  }
}

/** True on phones and other cheap seats: small screen, coarse pointer,
    save-data, or little RAM. The flat swiper paints instantly there —
    the 3D cuboid (three/fiber/drei + WebGL) would lag the box on mobile. */
function useForceFlat(): boolean {
  const [flat, setFlat] = useState(() => {
    try {
      if (typeof window === "undefined") return false;
      if (window.matchMedia("(max-width: 939px)").matches) return true;
      if (window.matchMedia("(pointer: coarse)").matches) return true;
      const nav = navigator as any;
      if (nav?.connection?.saveData) return true;
      if (typeof nav?.deviceMemory === "number" && nav.deviceMemory <= 4) return true;
    } catch {}
    return false;
  });
  useEffect(() => {
    let mq1: MediaQueryList | null = null;
    let mq2: MediaQueryList | null = null;
    const read = () => {
      try {
        const small = window.matchMedia("(max-width: 939px)").matches;
        const coarse = window.matchMedia("(pointer: coarse)").matches;
        const nav = navigator as any;
        const save = !!nav?.connection?.saveData;
        const lowRam = typeof nav?.deviceMemory === "number" && nav.deviceMemory <= 4;
        setFlat(small || coarse || save || lowRam);
      } catch {}
    };
    try {
      mq1 = window.matchMedia("(max-width: 939px)");
      mq2 = window.matchMedia("(pointer: coarse)");
      const on = () => read();
      try {
        mq1.addEventListener("change", on);
        mq2.addEventListener("change", on);
      } catch {
        try {
          (mq1 as any).addListener(on);
          (mq2 as any).addListener(on);
        } catch {}
      }
    } catch {}
    read();
    return () => {
      try {
        mq1?.removeEventListener("change", read);
        mq2?.removeEventListener("change", read);
      } catch {
        try {
          (mq1 as any)?.removeListener(read);
          (mq2 as any)?.removeListener(read);
        } catch {}
      }
    };
  }, []);
  return flat;
}

export function AnnouncementSlides({ slides = SLIDES }: { slides?: AnnouncementSlide[] }) {
  /* Desktop browser zoom publishes --page-zoom on <html> for the box. */
  usePageZoomVar();
  const version = useCmsVersion();
  /* A slide's own last moment can pass while the page sits open — re-read the
     list on the half minute, but only when some slide carries a last day. */
  const [tick, setTick] = useState(0);
  const timed = (slides || []).some((s) => s && String(s.expiresDate || "").trim());
  useEffect(() => {
    if (!timed) return;
    const id = window.setInterval(() => setTick((t) => t + 1), 30000);
    return () => window.clearInterval(id);
  }, [timed]);
  const live = useMemo(() => visibleSlides(slides), [slides, version, tick]);
  const designs = useMemo(() => slideDesigns(live), [live]);
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  heldRef.current = held;
  /* Tap/click hold: a tap stops the rotation and holds it; fifteen quiet
     seconds with no action around the box resume with a fresh 15s. */
  const [userHeld, setUserHeld] = useState(false);
  const userHeldRef = useRef(false);
  userHeldRef.current = userHeld;
  const resumeTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(resumeTimer.current), []);
  /* A film playing on the flat face holds the 15s rhythm the same way a tap
     does — ending or pausing it lets the rhythm go immediately. */
  const [videoPlaying, setVideoPlaying] = useState(false);
  const videoPlayingRef = useRef(false);
  const onVideoState = useCallback((playing: boolean) => {
    if (playing) {
      /* A tap-hold must not outlast the film: the film owns the hold now. */
      window.clearTimeout(resumeTimer.current);
      setUserHeld(false);
      userHeldRef.current = false;
      videoPlayingRef.current = true;
      setVideoPlaying(true);
    } else {
      if (!videoPlayingRef.current) return;
      videoPlayingRef.current = false;
      setVideoPlaying(false);
    }
  }, []);
  const previewing = showingAllDesigns();
  /* Read once: flipping the OS setting mid-visit does not rebuild the stage. */
  const [calm] = useState(() => prefersReducedMotion());
  const webgl = useWebGLAvailable();
  /* Phones take the flat stage: instant paint, no three.js download, no WebGL warm-up. */
  const forceFlat = useForceFlat();
  const want3d = !calm && webgl && !forceFlat;
  /* Warm the 3D chunk only when the 3D stage can actually run — never on a
     phone: the lazy import would otherwise lag the box behind a whole
     three/fiber/drei download on slow links. Desktop keeps the warm-up. */
  useEffect(() => {
    if (!want3d) return;
    void import("./slides3d").catch(() => {});
  }, [want3d]);
  /* The 3D cuboid turns itself, slowly and without steps; the arrows, swipe,
     keys or a tap just lend it speed. */
  const cuboidApi = useRef<CuboidApi | null>(null);
  const count = live.length;
  const stageRef = useRef<HTMLDivElement>(null);
  const swiperRef = useRef<Swiper | null>(null);
  /* Which slide the flat face sits on — films play themselves while head-on. */
  const [activeIdx, setActiveIdx] = useState(0);
  /* Instant poster: the first announcement paints flat from first paint (same
     box, same frame) while the lazy 3D chunk downloads and the canvas warms
     up. The canvas fades in over it the moment WebGL reports ready; the poster
     unmounts after the fade so taps reach the box. The box is never blank. */
  const [glReady, setGlReady] = useState(false);
  const [posterGone, setPosterGone] = useState(false);
  useEffect(() => {
    if (!glReady) return;
    const t = window.setTimeout(() => setPosterGone(true), 350);
    return () => window.clearTimeout(t);
  }, [glReady]);
  const handleGlReady = useCallback(() => setGlReady(true), []);
  const push3d = (dir: 1 | -1) => {
    cuboidApi.current?.push(dir);
  };
  const snap3d = () => {
    cuboidApi.current?.snap();
  };

  /* One shape for every announcement: the slide frame (src/lib/slideFrame.ts).
     Every picture is cut to it — uploaded, pasted or already published — so the
     space is the same size whichever slide is on it, and the slides do not
     change shape under the visitor as the space turns. */
  const shapeVar = { ["--slide-aspect" as any]: String(SLIDE_FRAME.aspect) };
  /* The picture the space keeps when there are no slides at all, cut the same. */
  const standIn = useSlideFrame(photoOr("", "welcome"));

  /* Swiper owns the stage: a creative glide, a rewind at the ends, and a slow
     self-advance. The arrow keys stay on the region itself (see onKeyDown), so
     the Keyboard module is skipped; new slides are picked up by the observer
     while the office edits. */
  useEffect(() => {
    const el = stageRef.current;
    /* Desktop arrows are the swipe equivalent, so they never hide: the stage
       exists even with one slide, and the arrows stay wired to it. */
    if (!el || previewing || !count) return;
    const mark = (root: Element, active: number) => {
      root.querySelectorAll(".swiper-slide").forEach((item, i) => {
        const mine = i === active;
        item.setAttribute("aria-hidden", mine ? "false" : "true");
        (item as HTMLElement).toggleAttribute("inert", !mine);
      });
    };
    const sw = new Swiper(el, {
      modules: [Autoplay, EffectCreative],
      /* Phones use the cheap slide effect: the creative 3D glide janks on mobile GPUs. */
      speed: calm ? 0 : forceFlat ? 300 : 640,
      rewind: true,
      effect: calm || forceFlat ? "slide" : "creative",
      creativeEffect: {
        prev: { translate: [0, 0, -320], scale: 0.94, opacity: 0 },
        next: { translate: ["104%", 0, 0], opacity: 1 },
      },
      autoplay: calm ? false : { delay: ADVANCE_MS, disableOnInteraction: false, pauseOnMouseEnter: true },
      observer: true,
      observeParents: true,
      on: {
        slideChange(s) {
          mark(s.el, s.activeIndex);
          setActiveIdx(s.activeIndex);
          /* Films left behind stop — their pause report restarts the rhythm. */
          try {
            const items = s.el.querySelectorAll(".swiper-slide");
            s.el.querySelectorAll("video").forEach((v) => {
              const item = v.closest(".swiper-slide");
              const at = Array.prototype.indexOf.call(items, item);
              if (at !== s.activeIndex && !v.paused) v.pause();
            });
          } catch {}
        },
      },
    });
    swiperRef.current = sw;
    mark(el, sw.activeIndex);
    setActiveIdx(sw.activeIndex);
    return () => {
      swiperRef.current = null;
      sw.destroy(true, true);
    };
  }, [previewing, count, calm, forceFlat]);

  /* A hold (hover, focus, touch) or a tap-hold freezes swiper's own timer —
     and so does a film playing on the flat face. The moment the film ends
     (or pauses) the 15s rhythm starts again at once. */
  useEffect(() => {
    const sw = swiperRef.current;
    const timer = sw && sw.autoplay && !calm ? sw.autoplay : null;
    if (!timer) return;
    if (held || userHeld || videoPlayingRef.current) timer.stop();
    else timer.start();
  }, [held, userHeld, videoPlaying, calm]);

  /* Stop on tap/click/swipe/arrow/key; any action around the box while held
     pushes the 3-minute quiet wait (and the fresh 15s rhythm) out. */
  const holdBox = useCallback(() => {
    if (calm) return;
    setUserHeld(true);
    userHeldRef.current = true;
    try {
      (swiperRef.current?.autoplay as any)?.stop();
    } catch {}
    window.clearTimeout(resumeTimer.current);
    /* After a tap the flat face waits 15s, then slides to the next image —
       and goes on like that, every 15s, until the next tap. */
    resumeTimer.current = window.setTimeout(() => {
      setUserHeld(false);
      userHeldRef.current = false;
      try {
        const sw = swiperRef.current;
        /* The 15s wait is over: slide now (unless a hover-hold or a film
           owns the stage — those keep it still). */
        if (sw && !heldRef.current && !videoPlayingRef.current) sw.slideNext();
        const timer = sw?.autoplay as any;
        timer?.stop();
        timer?.start();
      } catch {}
    }, ADVANCE_MS);
  }, [calm]);
  const touchBox = useCallback(() => {
    if (userHeldRef.current) holdBox();
  }, [holdBox]);
  /* A film's end hands the rhythm straight on: slide at once (unless a hold
     owns the stage), then keep the 15s rhythm going behind it. */
  const advanceForVideo = useCallback(() => {
    if (calm) return;
    const sw = swiperRef.current;
    if (!sw) return;
    if (heldRef.current || userHeldRef.current) return;
    window.clearTimeout(resumeTimer.current);
    setUserHeld(false);
    userHeldRef.current = false;
    try {
      sw.slideNext();
      const timer = sw.autoplay as any;
      timer?.stop();
      timer?.start();
    } catch {}
  }, [calm]);
  /* Taps on a film's own controls are the film's business, never the box's. */
  const holdBoxFrom = useCallback(
    (target: unknown) => {
      try {
        if ((target as HTMLElement)?.closest?.("video")) return;
      } catch {}
      holdBox();
    },
    [holdBox]
  );

  const go = (step: number) => {
    const sw = swiperRef.current;
    if (!sw) return;
    holdBox();
    if (step > 0) sw.slideNext();
    else sw.slidePrev();
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      touchBox();
      go(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      touchBox();
      go(1);
    }
  };

  /* Swipes go left and right only — a tap settles the box onto the nearest
     face and holds it still, and up-and-down page scrolling is untouched. */
  const touchStart = useRef<{ x: number; y: number } | null>(null);

  const onKeyDown3d = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      push3d(-1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      push3d(1);
    }
  };

  if (!count) {
    /* No announcements posted: the box keeps turning with the church logo on
       every face (see slides3d) rather than going empty — in the frame too, so
       the space is the shape it will be the moment a slide arrives. */
    if (want3d) {
      return (
        <div className="aslides-wrap">
          <div className="aslides-motion">
            <div
              className={"aslides aslides--3d" + (glReady ? " is-live" : "")}
              style={shapeVar}
              onKeyDown={onKeyDown3d}
              role="img"
              aria-label={ct("auto.site.ed1bc718392f9ee1")}
            >
              {!posterGone && (
                <div className={"aslides__poster" + (glReady ? " is-fading" : "")}>
                  <img className="aslide__photo" src={standIn} alt="" fetchPriority="high" />
                </div>
              )}
              <SafeStage fallback={<img className="aslide__photo" src={standIn} alt="" />}>
                <React.Suspense fallback={null}>
                  <CuboidSpace3D slides={[]} apiRef={cuboidApi} held={held} onReady={handleGlReady} />
                </React.Suspense>
              </SafeStage>
              {/* Desktop arrows never hide — they are the swipe equivalent. */}
              <motion.button
                type="button"
                className="aslides__arrow aslides__arrow--prev"
                onClick={() => push3d(-1)}
                aria-label={ct("auto.site.f719940ccc0bc69d")}
                whileTap={{ scale: 0.86 }}
              >
                <Icon name="chevronLeft" size={18} />
              </motion.button>
              <motion.button
                type="button"
                className="aslides__arrow aslides__arrow--next"
                onClick={() => push3d(1)}
                aria-label={ct("auto.site.6142ea6c0a3fdf05")}
                whileTap={{ scale: 0.86 }}
              >
                <Icon name="chevronRight" size={18} />
              </motion.button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="aslides aslides--empty" style={shapeVar}>
        <img className="aslide__photo" src={standIn} alt="" />
      </div>
    );
  }

  if (previewing) {
    return (
      <div className="aslide-preview" style={shapeVar}>
        <div className="aslide-preview__head">
          <p className="aslide-preview__lede">{ct("auto.site.ab4deae9dc91bd70")}</p>
          <button type="button" className="aslide-preview__close" onClick={leaveDesignPreview}>
            {ct("auto.site.049e26f8954df2a1")}
          </button>
        </div>
        <div className="aslide-preview__grid">
          {SLIDE_DESIGNS.map((d) => (
            <figure className="aslide-preview__cell" key={d.id}>
              <div className="aslide-preview__frame">
                <AnnouncementSlide slide={live[0]} design={d.id} index={1} total={count} />
              </div>
              <figcaption>
                <b>{d.name}</b>
                <em>{d.blurb}</em>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    );
  }

  /* The moving stage is 3D when the visitor's motion setting and browser
     allow it (phones stay flat for instant paint); otherwise the flat swiper below. */
  if (want3d) {
    return (
      <div className="aslides-wrap">
        <div className="aslides-motion">
          <div
            className={"aslides aslides--3d" + (glReady ? " is-live" : "")}
            style={shapeVar}
            onMouseEnter={() => setHeld(true)}
            onMouseLeave={() => setHeld(false)}
            onFocusCapture={() => setHeld(true)}
            onBlurCapture={() => setHeld(false)}
            onKeyDown={onKeyDown3d}
            onPointerDown={() => cuboidApi.current?.poke?.()}
            onClick={() => cuboidApi.current?.poke?.()}
            onTouchStart={(e) => {
              touchStart.current = { x: e.touches[0]?.clientX ?? 0, y: e.touches[0]?.clientY ?? 0 };
              setHeld(true);
              cuboidApi.current?.poke?.();
            }}
            onTouchEnd={(e) => {
              const start = touchStart.current;
              touchStart.current = null;
              setHeld(false);
              if (!start) return;
              const dx = (e.changedTouches[0]?.clientX ?? start.x) - start.x;
              const dy = (e.changedTouches[0]?.clientY ?? start.y) - start.y;
              /* A tap settles the box onto the nearest face and it stays put;
                 three quiet minutes resume the default revolve (see slides3d).
                 Anything mostly up-and-down is a page scroll, left alone. */
              if (Math.abs(dx) < 12 && Math.abs(dy) < 12) {
                snap3d();
                return;
              }
              if (Math.abs(dx) >= Math.abs(dy)) {
                if (dx > 40) push3d(-1);
                else if (dx < -40) push3d(1);
                else snap3d();
              }
            }}
            onTouchCancel={() => {
              touchStart.current = null;
              setHeld(false);
            }}
            role="region"
            aria-roledescription="carousel"
            aria-label={ct("auto.site.ed1bc718392f9ee1")}
          >
            {!posterGone && live.length > 0 && (
              <div className={"aslides__poster" + (glReady ? " is-fading" : "")}>
                <AnnouncementSlide slide={live[0]} design={designs[0] || "plate"} index={1} total={count} videoActive={false} />
              </div>
            )}
            <SafeStage fallback={<img className="aslide__photo" src={standIn} alt="" />}>
              <React.Suspense fallback={null}>
                <CuboidSpace3D slides={live} apiRef={cuboidApi} held={held} onReady={handleGlReady} />
              </React.Suspense>
            </SafeStage>
            {/* The arrows are always present on the 3D stage — desktops
                without touch need them for every turn. */}
            <motion.button
              type="button"
              className="aslides__arrow aslides__arrow--prev"
              onClick={() => push3d(-1)}
              aria-label={ct("auto.site.f719940ccc0bc69d")}
              whileTap={{ scale: 0.86 }}
            >
              <Icon name="chevronLeft" size={18} />
            </motion.button>
            <motion.button
              type="button"
              className="aslides__arrow aslides__arrow--next"
              onClick={() => push3d(1)}
              aria-label={ct("auto.site.6142ea6c0a3fdf05")}
              whileTap={{ scale: 0.86 }}
            >
              <Icon name="chevronRight" size={18} />
            </motion.button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="aslides-wrap">
      <div className="aslides-motion">
        <div
          className="aslides"
          style={shapeVar}
          onMouseEnter={() => {
            setHeld(true);
            touchBox();
          }}
          onMouseLeave={() => setHeld(false)}
          onFocusCapture={() => {
            setHeld(true);
            touchBox();
          }}
          onBlurCapture={() => setHeld(false)}
          onKeyDown={onKeyDown}
          onPointerDown={(e) => holdBoxFrom(e.target)}
          onClick={(e) => holdBoxFrom(e.target)}
          onTouchStart={(e) => holdBoxFrom(e.target)}
          role="region"
          aria-roledescription="carousel"
          aria-label={ct("auto.site.ed1bc718392f9ee1")}
        >
          <div
            className="aslides__viewport swiper"
            ref={stageRef}
            onPointerDown={(e) => {
              if ((e.target as HTMLElement)?.closest?.("video")) return;
              setHeld(true);
              holdBox();
            }}
            onPointerUp={() => setHeld(false)}
            onPointerCancel={() => setHeld(false)}
          >
            <div className="swiper-wrapper">
              {live.map((s, i) => (
                <div className="swiper-slide" key={s.id || i}>
                  <AnnouncementSlide
                    slide={s}
                    design={designs[i] || "plate"}
                    index={i + 1}
                    total={count}
                    onVideoState={onVideoState}
                    videoActive={i === activeIdx && !calm}
                    onVideoEnded={advanceForVideo}
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Desktop arrows never hide — they are the swipe equivalent. */}
          <motion.button
            type="button"
            className="aslides__arrow aslides__arrow--prev"
            onClick={() => go(-1)}
            aria-label={ct("auto.site.f719940ccc0bc69d")}
            whileTap={{ scale: 0.86 }}
          >
            <Icon name="chevronLeft" size={18} />
          </motion.button>
          <motion.button
            type="button"
            className="aslides__arrow aslides__arrow--next"
            onClick={() => go(1)}
            aria-label={ct("auto.site.6142ea6c0a3fdf05")}
            whileTap={{ scale: 0.86 }}
          >
            <Icon name="chevronRight" size={18} />
          </motion.button>
        </div>
      </div>
    </div>
  );
}

/** The office's own words for a slide's design, for the drawer's row. */
export function slideDesignNote(slide: AnnouncementSlide, design: SlideDesign | undefined): string {
  if (!design) return "";
  const pinned = String(slide.design || "").trim();
  return (pinned && pinned !== "auto" ? "" : "Automatic — ") + slideDesignName(design);
}
