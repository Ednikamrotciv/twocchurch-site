// set-admin-override.mjs — office-password setup (note 446: custom passwords
// never ship in git; the shipped default stays in source per office request).
//
// What it does: hashes the password you type (SHA-256) and
//   1. saves the hash to data/admin-hash.json — a LOCAL disk cache
//      (git-ignored, never pushed), so office restarts recover it with no
//      env edit; then
//   2. prints the same hash plus the exact steps to set it as
//      ADMIN_HASH_OVERRIDE on Render (needed on diskless hosts for a custom
//      password — the local cache wipes with the disk there — and the recovery path everywhere).
//
// The password itself is NEVER stored anywhere by this script, never appears
// in code, git, or the host dashboard; only the hash rides the env or the
// local cache. Run it again any time to rotate (then change it once more from
// the dashboard if you want the store's own copy refreshed too).
//
// Usage:   npm run set-admin-hash
// The password is typed at the prompt (it is NOT stored anywhere by this
// script).

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

rl.question("Office admin password (type it, Enter — it is NOT stored anywhere): ", async (pw) => {
  try {
    const password = String(pw || "");
    if (!password) {
      console.error("empty password — nothing computed.");
      rl.close();
      process.exitCode = 1;
      return;
    }
    const hash = createHash("sha256").update(password, "utf8").digest("hex");
    try {
      const dir = path.join(process.cwd(), "data");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "admin-hash.json"), JSON.stringify({ sha256: hash, at: new Date().toISOString() }));
      console.log("");
      console.log("saved to data/admin-hash.json (LOCAL cache — git-ignored, never pushed).");
      console.log("restart the backend and sign in with this password on this machine.");
    } catch {
      console.error("could not write data/admin-hash.json — use the env var below on this machine too.");
    }
    console.log("");
    console.log("ADMIN_HASH_OVERRIDE value (hash only — the password itself goes nowhere):");
    console.log(hash);
    console.log("");
    console.log("Render (REQUIRED — diskless hosts cannot read the local cache):");
    console.log("  1. Render dashboard → your service → Environment → add variable:");
    console.log('       key:   ADMIN_HASH_OVERRIDE');
    console.log("       value: the 64-hex line above");
    console.log("  2. Save — the service redeploys and the posture check for");
    console.log('     "Admin login and password protection" turns SECURE.');
    console.log("Local runs: with the cache file saved above, nothing else is needed.");
    console.log("Without it (or to override it): set the same value as a machine env var, e.g.");
    console.log('  PowerShell:  $env:ADMIN_HASH_OVERRIDE="<hash>"; npm start');
  } catch (err) {
    console.error("could not hash:", err?.message || err);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
});
