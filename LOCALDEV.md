# Running the site on your own computer

You need Node.js (v24, see `.nvmrc`) and nothing else.

```sh
npm install   # once
npm run dev   # → http://localhost:5173/  (admin console: /admin)
```

Edits apply in the browser the moment you save (Vite HMR). Sign-in, Publish,
uploads, recent services and the live badge all work in dev — it runs the same
backend the production server runs, so what you see is what the office gets.

First run pulls the Render setup token home and prints it in this terminal
(`RENDER SETUP TOKEN` plus a `copy-paste line` — the same code as the Render
logs): open the `/admin` served by this dev server
(`http://localhost:5173/admin`), choose first-run setup, paste it once, and set
an 8+ character password. Claim ONCE anywhere — you stay signed in here and
the same password syncs to the other copy at once, so every other browser
(including local) asks for the password instead of a token. The security-report PDF carries the same token while
setup is still open.

If dev ever shows a stale or blank page after updating these files, run once:

```sh
npm run clean
```

then `npm run dev` again. (It clears dist/ and Vite's dependency cache.)

## One folder, one update (note 253)

Extract the newest zip, then:

```sh
npm install   # once
npm run dev   # → http://localhost:5173/  (admin console: /admin)
```

That is the whole update procedure — a new update's first boot opens on its
own words by itself, ignoring any older copy's saved cache. Your own unsaved
draft and anything published while offline are kept and behave as before.
Delete old extract folders when you can, so only one copy stays. `npm run
clean` clears dist/ and Vite caches if a page ever looks stale; your words in
`data/` are never touched.

## Updating: backup first, restore after (note 254)

Each update holds visitors on maintenance while the admin stays fully active —
that window is for bringing your words home:

1. Before switching folders: Admin → Tools → **Back up now**. Keep the file.
2. Extract the newest zip, `npm install`, `npm run dev`, sign in at `/admin`.
3. The banner says visitors are waiting: **Restore a backup** opens Tools —
   upload the file (words and photos return as a draft, shaped to the new
   update; anything the update retired is named and left out).
4. Review the site, then **Review and publish** → Publish. The site returns
   exactly as it was, with only the new update's changes new.

## The always-on office computer (and Render)

Editing away from your own computer needs one shared backend behind every copy
(see `DEPLOY.md`, "The office server"):

```sh
npm run build   # → dist/
npm start       # serves dist/ + the backend (or double-click start.bat)
```

Leave that running on the always-on machine. Content is stored in
`data/cms-state.bin` (created on first publish — keep that file to keep your
content); photo/video uploads land in `data/uploads/`.

## Red squiggles in VS Code: "Cannot find module './…'" on every import

That list (ts2307 on every relative import, plus ts7006 knock-ons) means
VS Code's TypeScript server can't see the sibling files — the code itself is
fine. Work through this order:

1. Open the RIGHT folder: File → Open Folder → the `church-site` folder that
   directly holds `package.json`, `tsconfig.json` and `src/`. Opening the
   folder above it, or a half-extracted copy, produces exactly these errors.
   If you extracted the zip inside an old copy, you may have
   `church-site/church-site/` — open the inner one (or move it out and delete
   the old folder, per "One folder, one update" above).
2. Check the files are really there: `src/lib/router.tsx`,
   `src/components/ErrorGuard.tsx`, `src/lib/cms.ts` must sit next to
   `src/App.tsx` on disk. If not, re-extract the newest zip cleanly.
3. Run `npm install` INSIDE that same `church-site` folder (where
   `package.json` lives), then reload: Ctrl+Shift+P → "Developer: Reload
   Window", or "TypeScript: Restart TS Server".

## Security log (WAF + anomaly)

`npm run dev` and `npm start` both run a zero-dependency shield in front of
the server (see `scripts/SECURITY.md`): malicious patterns are blocked before
they reach the code, and every event prints in this terminal with severity +
IP + hint. Potential breaches also auto-write
`data/security-report-latest.pdf`; `npm run security:report` rewrites it on
demand. As a signed-in admin: `/__security/events.json?conn=…` (JSON) and
`/__security/report.pdf?conn=…` (PDF download).
