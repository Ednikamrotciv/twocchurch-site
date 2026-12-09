import React, { useEffect, useRef, useState } from "react";
import { tx } from "../lib/i18n";
import { Link } from "../lib/router";
import { SITE, SERVICES, img } from "../data/site";
import { LIVE, hiddenReplays, numberWord, pastLimit, recentLimit, sermonTurnaroundHours } from "../data/live";
import { ct } from "../data/copy";
import { BRANCHES, DEFAULT_BRANCH_ID, HQ } from "../data/branches";
import { sermonsNewestFirst, sermonSource, sermonThumb } from "../data/sermons";
import { useLocalState, useNow, fireToast } from "../lib/hooks";
import { KEYS, nextService, onAir, displayLive, to12h, DAY_NAMES, countdownParts, addToCalendar, mailto, clockHere, tidyCount, churchTimezone, visitorPlace, fmtDate, downloadText, serviceNoteKey, type NextServiceInfo } from "../lib/store";
import { isFacebookVideoUrl, parseYoutubeId, platformLabel, watchUrl, youtubeThumb, type VideoPlatform, type VideoSource } from "../lib/embed";
import { useLiveStream, liveTarget, guestTarget, isGuestTargetUrl, facebookTarget, useYoutubeVerdict, useNamedVideoLive, isStatusForTarget, designatedChannelIdForTarget, isDesignatedChannel, nextScreenShut, officeStopActive, stopReleasedForVideo, recheckLiveNow, forgetAllVerified, type ScreenShut } from "../lib/livestatus";
import { PinnedLivePlayer } from "../components/PinnedPlayer";
import { readPinnedFromLiveSection, writeCachedPinned, readCachedPinned, pinIsNewer } from "../lib/pinnedLive";
import { useLibrary } from "../lib/collections";
import { useRecentServices, designatedFallback } from "../lib/recentstreams";
import { Badge, Btn, Icon, IconBtn, Modal, Notice, Reveal, Rich, Section, SectionHeading, Textarea } from "../components/ui";
import { PageHead } from "../components/layout";
import { LiveWaiting } from "../components/liveclock";
import { SafeSection, SafeCard } from "../components/SafeFrame";
import { Countdown, RecentServiceCard, SermonWatch, VideoPlayer, WatchCards, platformWatchLinks } from "../components/blocks";
import { useCmsVersion, getDraft as cmsGetDraft, pendingSections as cmsPendingSections } from "../lib/cms";

export function WatchLive() {
  const [branchId] = useLocalState<string>(KEYS.branch, DEFAULT_BRANCH_ID);
  const branch = BRANCHES.find((b) => b.id === branchId) || BRANCHES[0];
  const [reminders, setReminders] = useLocalState<Record<string, boolean>>("wom.reminders", {});
  /* Page-level clock, coarse on purpose (perf fix): the whole screen used to
     re-render every second off this clock — the full panel, lists and player
     props reconciled 60x/min for a countdown that only one line shows. The
     on-air answer itself is event-driven (useLiveStream below), so a 15s page
     tick is plenty; the ticking bits (countdown line, waiting clock) keep
     their own isolated 1s clocks and no longer drag the page with them. */
  const now = useNow(15000);
  /* Published Play/Stop words mutate LIVE in place with no event of their own —
     subscribe to the content version so the screen answers at once instead of
     waiting out the page clock above. Cheap on this page: visitors never type. */
  useCmsVersion();
  /* The office's Weekly services card, read on the church's own clock. */
  const info = nextService(SERVICES, now, churchTimezone());
  /* When the next gathering happens — read on the visitor's own clock (SPEC note 85). */
  const when = info ? clockHere(info.slot.time, info.slot.day, churchTimezone()) : null;
  const replays = sermonsNewestFirst();
  /* The message playing above everything else. */
  const latest = replays[0];

  /* Is the church on air? Asked of YouTube regularly (livestatus.ts); shared with the header.
     The Watch page always asks on the short cadence and checks at once on open
     (note 310): a visitor who opened this page came to see the stream, schedule
     or no — so a YouTube start shows in seconds and the waiting clock vanishes
     with it, on live and on local alike. */
  const air = useLiveStream(true, false, true);
  const justNow = !!info && (onAir(info) || info.msUntil < 45 * 60 * 1000);
  /* Instant-open warm-up: the page is open because someone came to watch, so
     pre-connect to the stream doors on mount (player assets included) — the
     autoplay iframe opens with no DNS/TLS wait. Mount-once (was re-run on
     every answer + clock change, pointlessly re-querying the head each time
     the on-air state moved — exactly when speed matters most). */
  useEffect(() => {
    try {
      for (const href of ["https://www.youtube.com", "https://www.youtube-nocookie.com", "https://s.ytimg.com", "https://i.ytimg.com", "https://noembed.com"]) {
        if (document.querySelector('link[rel="preconnect"][href="' + href + '"]')) continue;
        const l = document.createElement("link");
        l.rel = "preconnect";
        l.href = href;
        l.crossOrigin = "anonymous";
        document.head.appendChild(l);
      }
      /* The pinned player boots the IFrame API on mount — fetch it here too,
         so the script is already on its way before the player asks for it. */
      if (!document.querySelector('script[src="https://www.youtube.com/iframe_api"]')) {
        const s = document.createElement("script");
        s.src = "https://www.youtube.com/iframe_api";
        s.async = true;
        document.head.appendChild(s);
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /* Instant-live repair (no reload ever): the tab waking, or the network
     returning, re-asks at once — a YouTube start shows in seconds and the
     waiting clock vanishes with it. Stays on site. */
  useEffect(() => {
    try {
      const onVis = () => { if (document.visibilityState === "visible") { try { recheckLiveNow(); } catch {} } };
      const onNet = () => { try { recheckLiveNow(); } catch {} };
      document.addEventListener("visibilitychange", onVis);
      window.addEventListener("online", onNet);
      window.addEventListener("focus", onNet);
      return () => {
        document.removeEventListener("visibilitychange", onVis);
        window.removeEventListener("online", onNet);
        window.removeEventListener("focus", onNet);
      };
    } catch { return; }
  }, []);
  /* Only the handle's own answer ever reaches the screen (note 350): an
     answer stamped for another address (the office moved the channel since
     the check) reads as unknown until the fresh check lands — it never
     plays, never covers, and never filters the lists. A stray stream link is
     ignored while the channel space names a channel — the handle wins
     everywhere below, except a typed link proven live on its own watch page
     (typedWin), which outranks detection. */
  const targetUrl = liveTarget()?.url || "";
  const hasChannel = liveTarget()?.kind === "channel";
  /* A temporary guest channel (note 380): a one-off livestream from another
     address. Its answer is gated on its own stamp like the main one below —
     while IT is live the screen plays it; the moment it ends the screen
     closes onto the main still (note 388) — never another channel's
     livestream — with the still and recents main-owned as ever. */
  const guestUrl = guestTarget()?.url || "";
  const guestAir = guestUrl && isStatusForTarget(air, guestUrl)
    ? air
    : { ...air, state: "unknown" as const, videoId: "", title: "", channelId: "" };
  /* Manual start only (note 439): a detected guest broadcast never opens the
     screen by itself — only the office's published guest Play (guestIsLive)
     does. Main wins ties (note 380): while the main broadcast holds the
     screen a started guest waits; the moment the main ends or is stopped the
     guest opens by itself, and its ending returns to the main answer (shut
     latch + auto-stop). `guestLive` below is the gated one. */
  const guestSwitchOn = !!((LIVE as any).guestIsLive);
  /* Field-driven gate (no hardcoded handle): whatever channel the office typed
     in the main field is whose video counts — a named video from another
     channel, or an unverified channel follow for one, reads as waiting until
     the fresh check proves the field's own channel is on air. Resolved from
     the address (UC id or known handle) plus the office-stamped channel from
     the last Play; unknown stays permissive here because the check itself
     (livestatus.ts) already held the answer to the field's own owner. */
  const allowedMainFieldId = designatedChannelIdForTarget(targetUrl);
  const airForTarget = isStatusForTarget(air, targetUrl)
    ? air
    : { ...air, state: "unknown" as const, videoId: "", title: "", channelId: "" };
  /* Published-video fast path (one Publish lifts every visitor at once):
     the office stamps the verified broadcast id + channel at Play time, so a
     Publish carries the real video — fresh profiles, incognito, new devices
     and late/offline returns open it with no scrape wait. The published
     command stands like local: only a check that proves THAT slot off
     retires it (a stale command after a newer off-read never replays). A
     check that could not speak — unknown, offline, or answering the other
     address — never retires anything. Detection still wins when it names a
     video (a restarted stream's new id beats the stamp until Reload). */
  const pubGuestVideo = guestSwitchOn ? parseYoutubeId((LIVE as any).guestVideoId || "") : "";
  const pubGuestChannelRaw = guestSwitchOn ? String((LIVE as any).guestVideoChannelId || "") : "";
  const pubGuestChannel = /^UC[\w-]{20,24}$/.test(pubGuestChannelRaw) ? pubGuestChannelRaw : "";
  const pubGuestTitle = guestSwitchOn ? String((LIVE as any).guestVideoTitle || "") : "";
  const pubMainVideo = !!LIVE.isLive ? parseYoutubeId((LIVE as any).liveVideoId || "") : "";
  const pubMainChannelRaw = !!LIVE.isLive ? String((LIVE as any).liveVideoChannelId || "") : "";
  const pubMainChannel = /^UC[\w-]{20,24}$/.test(pubMainChannelRaw) ? pubMainChannelRaw : "";
  const pubMainTitle = !!LIVE.isLive ? String((LIVE as any).liveVideoTitle || "") : "";
  /* The office-stamped channel joins the field's own id above: a main channel
     the office retyped to an address with no baked answer is still known from
     the last Play press, so the screen holds it to that channel too. */
  const allowedMainId = allowedMainFieldId || pubMainChannel;
  const guestCheckedAt = Number(air.checkedAt) || 0;
  /* A stale command never replays or steals the screen (the office forgot
     Stop): a check newer than the command that does not show THIS slot live
     retires it — an off read, or a live read for the other address. A check
     that could not speak (unknown, offline) or predates the command never
     retires anything, so the published command stands exactly like the
     office copy — the stamped id underneath was itself verified live at
     stamp time, and a proven-dead stamp never plays. */
  const checkNewerThanGuestCmd = guestCheckedAt > (Number((LIVE as any).guestCommandAt) || 0);
  const checkNewerThanMainCmd = guestCheckedAt > (Number((LIVE as any).liveCommandAt) || 0);
  const checkShowsGuestLive = !!guestUrl && air.state === "live" && isStatusForTarget(air, guestUrl);
  const checkShowsMainLive = !!targetUrl && air.state === "live" && isStatusForTarget(air, targetUrl);
  const guestVetoed = !!guestSwitchOn && checkNewerThanGuestCmd && !checkShowsGuestLive && air.state !== "unknown";
  const mainVetoed = !!LIVE.isLive && checkNewerThanMainCmd && !checkShowsMainLive && air.state !== "unknown";
  const mainPubActive = !!LIVE.isLive && (!!pubMainVideo || !!pubMainChannel) && !mainVetoed;
  /* Main holds the screen (note 380): detected live on the main address, the
     published main Play, or the office's commanded main while the read is
     walled. While it holds, the guest waits — the guest opens only when the
     main ends or is stopped. */
  const mainHolds = airForTarget.state === "live" || mainPubActive || (!!LIVE.isLive && hasChannel && airForTarget.state === "unknown");
  const guestLive = guestSwitchOn && guestAir.state === "live" && !mainHolds;
  const guestPubActive = !!guestSwitchOn && (!!pubGuestVideo || !!pubGuestChannel) && !guestVetoed && !mainHolds;
  const effPubVideo = mainPubActive ? pubMainVideo : guestPubActive ? pubGuestVideo : "";
  const effPubChannel = mainPubActive ? pubMainChannel : guestPubActive ? pubGuestChannel : "";
  /* What the screen plays (notes 380, 439): the main answer whenever it holds
     it; the MANUALLY STARTED guest only while the main is quiet. The still,
     the ended video and the lists below stay main-owned — a guest ending
     returns every one of them untouched. */
  const screenAir = guestLive ? guestAir : airForTarget;
  /* Shut the moment a live ends (notes 386, 388): when the screen's broadcast
     reads off — the guest ending, the main ending, or the office stopping it —
     the screen closes at once onto the main channel's last ended thumbnail
     instead of playing on or handing another channel's livestream over. A mere
     unknown (probe down, offline) never closes anything. The latch lifts only
     on a new live edge, so a livestream that starts still opens by itself,
     with sound. The transition is pure (`nextScreenShut`); the previous screen
     address lives in a ref, the latch in state, computed on the render so the
     player never flashes open for a single frame. */
  const shutPrevRef = useRef("");
  const shutPrevVideoRef = useRef("");
  /* Flap guard: the last broadcast the screen actually played + when it was
     last seen live. A fresh off (<25s since live) keeps the frame open on the
     last address instead of flashing the ended screen and reopening — the
     livestream never ends itself and comes back on for a blip. */
  const lastLiveRef = useRef({ src: "", at: 0 });
  const liveSrcNow = screenAir.state === "live" ? String(screenAir.videoId || screenAir.channelId || "") : "";
  useEffect(() => {
    if (screenAir.state === "live" && liveSrcNow) lastLiveRef.current = { src: liveSrcNow, at: Date.now() };
  });
  /* Render-pure (perf/correctness fix): read the page clock above, never
     Date.now() during render — the render output is then a pure function of
     state, so concurrent renders cannot disagree and flicker around the
     25s grace edge. */
  const offFresh = screenAir.state === "off" && now.getTime() - lastLiveRef.current.at < 25_000 && !!lastLiveRef.current.src;
  const [shut, setShut] = useState<ScreenShut>(null);
  const nowLiveTarget = screenAir.state === "live" ? String(screenAir.target || "") : "";
  const nowLiveVideo = screenAir.state === "live" ? String(screenAir.videoId || "") : "";
  const shutNext = nextScreenShut(shut, shutPrevRef.current, guestUrl, screenAir.state === "live", nowLiveTarget, screenAir.state === "off", shutPrevVideoRef.current, nowLiveVideo);
  useEffect(() => {
    shutPrevRef.current = nowLiveTarget;
    shutPrevVideoRef.current = nowLiveVideo;
    if (shutNext !== shut) setShut(shutNext);
  });
  /* Fresh offs never shut (flap grace above): the latch only lands once the
     broadcast has been quiet past the grace window, or the office stopped it. */
  /* Walled-live bypass: the latch belongs to the DETECTED broadcast that
     ended (a known video). A live answer that follows the church's own
     channel with no video id yet (bot-walled read, owner-proven) is not that
     broadcast ending again — holding the ended screen behind it would trap a
     live service forever on wall-only networks, until a reload. The office
     Stop below still wins over such guesses (it needs a video to release). */
  const shutFollowBypass =
    !!shutNext &&
    !offFresh &&
    !guestLive &&
    screenAir.state === "live" &&
    !screenAir.videoId &&
    !!screenAir.channelId &&
    isDesignatedChannel(screenAir.channelId, allowedMainId || "");
  const shutNow = offFresh || shutFollowBypass ? null : shutNext;
  /* Straight stop rule (note 414): the office pressed Stop and published it —
     the live is off, so the screen never sits on the ticking clock. It shows
     the main channel's previous livestream thumbnail instead (the cover chain
     below is main-owned as ever). A pause holds rather than ends, and a fresh
     copy ships no cut, so neither ever lands here. A NEWER pinned selection
     beats a stale Stop: pasting a fresh URL + Publish is explicit intent to
     play it, so the pin's own revision outranks the earlier cut. */
  const officeStopped = officeStopActive(LIVE);
  /* A Facebook live is not a YouTube id (note 398): its numeric video id must
     never enter the YouTube path — it would open as a broken YouTube embed
     instead of the Facebook broadcast. */
  const fbLive = screenAir.state === "live" && screenAir.platform === "facebook" && isFacebookVideoUrl(LIVE.facebookUrl);
  const detectedId = screenAir.state === "live" && screenAir.platform !== "facebook" ? screenAir.videoId : "";
  /* Walled but on air (note 331): live with no verified video — the player
     follows the channel instead of showing the ended screen. Field-driven:
     only the main field's own channel is followed, and only one tap, never
     autoplay — anything else waits. A live guest's own channel follows the
     same way (note 380): one tap, never autoplay. */
  const detectedChannel = screenAir.state === "live" && !screenAir.videoId && !!screenAir.channelId && (guestLive ? isGuestTargetUrl(screenAir.target, guestUrl) : (!allowedMainId || screenAir.channelId === allowedMainId)) ? screenAir.channelId : "";
  /* Dead-video gate (note 333): a named id that YouTube says is gone never
     autoplays into the black "unavailable" frame — and the unverified channel
     follow below is always one tap, never autoplay. Unknown (offline, probe
     down) plays exactly as before. */
  const idVerdict = useYoutubeVerdict(detectedId);
  const fallbackId = !hasChannel ? parseYoutubeId(LIVE.youtubeId) : "";
  const fallbackVerdict = useYoutubeVerdict(fallbackId);
  /* The office's typed stream link (typed-link fix): with a channel set it was
     ignored entirely and channel detection won — even when detection named a
     different broadcast from the one put in. A typed link proven live on its
     own watch page outranks detection; a stale/off/thin link changes nothing
     (the stray-link guard still holds for those), and the channel must match
     the screen's own when both are known. The verdict warms the same cache the
     player verifies behind the frame. */
  const typedInputId = parseYoutubeId(LIVE.youtubeId);
  const typedProbe = useNamedVideoLive(LIVE.youtubeId, !!typedInputId && !guestLive);
  const typedVerdict = useYoutubeVerdict(typedInputId);
  const typedOwner = allowedMainId || airForTarget.channelId || "";
  const typedSameChannel = !typedProbe.channelId || !typedOwner || typedProbe.channelId === typedOwner;
  const typedWin = !!typedInputId && typedProbe.live && typedProbe.videoId === typedInputId && typedSameChannel && (typedVerdict === true || typedVerdict === null);
  const checkingTypedId = !!typedInputId && typedProbe.checking && !typedWin;
  /* Field-driven: a named video from another channel never autoplays —
     video answers carry no channel id, so those pass; a stamped foreign one
     does not. The guest's own stamped video plays while IT is live (note
     380) — everything else about it already says the guest address.
     Unknown plays (note 420): a verdict that never settles (offline, probe
     down, still checking) used to sit the screen on the ticking clock for a
     broadcast that was already on air — so `true` OR `null` opens the player,
     which verifies behind the frame itself. Only a proven-dead id is held
     back, and it still reaches the player below for its fallback. */
  const idOk = idVerdict === true || idVerdict === null;
  const playableId = detectedId && idOk && (isDesignatedChannel(airForTarget.channelId, allowedMainId) || (guestLive && isGuestTargetUrl(screenAir.target, guestUrl))) ? detectedId : "";
  /* The published id plays with the same unknown-plays rule (note 420): it
     was verified at stamp time, so no designated gate — the office already
     proved it. Only a proven-dead stamp is held back (it still reaches the
     player below for its fallback). */
  const pubVerdict = useYoutubeVerdict(effPubVideo);
  const usePubVideo = !detectedId && !detectedChannel && !fbLive && !!effPubVideo && (pubVerdict === true || pubVerdict === null);
  const usePubChannel = !detectedId && !detectedChannel && !fbLive && !usePubVideo && !!effPubChannel && (!effPubVideo || pubVerdict === false);
  /* PINNED SELECTION (absolute rule — reliable-livestream fix): the public
     site plays ONLY the exact video ID in the PUBLISHED live section. When a
     pin exists it takes precedence exclusively: detection, typed links,
     fallbacks, channel follows and overrides below are bypassed for playback
     (they still run for STATUS display only). Empty pin = legacy path as
     before, untouched. Rev-gated cache: a stale cache never overrides the
     published pin after sleep/restart/redeploy. */
  const publishedPin = readPinnedFromLiveSection(LIVE);
  const pinnedId = publishedPin.videoId;
  const hasPin = !!pinnedId;
  /* Channel-held links: a pasted link in the main field (or the older hidden
     Livestream URL / pin) plays by itself the moment it is published; a pasted
     link in the guest field plays only after its row\u2019s Play is published —
     exactly the manual rule the guest row already keeps. */
  /* Unpublished office link previews here too (signed-out friendly): when this
     copy holds its own unsaved live-link edit — the auto-fill, a paste, a
     clear — the screen plays exactly what the page behind the drawer would
     play, with no Publish needed. Copies with no unsaved live edit read the
     published words exactly as before, so visitors are untouched. */
  let draftMainVideo = "";
  let draftLegacyVideo = "";
  try {
    if (cmsPendingSections().includes("live")) {
      const d = (cmsGetDraft().live || {}) as any;
      draftMainVideo = parseYoutubeId(String(d.youtubeChannel || ""));
      draftLegacyVideo = parseYoutubeId(String(d.youtubeId || ""));
    }
  } catch {
    /* draft unreadable — the published words below stand */
  }
  const mainFieldVideo = draftMainVideo || parseYoutubeId(String((LIVE as any).youtubeChannel || ""));
  const guestFieldVideo = parseYoutubeId(String((LIVE as any).externalYoutubeChannel || ""));
  const legacyVideo = draftLegacyVideo || parseYoutubeId(String((LIVE as any).youtubeId || "")) || pinnedId;
  const mainDirect = mainFieldVideo || legacyVideo;
  const guestDirect = guestFieldVideo && guestSwitchOn && !mainHolds ? guestFieldVideo : "";
  const simpleId = guestDirect || mainDirect;
  const hasSimple = !!simpleId;
  /* A stored link proven dead never plays (an ended stream stays ended);
     unknown still plays at once. A freshly detected broadcast wins over a
     stored link the moment it lands. */
  const storedVerdict = useYoutubeVerdict(hasSimple ? simpleId : "");
  const storedUsable = hasSimple && storedVerdict !== false;
  const freshMain = playableId && playableId !== simpleId ? playableId : "";
  const fastId = freshMain || (storedUsable ? simpleId : "");
  /* An ended broadcast never replays its stored link (user rule): the moment
     the screen shuts on an end — main or guest, natural or stopped — the
     stored link retires instead of replaying the finished broadcast, so the
     screen falls at once onto the ended still (the latest Recent services
     thumbnail) with no Publish needed. Quiet pins (never shut) play exactly
     as before; the grace window still holds the frame briefly on a fresh off
     (shut lands past it), and a new live edge re-arms the pin with the live. */
  const hasFast = !!fastId && !shutNow;
  /* A newer link beats a stale Stop: publishing a link is explicit intent to
     play it, so it outranks the earlier cut. */
  const pinBeatsStop = !!fastId;
  useEffect(() => {
    try {
      if (hasPin) {
        const cached = readCachedPinned();
        if (!cached || pinIsNewer(publishedPin, cached)) writeCachedPinned({ ...publishedPin, status: "unverified" } as any);
      }
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinnedId]);
  const rawPlayId = typedWin ? typedInputId : playableId || (usePubVideo ? effPubVideo : "");
  /* Pinned override: the exact selected ID is the ONLY playable ID. */
  const playId = hasFast ? fastId : rawPlayId;
  const rawFollowChannel = detectedChannel || (usePubChannel ? effPubChannel : "");
  const followChannel = hasFast ? "" : rawFollowChannel;
  const verifiedFallbackId = fallbackId && (fallbackVerdict === true || fallbackVerdict === null) ? fallbackId : "";
  /* A named id YouTube says is gone still reaches the player (note 420): the
     player's own dead fallback names it and offers the platform link — never
     the black "unavailable" frame, and never the ticking clock for a live
     that is already on air. */
  const deadLiveId = detectedId && idVerdict === false && (isDesignatedChannel(airForTarget.channelId, allowedMainId) || (guestLive && isGuestTargetUrl(screenAir.target, guestUrl))) ? detectedId : "";
  const deadPubId = !detectedId && !detectedChannel && !fbLive && !!effPubVideo && pubVerdict === false && !effPubChannel ? effPubVideo : "";
  const rawWatchable = !!playId || !!deadLiveId || !!deadPubId || !!followChannel || fbLive || !!verifiedFallbackId;
  const watchable = hasFast ? true : rawWatchable;
  /* Dead-video gate (note 413, opened note 420): a named id reaches the
     player while its verdict is still unknown — offline, probe down, still
     checking — and the player verifies behind the frame, swapping to its
     fallback when the id proves dead. A proven-dead id goes straight to that
     fallback below. Dead never plays blind into the black frame. */
  const checkingLiveId = !!detectedId && idVerdict === null;
  const checkingFallbackId = !!fallbackId && !playableId && !detectedChannel && !fbLive && fallbackVerdict === null;
  /* Play means play for the guest, patience for the main (notes 404, 410):
     the office pressed Play for a slot and published it, yet the read cannot
     confirm a broadcast (bot wall) — so the commanded GUEST channel opens by
     itself instead of sitting on the waiting clock, while a pressed MAIN with
     no detected broadcast waits on the clock below (autoplay only works once
     the main livestream has started live on the channel). Only while the read
     says unknown (a verified off stays on the clock), only the commanded
     slot, only with a known channel id — and a detected broadcast still wins
     first. */
  /* A handle guest has no designated id (only @twocorg does), so its Publish
     could never open its commanded channel — the ticking clock stayed until a
     scrape verified. The stamped office channel id fills that gap, so a guest
     Publish lifts the same way the main one always did. The same stamped id
     covers a main channel the office retyped away from the designation. */
  const overrideGuestChannel = pubGuestChannel || designatedChannelIdForTarget(guestUrl);
  const overrideMainChannel = pubMainChannel || designatedChannelIdForTarget(targetUrl);
  /* A fresh off-read for the other slot retires a stale override (the office
     forgot Stop): walled/unknown reads never retire anything. */
  const rawOverrideMain = !!LIVE.isLive && hasChannel && !guestLive && !guestPubActive && screenAir.state !== "live" && airForTarget.state === "unknown" && !shutNow;
  const overrideMain = hasFast ? false : rawOverrideMain;
  const rawOverrideGuest = !!(LIVE as any).guestIsLive && !!guestUrl && !guestLive && !guestPubActive && screenAir.state !== "live" && guestAir.state === "unknown" && !guestVetoed && !shutNow;
  const overrideGuest = hasFast ? false : rawOverrideGuest;
  const overrideId = overrideMain ? overrideMainChannel : overrideGuest ? overrideGuestChannel : "";
  /* The two lists under the screen (moved above the screen question: the
     stop-hold decision below needs YouTube's own feed dates). */
  const limit = recentLimit();
  const past = pastLimit();
  const recentStreams = useRecentServices({ soon: justNow, liveNow: airForTarget.state === "live" });
  const onScreenId = screenAir.state === "live" ? detectedId : "";
  /* A service the office has already uploaded as a message *is* that message —
     it should not also sit in the list as a raw stream. */
  const curatedIds = new Set(replays.map((s) => parseYoutubeId(s.youtubeId || "")).filter(Boolean));
  /* A service the office took off the site (Live stream → *Recent services*)
     never appears again, whichever list it would have landed in — the video
     itself stays on the church's channel. */
  const takenOff = hiddenReplays();
  const recentItems = recentStreams.items
    .filter((it) => it.videoId !== onScreenId && !curatedIds.has(it.videoId) && !takenOff.has(it.videoId))
    .slice(0, limit);
  /* Anywhere for the check to look — channel, stream link or Facebook page. */
  const configured = !!liveTarget() || !!facebookTarget();
  /* The shared on-air answer (notes 83, 133); `streaming` is the narrower screen question. Declared
     here, before `liveSource` (note 412): the initializer below reads it, and reading a later
     declaration crashed the page (`Cannot access 'streaming' before initialization`). */
  /* The main channel plays by itself (note 400): a detected @twocorg live
     autoplays with no Play press — the channel setting is the office's
     intent, like the guest and Facebook (configuring them is the intent).
     Play stays a manual override (it opens the channel while the read is
     walled, and it releases a Stop); a published Stop still holds the main
     until Play. Press alone never autoplays — autoplay only works once the
     main livestream has started live on the channel. */
  const mainDetected = screenAir.state === "live" && !guestLive && !fbLive;
  /* A published Stop still holds the MAIN screen — but only for the session it
     stopped (see stopHold below: a new live video releases it, so a stale Stop
     can never trap the next service). It never holds the commanded guest —
     the guest has its own stop, which clears its switch. */
  const guestScreen = guestLive || guestPubActive;
  const stoppedForScreen = guestScreen ? false : pinBeatsStop ? false : officeStopped;
  /* A Stop ends the session it stopped — never the next one (user rule): a
     live video that is not the stopped session's own releases the hold, so a
     stale Stop can never trap a new service on the ended screen until the
     office happens to press Play. The stopped session is the screen's last
     ended or latched video; over a fresh load with no record of it, YouTube's
     own feed date decides — a live video the feed published after the Stop is
     a new session. A live answer with no video at all never releases (a guess
     must not overrule an explicit Stop). */
  const liveVideoNow = screenAir.state === "live" ? String(screenAir.videoId || "") : "";
  const sessionBefore =
    airForTarget.endedAt && airForTarget.videoId
      ? String(airForTarget.videoId)
      : String((shut && (shut as { video?: unknown }).video) || "");
  const stopReleasedByEdge = !!liveVideoNow && !!sessionBefore && liveVideoNow !== sessionBefore;
  let stopReleasedByFeed = false;
  try {
    const cut = Number((LIVE as any).liveCut) || 0;
    if (stoppedForScreen && liveVideoNow && !sessionBefore && cut > 0) {
      const rec = recentStreams.items.find((it) => it.videoId === liveVideoNow);
      const at = rec ? Number(rec.at) || 0 : 0;
      if (at > 0 && at > cut) stopReleasedByFeed = true;
    }
  } catch {
    /* feed unreadable — the hold stands */
  }
  /* A newer live releases the Stop by itself (note 440): the Stop ended the
     session it stopped — never the next one. The screen's verified live id
     (or the typed link proven live on its own watch page) against the stopped
     session's known video (the persisted Stop stamp, else the last
     ended/latched video) — a different id is a new session, so the screen
     opens with no Play press and no Publish. A fresh Stop still holds a
     broadcast that starts on its heels (note NNN's kill guard). */
  const verifiedLiveVideo = playableId || (typedWin ? typedInputId : "");
  const stopReleasedByFreshLive = stopReleasedForVideo(LIVE, verifiedLiveVideo, guestCheckedAt, sessionBefore);
  const stopHold = stoppedForScreen && !stopReleasedByEdge && !stopReleasedByFeed && !stopReleasedByFreshLive;
  const rawStreaming = (screenAir.state === "live" || guestPubActive || mainPubActive || offFresh || typedWin) && !shutNow && !stopHold && (guestLive || fbLive || guestPubActive || mainDetected || mainPubActive || offFresh || typedWin);
  /* Pinned: the exact selection is the stream — attempt it (verified behind
     the frame; permanent errors land on the explicit cause card, never a swap). */
  const streaming = hasFast ? true : rawStreaming;

  /* The write-ups under the screen (the two lists themselves moved above the
     screen question, where the stop-hold decision reads the feed). */
  /* Note 413: the ended screen no longer repeats Recent services — the only
     list lives in #recent-services below, so the screen keeps its still and
     buttons with no duplicate cards. */
  /* Nothing to read (no channel set yet, or the read failed): keep the section
     useful with the newest messages the site already holds. */
  const recentFallback = recentItems.length
    ? []
    : replays.filter((s) => s.id !== latest?.id && !takenOff.has(parseYoutubeId(s.youtubeId || ""))).slice(0, limit);
  const fallbackIds = new Set(recentFallback.map((s) => s.id));
  /* The office's write-ups: the newest *past* of them, oldest dropping off the
     band as a new message is published (the archive itself keeps everything). */
  const pastCards = replays.filter((s) => s.id !== latest?.id && !fallbackIds.has(s.id)).slice(0, past);
  const platformLinks = platformWatchLinks();

  /* The still behind the waiting and ended screens (note 133): the ended
     screen shows exactly what Recent services shows — the first visible
     card in the list below (take-offs and curated messages excluded, same
     as the list), or the first fallback message the section itself renders
     when the read list is empty — so the still and the list always agree.
     Nothing else may stand in: no ended-broadcast frame (a just-ended
     video YouTube has not published yet is not in Recent services), no raw
     read item the list hides, no sermon or hero while the section has
     cards. Only when the section itself is empty does the chain fall back:
     the latest message still, else the hero — else the ended broadcast's
     own frame as a last resort before the designated channel's last
     previous service standing in by itself (note 372 — @twocorg's latest
     thumbnail even before any read settles). Never blank: the chain always
     ends on the latest baked previous thumbnail. */
  const bakedLatestThumb = designatedFallback().items[0]?.thumb || "https://i.ytimg.com/vi/dcCt75FMm6o/hqdefault.jpg";
  const endedRecentThumb = recentItems[0]?.thumb || "";
  const endedFallbackThumb = (recentFallback[0] && sermonThumb(recentFallback[0])) || "";
  const endedFrame = (airForTarget.endedAt && airForTarget.videoId && airForTarget.platform !== "facebook" ? youtubeThumb(airForTarget.videoId) : "");
  const cover =
    endedRecentThumb ||
    endedFallbackThumb ||
    (latest && sermonThumb(latest)) ||
    img("watch-live") ||
    endedFrame ||
    bakedLatestThumb;

  /* which platforms the office has actually configured (the stream that is on
     air right now counts as YouTube being available, even if all the office
     gave us was the channel to watch). Computed every render on purpose: the
     inputs (detection, Play overrides, LIVE switches) change independently,
     and a memo keyed on only some of them once hid YouTube when only the
     Play-override channel was available. */
  const available: VideoPlatform[] = (() => {
    const list: VideoPlatform[] = [];
    if (hasFast || detectedId || detectedChannel || effPubVideo || effPubChannel || overrideId || typedWin || (guestSwitchOn && guestUrl) || (!hasChannel && parseYoutubeId(LIVE.youtubeId))) list.push("youtube");
    if (isFacebookVideoUrl(LIVE.facebookUrl)) list.push("facebook");
    return list;
  })();
  const preferred: VideoPlatform = fbLive ? "facebook" : detectedId || detectedChannel || playId || followChannel || overrideId ? "youtube" : LIVE.provider === "facebook" ? "facebook" : "youtube";
  const [chosen, setChosen] = useState<VideoPlatform>(preferred);
  /* The service notepad behind the *Service notes* arrow (note 223). */
  const [notesOpen, setNotesOpen] = useState(false);
  const platform: VideoPlatform | null = available.includes(chosen) ? chosen : available[0] || null;
  const freshSource: VideoSource =
    fbLive
      ? { platform: "facebook", facebookUrl: LIVE.facebookUrl }
      : platform === "facebook"
      ? { platform: "facebook", facebookUrl: LIVE.facebookUrl }
      : { platform: "youtube", youtubeId: playId || deadLiveId || deadPubId || verifiedFallbackId, youtubeChannelId: followChannel || (!streaming && overrideId) || undefined };
  /* The grace window replays the last playable address: a fresh off keeps the
     frame on exactly what was playing instead of an empty follow.
     Effect, not render-mutation (concurrent-mode fix): writing a ref during
     render tears under concurrent renders — the off-transition frame could
     read a half-updated address and flash empty. The effect commits the last
     playable source after paint, so a fresh off replays the last live frame. */
  const graceRef = useRef<VideoSource | null>(null);
  useEffect(() => {
    if (streaming && watchable) graceRef.current = freshSource;
  });
  const liveSource: VideoSource = offFresh && graceRef.current ? graceRef.current : freshSource;
  const youtubeLink = hasFast
    ? ("https://www.youtube.com/watch?v=" + fastId)
    : (watchUrl({ platform: "youtube", youtubeId: playId }) ||
      (guestUrl && (guestScreen || (guestSwitchOn && !mainHolds && screenAir.state !== "live")) ? guestUrl : hasChannel ? targetUrl : watchUrl({ platform: "youtube", youtubeId: LIVE.youtubeId }) || targetUrl));

  /* The `streaming` answer lives above, beside `overrideId` (note 412). */
  /* Live but not yet playable: the main address reads live while its id still
     verifies (or the screen sits behind a press-free detection) — the screen
     waits on the ticking clock (never the ended screen: something IS live),
     naming the gathering. The shut latch still closes first. */
  const waitingForClick = !shutNow && !stopHold && !LIVE.isLive && !guestLive && !fbLive && airForTarget.state === "live";
  /* First answer still in flight (paint-instant rule): while the check has
     never settled this visit (no live/off answer yet) and the read says
     unknown/unset, the screen paints the waiting clock — never the ended
     "nobody broadcasting" card. Otherwise a fresh visitor joining mid-service
     flashes the ended screen until the urgent check lands, and an offline
     visitor is told nobody is live when nothing could confirm it. Once ANY
     definitive answer lands (live or off), this never fires again — a truly
     quiet channel still settles on the ended screen with its recents. The
     shut latch and a published Stop still close first (note 388/414). */
  const settledRef = useRef(false);
  useEffect(() => {
    if (airForTarget.state === "live" || airForTarget.state === "off") settledRef.current = true;
  }, [airForTarget.state]);
  const firstCheckPending =
    !settledRef.current &&
    air.checking &&
    (airForTarget.state === "unknown" || airForTarget.state === "unset") &&
    !shutNow &&
    !stopHold;
  /* What the badges show (note 386): the detected stream itself lights
     LIVE even before the office switch paints — never the bare service
     clock, never another channel while shut, and a Stop still holds it off. */
  const onAirNow = (displayLive(info) && !shutNow) || (screenAir.state === "live" && !shutNow && !stopHold) || (typedWin && !shutNow && !stopHold);
  /* What the panel calls the broadcast while on air (notes 133, 406): the
     detected stream's own title; else the gathering the clock has on — or the
     next one, so a Play press for a coming broadcast names it instead of the
     office's standing headline; a forced guest with no detected title keeps
     the headline, since the church schedule never names a guest event. */
  const guestForcedOnly = (guestLive || !!(LIVE as any).guestIsLive) && !LIVE.isLive && airForTarget.state !== "live";
  const guestTitle = ((guestLive && screenAir.title) || pubGuestTitle || "") as string;
  const liveName = tx(guestScreen ? (guestTitle || LIVE.liveTitle || info?.slot.name || "") : ((typedWin && typedProbe.title) || air.title || pubMainTitle || (guestForcedOnly ? LIVE.liveTitle : info?.slot.name || LIVE.liveTitle) || ""));
  /* Countdown target only — the ticking text lives in <StreamCountdown/>
     below with its own isolated 1s clock, so the page no longer re-renders
     every second for one line. */
  const streamTarget = info ? info.at.getTime() : 0;
  /* Office Reload repair press (published liveReloadAt): the general fix for
     any livestream-screen error. The live players below remount + rejoin on
     it (see VideoPlayer reloadSignal); the screen also re-asks the on-air
     check at once here so the fixed frame arrives in seconds. */
  const reloadSignal = Number((LIVE as any).liveReloadAt) || 0;
  /* Only a press that lands after this screen opened repairs it: the words
     may already carry an older press (a visitor arriving after Publish),
     and replaying that on every load would remount the player for nothing. */
  /* A press that landed just before this screen opened still repairs it:
     the office Reload (or a visitor arriving right after Publish) carries a
     fresh stamp, but the ref above starts at that stamp — so without this the
     mount would swallow the fix and keep any cached dead verdict. Old stamps
     (>30min) are just marked seen: replaying them would remount every load. */
  const RELOAD_FRESH_MS = 30 * 60_000;
  const reloadSeenRef = useRef<number>(0);
  useEffect(() => {
    if (!reloadSignal || reloadSeenRef.current === reloadSignal) return;
    const age = Date.now() - reloadSignal;
    if (!(reloadSignal > 0) || age > RELOAD_FRESH_MS) {
      reloadSeenRef.current = reloadSignal;
      return;
    }
    reloadSeenRef.current = reloadSignal;
    /* Office Reload reopens a wrongly-shut screen too: if the broadcast is
       truly over the render below re-latches shut at once, so clearing here
       can never strand the screen open — but a screen stuck shut while the
       channel is back on air opens again on the fresh answer. A cached dead
       verdict from this same tab is dropped first, or the fresh mount would
       replay the old answer instead of the fix. */
    try {
      setShut(null);
    } catch {}
    try {
      forgetAllVerified();
    } catch {}
    try {
      recheckLiveNow();
    } catch {}
  }, [reloadSignal]);

  /* A newly published pin reopens the screen by itself: the shut latch below
     belongs to the DETECTED broadcast (a live that ended) — the admin's exact
     selection is newer explicit intent, so it lifts the latch instead of
     hiding behind the ended screen. Clearing here can never strand the screen
     open: a truly dead pin still lands on its own explicit error card. */
  useEffect(() => {
    try {
      setShut(null);
    } catch {}
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinnedId]);


  const sideList: { icon: string; title: string; text: string; action: React.ReactNode }[] = [
    {
      icon: "gift",
      title: ct("live.side.1.title"),
      text: ct("live.side.1.text"),
      action: (
        <Link className="icon-btn" to="/giving" aria-label={ct("auto.live.4cf253c215e1f583")}>
          <Icon name="arrowRight" size={18} />
        </Link>
      ),
    },
    {
      icon: "book",
      title: ct("live.side.2.title"),
      text: ct("live.side.2.text"),
      /* The arrow opens the service notepad — the same pad as a sermon's,
         with its own save button (note 223). */
      action: (
        <button type="button" className="icon-btn" aria-label={ct("live.side.2.title")} onClick={() => setNotesOpen(true)}>
          <Icon name="arrowRight" size={18} />
        </button>
      ),
    },
    {
      icon: "send",
      title: ct("live.side.3.title"),
      text: ct("live.side.3.text"),
      action: (
        <IconBtn
          name="mail"
          label={ct("auto.live.1cf1d3f324cc7572")}
          href={mailto(SITE.email, ct("auto.live.88aaa698409beda1"), ct("auto.live.899e27b9b2d1e948"))}
        />
      ),
    },
    {
      icon: "heart",
      title: ct("live.side.4.title"),
      text: ct("live.side.4.text"),
      action: (
        <Link className="icon-btn" to="/visit" aria-label={ct("auto.live.3e9b1e2273d720ab")}>
          <Icon name="arrowRight" size={18} />
        </Link>
      ),
    },
  ];

  return (
    <>
      <PageHead
        eyebrow={ct("live.head.eyebrow")}
        title={<Rich text={ct("live.head.title")} />}
        lede={ct("live.head.lede")}
        image={img("watch-live")}
        crumbs={[{ label: ct("auto.live.cdd19baece0575cf"), to: "/" }, { label: ct("auto.live.549cf77285281f7b") }]}
      />

      {/* ---- the screen: the service plays right here on the site ---------- */}
      <Section>
        <div className={"live-panel" + (onAirNow ? " live-panel--on" : "")}>
          <div className="live-panel__stage">
            <span className="live-panel__glow" aria-hidden="true" />
            {onAirNow ? (
              <span className="live-badge">
                <span className="live-dot" /> {ct("live.live.prefix")}
              </span>
            ) : (
              <Badge accent="gold" icon="clock">
                {ct("live.next.badge")}
              </Badge>
            )}
            <h2>{onAirNow ? liveName : info ? tx(info.slot.name) : ""}</h2>
            {!onAirNow && (
              <p className="lede">
                {tx(DAY_NAMES[when?.day ?? 0])}
                {ct("auto.live.e58d3887c0716716")}
                {to12h(when?.time || "10:00")} · {visitorPlace() || HQ.city}
                {!!streamTarget && <StreamCountdown target={streamTarget} />}
              </p>
            )}

            <div className="live-panel__frame">
              {available.length > 1 && (
                <div className="platform-pick">
                  <span className="platform-pick__label">{ct("live.platform.label")}</span>
                  <div className="platform-pick__row" role="group" aria-label={ct("auto.live.918e2504283bee65")}>
                    {available.map((p) => (
                      <button
                        key={p}
                        type="button"
                        className={"platform-pick__btn" + (p === platform ? " is-active" : "")}
                        onClick={() => setChosen(p)}
                      >
                        <Icon name={p} size={16} />
                        {platformLabel(p)}
                      </button>
                    ))}
                  </div>
                  <p className="platform-pick__hint">{ct("live.platform.hint")}</p>
                </div>
              )}

              {hasFast ? (
                <PinnedLivePlayer
                  videoId={fastId}
                  title={liveName || publishedPin.title || ct("auto.live.bc108377bb47f9e6")}
                  poster={cover}
                  autoPlay
                />
              ) : (checkingLiveId || checkingFallbackId || checkingTypedId) && !playId && !deadLiveId && !deadPubId && !followChannel && !verifiedFallbackId && !shutNow && !stopHold ? (
                <LiveWaiting cover={cover} />
              /* Grace replay (flap guard): a fresh off replays the last playable
                 address instead of flashing the ended screen or clock. */
) : ((streaming && watchable) || (offFresh && !!graceRef.current)) ? (
                <VideoPlayer
                  hideEscape
                  source={liveSource}
                  title={liveName || ct("auto.live.bc108377bb47f9e6")}
                  poster={cover}
                  fallbackPoster={cover}
                  compact
                  live
                  /* The check says live, so the screen plays by itself (notes
                     384, 388) — a verified broadcast, a walled channel follow,
                     or the stream link all open with no tap, WITH SOUND: no
                     live from a channel is ever muted, and the audio opens by
                     itself the moment the broadcast starts. */
                  autoPlay={streaming && watchable}
                  reloadSignal={reloadSignal}
                />
              ) : (overrideMain || overrideGuest) && overrideId ? (
                <VideoPlayer
                  hideEscape
                  source={{ platform: "youtube", youtubeId: "", youtubeChannelId: overrideId }}
                  title={liveName || ct("auto.live.bc108377bb47f9e6")}
                  poster={cover}
                  fallbackPoster={cover}
                  compact
                  live
                  /* The office commanded the slot and the read is walled —
                     main and guest alike open their commanded channel by
                     itself instead of the waiting clock, WITH SOUND like
                     every live. A verified off still waits; a detected
                     broadcast still wins. */
                  autoPlay
                  reloadSignal={reloadSignal}
                />
              ) : firstCheckPending ? (
                /* First answer still in flight: the waiting clock over the last
                   still — never the ended card. The urgent check lands in
                   seconds and either opens the player or settles here. */
                <LiveWaiting cover={cover} />
              ) : !onAirNow && !waitingForClick ? (
                /* Nobody is broadcasting: the screen says so, and promises what
                   happens next — over the last stream's own still, dimmed. The
                   player opens the service by itself once Play is published for the stream
                   starts (src/lib/livestatus.ts). The main channel's previous
                   services sit right under it (note 392), so the moment a live
                   ends its thumbnails are already on the screen. */
                <>
                <div className="live-ended">
                  <img className="live-ended__bg" src={cover} alt="" loading="lazy" onError={(e) => { try { const el = e.currentTarget; const fb = bakedLatestThumb; if (fb && el.src !== fb && el.getAttribute("data-fb") !== "1") { el.setAttribute("data-fb", "1"); el.src = fb; } else { el.style.display = "none"; } } catch {} }} />
                  <span className="live-ended__scrim" aria-hidden="true" />
                  <div className="live-ended__body">
                    <h3 className="live-ended__title">
                      <span className="live-dot live-dot--off" aria-hidden="true" />
                      {ct("auto.live.46806425cfa4b23c")}</h3>
                    <p className="live-ended__text">
                      {ct("auto.live.cc22c36df87987a4")}</p>
                    <div className="btn-row center">
                      {(latest || recentItems.length > 0 || recentFallback.length > 0) && (
                        <Btn
                          size="sm"
                          variant="crimson"
                          icon="play"
                          onClick={() => document.getElementById("recent-services")?.scrollIntoView({ behavior: "smooth" })}
                        >
                          {ct("auto.live.58511836749f04df")}</Btn>
                      )}
                      <Btn size="sm" variant="ghost" to="/sermons" iconRight="arrowRight">
                        {ct("auto.live.5a337fb840693709")}</Btn>
                    </div>
                  </div>
                </div>
                {/* Note 413: duplicate Recent services removed — see #recent-services below. */}
                </>
              ) : configured ? (
                /* Service on, stream not open yet: last still under the ticking clock (note 133). */
                <LiveWaiting cover={cover} />
              ) : latest ? (
                /* On air but pointed at nothing: play the most recent message. */
                <>
                  <VideoPlayer
                    hideEscape
                    hideDeadText
                    source={sermonSource(latest)}
                    title={ct("auto.live.2af95d5fd1e87dae", { title: latest.title })}
                    poster={sermonThumb(latest) || cover}
                    fallbackPoster={cover}
                    compact
                  />
                  <Notice icon="info">{ct("live.preview.note")}</Notice>
                </>
              ) : (
                <Notice icon="live">
                  <b>{ct("live.fallback.title")}</b> {ct("live.fallback.text")}
                </Notice>
              )}
            </div>

            {available.length > 0 && (
              <div className="btn-row center live-panel__links">
                {/* Unblock path (user rule): while the screen calls for live —
                   playing, blocked, or verifying — this red button is the way
                   out through YouTube itself, where the same broadcast always
                   plays or says why. It opens in a new tab (see Btn): the site
                   stays open behind it, and coming back re-asks the on-air
                   check at once via the visibility watcher above. When the
                   live ends it hides with the screen (onAirNow false) — no
                   dead button under the ended screen. */}
                {available.includes("youtube") && (onAirNow || hasFast) && !!youtubeLink && (
                  <Btn variant="crimson" icon="youtube" href={youtubeLink}>
                    {ct("live.watch.button1")}
                  </Btn>
                )}
                {available.includes("facebook") && (
                  <Btn variant="ghost" icon="facebook" href={LIVE.facebookUrl}>
                    {ct("live.watch.button2")}
                  </Btn>
                )}
              </div>
            )}

            {!onAirNow && (
              <>
                {info && <Countdown target={info.at.getTime()} />}
                <div className="btn-row center">
                  <Btn
                    variant={reminders[branch.id] ? "quiet" : "gold"}
                    icon="bell"
                    onClick={() => {
                      setReminders((r) => ({ ...r, [branch.id]: !r[branch.id] }));
                      fireToast(
                        reminders[branch.id]
                          ? ct("auto.live.54b178755f52a4bc")
                          : ct("auto.live.4e86ecb6fa0f11c7"),
                        "success"
                      );
                      if (!reminders[branch.id] && "Notification" in window && Notification.permission === "default")
                        Notification.requestPermission().catch(() => {});
                    }}
                  >
                    {reminders[branch.id] ? ct("auto.live.d8c590b55179a68c") : ct("auto.live.82eb731a67d7c84b")}
                  </Btn>
                  <Btn
                    variant="ghost"
                    icon="calendar"
                    onClick={() =>
                      info &&
                      addToCalendar({
                        title: `${info.slot.name} — ${SITE.name}`,
                        description: `${branch.name} · ${branch.city}`,
                        location: branch.address || branch.city,
                        start: info.at,
                        minutes: info.slot.minutes || 120,
                      })
                    }
                  >
                    {ct("auto.live.d4d3f2fff83ddffe")}</Btn>
                  <Btn variant="ghost" icon="headphones" href={SITE.socials[0]?.url || "/contact"}>
                    {ct("auto.live.119262a1855436a8")}</Btn>
                </div>
              </>
            )}
          </div>
          <aside className="live-panel__side">
            <h3>{ct("live.side.title")}</h3>
            <ul className="live-side-list">
              {sideList.map((item, i) => (
                <li key={i}>
                  <Icon name={item.icon} size={18} />
                  <span>
                    <b>{item.title}</b>
                    <em>{item.text}</em>
                  </span>
                  {item.action}
                </li>
              ))}
            </ul>
          </aside>
        </div>
      </Section>

      {/* ---- the last message, playing on this page ------------------------ */}
      {latest && (
        <Section tone="raised">
          <SectionHeading
            eyebrow={ct("live.last.eyebrow")}
            title={ct("live.last.title")}
            lede={ct("live.last.lede")}
            actions={
              <Btn to={`/sermons/${latest.id}`} variant="ghost" iconRight="arrowRight">
                {ct("live.card.message")}
              </Btn>
            }
          />
          <SafeSection label="last-message">
            <SermonWatch sermon={latest} className="vcard--wide" hideDeadText />
          </SafeSection>
        </Section>
      )}


      <Section tone="light" id="recent-services">
        <SectionHeading
          eyebrow={ct("live.replay.eyebrow")}
          title={ct("live.replay.title")}
          lede={ct("live.replay.lede", { limit: tx(numberWord(limit)) })}
          actions={
            <>
              {platformLinks.youtube && (
                <Btn size="sm" variant="ghost" href={platformLinks.youtube} icon="youtube" iconRight="external">
                  {ct("auto.live.db942c55e9ec899c")}
                  {platformLabel("youtube")}
                </Btn>
              )}
              {platformLinks.facebook && (
                <Btn size="sm" variant="ghost" href={platformLinks.facebook} icon="facebook" iconRight="external">
                  {ct("auto.live.db942c55e9ec899c")}
                  {platformLabel("facebook")}
                </Btn>
              )}
              <Btn to="/sermons" variant="ghost" iconRight="arrowRight">
                {ct("live.replay.action")}
              </Btn>
            </>
          }
        />
        <SafeSection label="recent-services">
        {recentFallback.length ? (
          <div className="grid grid-2">
            {recentFallback.map((s, i) => (
              <SafeCard key={s.id} cardKey={s.id} label="recent-fallback">
                <Reveal delay={i * 60}>
                  <SermonWatch sermon={s} hideDeadText />
                </Reveal>
              </SafeCard>
            ))}
          </div>
        ) : (
          <div className="grid grid-3">
            {recentItems.map((it, i) => (
              <SafeCard key={it.videoId} cardKey={it.videoId} label="recent-service">
                <Reveal delay={i * 50}>
                  <RecentServiceCard item={it} />
                </Reveal>
              </SafeCard>
            ))}
          </div>
        )}
        </SafeSection>
      </Section>

      {pastCards.length > 0 && (
        <Section>
          <SectionHeading
            eyebrow={ct("live.past.eyebrow")}
            title={ct("live.past.title")}
            lede={ct("live.past.lede", { hours: tx(numberWord(sermonTurnaroundHours())) })}
            actions={
              <Btn to="/sermons" variant="ghost" iconRight="arrowRight">
                {ct("live.past.action")}
              </Btn>
            }
          />
          <SafeSection label="past-sermons">
          <div className="grid grid-3">
            {pastCards.map((s, i) => (
              <SafeCard key={s.id} cardKey={s.id} label="past-sermon">
                <Reveal delay={(i % 3) * 60}>
                  <SermonWatch sermon={s} hideDeadText />
                </Reveal>
              </SafeCard>
            ))}
          </div>
          </SafeSection>
        </Section>
      )}

      <Section tone="raised">
        <SectionHeading center eyebrow={ct("live.ways.eyebrow")} title={ct("live.ways.title")} />
        <SafeSection label="ways-to-watch">
          <WatchCards />
        </SafeSection>
      </Section>

      {notesOpen && <ServiceNotesModal info={info} onClose={() => setNotesOpen(false)} />}
    </>
  );
}

/* The notepad behind the *Service notes* arrow — the same pad a sermon has:
   follow along with the outline, save it to the library, download it (note 226). */
function ServiceNotesModal({ info, onClose }: { info: NextServiceInfo | null; onClose: () => void }) {
  const lib = useLibrary();
  const key = info ? serviceNoteKey(info.at, info.slot.name) : serviceNoteKey(new Date(), "Service");
  const text = lib.serviceNotes[key] || "";
  const file = key.replace(/^service:/, "").replace(/:/g, "-") + ".txt";
  return (
    <Modal open onClose={onClose} title={ct("live.side.2.title")}>
      {info && (
        <p className="muted">
          {tx(info.slot.name)} · {tx(DAY_NAMES[whenOf(info).day])} {to12h(whenOf(info).time)} · {fmtDate(info.at, "long")}
        </p>
      )}
      <Textarea
        rows={8}
        value={text}
        onChange={(e) => lib.setServiceNote(key, e.target.value)}
        placeholder={ct("live.side.2.text")}
      />
      <div className="notes-actions">
        <Btn size="sm" variant="ghost" icon="bookmark" onClick={() => { lib.setServiceNote(key, text); fireToast(tx("Saved to your library"), "success"); }}>
          {tx("Save to library")}</Btn>
        <span className="field__hint">
          {text.length} {ct("auto.sermon.475e8e013b769d00")}</span>
      </div>
      <div className="btn-row mt-3">
        <Btn size="sm" variant="ghost" icon="download" onClick={() => {
          if (!text.trim()) { fireToast(tx("Write a note first"), "info"); return; }
          downloadText(file, text);
        }}>
          {tx("Download note")}</Btn>
      </div>
    </Modal>
  );
}

/** This gathering on the visitor's own clock (note 85). */
function whenOf(info: NextServiceInfo) {
  return clockHere(info.slot.time, info.slot.day, churchTimezone());
}

/* The "in Xd Yh" line under the title. Isolated 1s clock (perf fix): only
   this line re-renders every second — the page above ticks at 15s. Pure
   countdown off the target timestamp; past the start it renders nothing. */
function StreamCountdown({ target }: { target: number }) {
  const now = useNow(1000);
  const ms = target - now.getTime();
  if (!(ms > 0)) return null;
  const parts = countdownParts(ms);
  return (
    <>
      {" · "}
      {parts.days > 0 ? tidyCount(ct("auto.live.7bb8b701077b0130", { days: parts.days })) : ""}
      {parts.hours} {ct("auto.live.204d342adf100c7b")}
    </>
  );
}
