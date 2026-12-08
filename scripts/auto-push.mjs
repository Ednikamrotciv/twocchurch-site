import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { readFeedConfig, effectiveFeed } from "./feed-config.mjs";
import { pushMirror } from "./feed-mirror.mjs";

/* Publish-to-deploy: after the office publishes (locally — `npm run serve`,
   `start.bat`, or `npm run dev`), the new words bake into seed.json and push
   themselves to GitHub a couple of minutes later, and the static host
   redeploys on its own. No always-on computer, no tunnel, no commands.
   Only CMS data files ever move (data/, seed.json) — code is never touched,
   and a failed push only prints a line; publishing itself always succeeds.

   Off switch: create an empty file named `no-auto-push.txt` beside
   package.json, or set WOM_NO_PUSH=1. Auto-push also stays quiet outside a
   git checkout, or when there is no remote to push to. */

/* Largest single file the push carries (bytes): GitHub refuses files over
   100 MB, and one long video would fail the whole push — words included.
   Bigger files stay on the office disk, out of the commit, named in the log:
   the words always ride, whatever was uploaded. */
export const PUSH_FILE_MAX_BYTES = 100 * 1024 * 1024;

/* Publish-at-once: a dozen seconds after the last save the words push themselves out,
   so a publish reaches every copy within seconds plus the host's own
   rebuild — while a publishing session still lands as a single deploy. */
const DELAY_MS = 12000;

let runner = null;
let hookSender = null;
function run(cmd, args, cwd) {
  if (runner) return runner(cmd, args, cwd);
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: 120000 }, (err, stdout, stderr) => {
      resolve({ code: err ? err.code || 1 : 0, out: String(stdout || ""), err: String(stderr || ""), signal: (err && err.signalCode) || null, killed: !!(err && err.killed) });
    });
  });
}

/* Test seams: replace the process runner or the webhook sender. */
export function setRunner(fn) {
  runner = fn;
}
export function setHookSender(fn) {
  hookSender = fn;
}

const timers = new Map();
/* Publish-at-once fast lane: a real publish (never a mere save) pushes itself
   out seconds later instead of after the batching minute, so one Publish
   lifts every copy fast — incognito, fresh profiles, new devices and late
   returns read it off the mirror on their next poll. The normal batch timer
   is left alone (later saves still batch the session); pushOnce clears both
   timers so the words never ride twice. */
const fastTimers = new Map();
let repoState = null;

async function repoReady(rootDir) {
  if (repoState) return repoState;
  repoState = { ok: false, reason: "" };
  const inside = await run("git", ["rev-parse", "--is-inside-work-tree"], rootDir);
  if (inside.code !== 0 || inside.out.trim() !== "true") {
    repoState.reason = "not a git checkout";
    return repoState;
  }
  const remote = await run("git", ["remote", "get-url", "origin"], rootDir);
  if (remote.code !== 0 || !remote.out.trim()) {
    repoState.reason = "no git remote";
    return repoState;
  }
  repoState = { ok: true, reason: "" };
  return repoState;
}

async function disabledByFile(rootDir) {
  if (typeof process !== "undefined" && process.env && process.env.WOM_NO_PUSH) return true;
  try {
    await readFile(path.join(rootDir, "no-auto-push.txt"));
    return true;
  } catch {
    return false;
  }
}

async function pushOnce(rootDir) {
  timers.delete(rootDir);
  fastTimers.delete(rootDir);
  try {
    if (await disabledByFile(rootDir)) return { skipped: "disabled" };
    const repo = await repoReady(rootDir);
    if (!repo.ok) {
      if (!pushOnce.quiet) {
        pushOnce.quiet = true;
        console.log(`auto-deploy is off (${repo.reason}) — publish locally, the words stay here`);
      }
      return { skipped: repo.reason };
    }
    const dirty = await run("git", ["status", "--porcelain", "--", "data", "seed.json"], rootDir);
    if (dirty.code !== 0) return { skipped: "git status failed" };
    if (!dirty.out.trim()) return { skipped: "nothing new to deploy" };
    /* process.execPath (note 307): the exact node running this backend — a
       bare "node" relies on PATH and can fail on machines where only npm's
       node is present. */
    let seedBefore = "";
    try {
      const sb = await stat(path.join(rootDir, "seed.json"));
      seedBefore = `${sb.mtimeMs}:${sb.size}`;
    } catch { /* no seed yet — the bake below mints or fails loud */ }
    const bake = await run(process.execPath || "node", ["scripts/bake-seed.mjs"], rootDir);
    let seedAfter = "";
    try {
      const sa = await stat(path.join(rootDir, "seed.json"));
      seedAfter = `${sa.mtimeMs}:${sa.size}`;
    } catch { /* bake failed and left nothing — the warn below says so */ }
    const seedFresh = !!seedAfter && seedAfter !== seedBefore;
    if (bake.code !== 0 && !seedFresh) {
      /* Say WHY (note 307, extended note 452): the old line hid the real error, so a broken
         bake looked identical to "nothing happened" and the live bake went
         stale — then every sleep brought maintenance back. The words are
         still safe here; the next publish retries. To fix now, run
         `npm run bake-seed` by hand and read its error. The tail (not the
         head) carries the failure: the head is always the backend's load
         lines. A kill/timeout names its signal so a hung bake-seed is
         told apart from a broken one. */
      const tail = String((bake.err || "") + "\n" + (bake.out || "")).trim().split("\n").slice(-3).join(" | ").slice(0, 400);
      console.warn(`auto-deploy: could not bake the new words (exit ${bake.code}${bake.signal ? ", signal " + bake.signal : ""}${bake.killed ? ", killed (timeout?)" : ""}) — will retry after the next publish` + (tail ? ` (bake said: ${tail})` : " (run `npm run bake-seed` by hand to see the error)"));
      return { skipped: "bake failed" };
    }
    if (bake.code !== 0 && seedFresh) {
      /* Artifact beats exit code (note 452): the bake WROTE fresh words and
         only then exited nonzero (a stray handle, a post-bake wobble) — the
         words still ride. Say so loudly so the odd exit gets noticed. */
      console.warn(`auto-deploy: bake-seed exited ${bake.code}${bake.signal ? " (signal " + bake.signal + ")" : ""} AFTER writing a fresh seed.json — pushing the new words anyway; run \`npm run bake-seed\` by hand if this repeats`);
    }
    /* Clean-deploy flag consumed by the first publish (office request: clean
       until the first Publish, then normal survival — the next rebuild bakes
       these published words, so sleep-wakes serve them). Staged here so the
       same commit carries it; a no-op when the file is absent. */
    const flagRm = await run("git", ["rm", "--quiet", "--", "clean-deploy.txt"], rootDir);
    const flagGone = flagRm.code === 0;
    const add = await run("git", ["add", "-A", "--", "data", "seed.json"], rootDir);
    if (add.code !== 0) return { skipped: "git add failed" };
    /* Custom auth records must never ride git (note 446): the state bin
       carries password hashes + the plaintext TOTP secret, and the local
       admin-hash.json cache is a custom password hash. The shipped default
       hash stays in source per office request. gitignore alone cannot
       untrack files committed in the past, so unstage them defensively here —
       the working-tree files stay on the office disk, out of the commit. */
    try {
      await run("git", ["rm", "--cached", "--quiet", "--", "data/cms-state.bin", "data/cms-version.txt", "data/admin-hash.json"], rootDir);
    } catch { /* never committed, or already clean — the push rides as usual */ }
    /* No file may sink the words (a video over GitHub's 100 MB refusal fails
       the whole push): unstage oversize staged files — they stay on the
       office disk, out of the commit, named below. Deletions stay staged
       (no working file to measure), and everything else rides as before. */
    let excludedBig = [];
    try {
      const staged = await run("git", ["diff", "--cached", "--name-only", "-z", "--", "data", "seed.json"], rootDir);
      const files = String(staged.out || "").split("\0").map((s) => s.trim()).filter(Boolean);
      const { stat } = await import("node:fs/promises");
      for (const f of files) {
        if (f.includes("..")) continue;
        let size = 0;
        try {
          const st = await stat(path.join(rootDir, f));
          if (!st.isFile()) continue;
          size = st.size;
        } catch {
          continue; /* deleted or unreadable — its staging stands */
        }
        if (size > PUSH_FILE_MAX_BYTES) {
          const unstage = await run("git", ["rm", "--cached", "--quiet", "--", f], rootDir);
          if (unstage.code === 0) excludedBig.push(`${f} (${(size / 1048576).toFixed(0)} MB)`);
        }
      }
    } catch { /* measuring never breaks the push */ }
    if (excludedBig.length) {
      console.warn(`auto-deploy: ${excludedBig.length} file(s) over 100 MB stay home, out of this push (${excludedBig.slice(0, 3).join(", ")}) — the words still ride; shrink the file under 100 MB (or host the video elsewhere and paste its link) to carry it`);
    }
    const again = await run("git", ["status", "--porcelain", "--", "data", "seed.json"], rootDir);
    if (!again.out.trim() && !flagGone) return { skipped: "nothing new to deploy" };
    const day = new Date().toISOString().slice(0, 16).replace("T", " ");
    const commit = await run("git", ["commit", "-m", `content update ${day}` + (flagGone ? " (clean-deploy flag consumed by first publish)" : ""), "--quiet"], rootDir);
    if (commit.code !== 0) return { skipped: "git commit failed" };
    if (flagGone) console.log("auto-deploy: clean-deploy.txt consumed by this publish — the next rebuild carries these words");
    const push = await run("git", ["push", "--quiet"], rootDir);
    if (push.code !== 0) {
      /* Name the usual suspects (note 307): huge uploads break the push while
         looking like a login problem. GitHub refuses files over 100 MB — one
         long video in data/uploads/ is enough. The words are safe here and
         will go out after the next publish; shrink or remove the big file,
         then publish again (or push by hand to see git's own error). */
      const pushWhy = String((push.err || "") + "\n" + (push.out || "")).trim().split("\n").slice(0, 2).join(" | ").slice(0, 240);
      console.warn("auto-deploy: push failed (offline, login expired, or a file over the host's size limit — check data/uploads/ for videos near/over 100 MB) — the words are safe here and will go out after the next publish" + (pushWhy ? ` (git said: ${pushWhy})` : ""));
      return { skipped: "git push failed" };
    }
    console.log("auto-deploy: new words pushed — the live site updates itself shortly");
    /* Hook + mirror run side by side (seconds, not minutes): the hook's wait
       used to hold the mirror behind it. Both stay best-effort — the main
       push above already went out. */
    try {
      const jobs = [fireDeployHook(rootDir)];
      try {
        const cfg = await readFeedConfig(rootDir);
        if (cfg.mirror && effectiveFeed(cfg)) {
          jobs.push(pushMirror(rootDir, cfg.mirror));
        }
      } catch {
        /* the main push already went out */
      }
      await Promise.allSettled(jobs);
    } catch {
      /* the main push already went out */
    }
    return { pushed: true };
  } catch (err) {
    console.warn("auto-deploy skipped:", err?.message || err);
    return { skipped: "error" };
  }
}

/* Some hosts don't watch git and instead rebuild when a URL is called
   (a "deploy hook" / "build hook" from the host's dashboard). Put that URL
   alone in `deploy-hook.txt` beside package.json and it gets called after
   every successful push. The file is git-ignored: it stays on your computer.
   Absent file, or a bad URL, and this step is silently skipped. */
async function fireDeployHook(rootDir) {
  try {
    const raw = await readFile(path.join(rootDir, "deploy-hook.txt"), "utf8").catch(() => "");
    const url = String(raw).split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) || "";
    if (!url) return { skipped: "no hook" };
    if (!/^https?:\/\/[^\s/\\]+(\/[^\s]*)?$/i.test(url)) {
      console.warn(`auto-deploy: deploy-hook.txt is not a URL ("${url}") — hook not called`);
      return { skipped: "bad url" };
    }
    if (hookSender) {
      await hookSender(url);
    } else if (typeof fetch !== "undefined") {
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 8000) : 0;
      try {
        await fetch(url, { method: "POST", signal: ctrl ? ctrl.signal : undefined });
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    console.log("auto-deploy: deploy hook called");
    return { hooked: true };
  } catch (err) {
    console.warn("auto-deploy: deploy hook failed — the push itself already went out");
    return { skipped: "hook failed" };
  }
}

/* Called after every successful store save; the push goes out DELAY_MS after
   the last one, so a publishing session lands as a single deploy. */
export function notePublished(rootDir, delayMs) {
  if (timers.has(rootDir)) clearTimeout(timers.get(rootDir));
  timers.set(
    rootDir,
    setTimeout(() => pushOnce(rootDir), delayMs == null ? DELAY_MS : delayMs)
  );
}

/* Called on a real publish only (never a mere save): the words push out
   seconds later instead of after the batching minute. A pending batch is
   left to pushOnce, which clears both timers — one push, never two. */
export function notePublishFast(rootDir, delayMs) {
  try {
    if (fastTimers.has(rootDir)) return;
    const wait = typeof delayMs === "number" && delayMs >= 0 ? delayMs : 5000;
    fastTimers.set(
      rootDir,
      setTimeout(() => {
        fastTimers.delete(rootDir);
        pushOnce(rootDir);
      }, wait)
    );
  } catch {
    /* auto-deploy never breaks a publish */
  }
}

export { pushOnce, fireDeployHook };
