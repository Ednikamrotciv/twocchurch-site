// set-admin-override.mjs — LEGACY manual helper (automation is primary now).
//
// A dashboard password change (Tools → Office password) is hashed, saved to
// data/admin-hash.json and pushed with the repo automatically — no manual step
// and no Render dashboard edit. This script remains only for the legacy path:
// computing a 64-hex SHA-256 to set as ADMIN_HASH_OVERRIDE by hand (e.g. first
// setup before any dashboard change, or recovery). The password itself must
// NEVER appear in code, git, or the host dashboard; only the hash rides the
// env. With a persistent disk mounted at data/ even this is unnecessary.
//
// Usage:   npm run set-admin-hash
// The password is typed at the prompt (it is never stored anywhere by this
// script) and the script prints the hash plus the exact dashboard steps.

import { createHash } from "node:crypto";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

rl.question("Office admin password (type it, Enter — it is NOT stored anywhere): ", (pw) => {
  try {
    const password = String(pw || "");
    if (!password) {
      console.error("empty password — nothing computed.");
      rl.close();
      process.exitCode = 1;
      return;
    }
    const hash = createHash("sha256").update(password, "utf8").digest("hex");
    console.log("");
    console.log("Your ADMIN_HASH_OVERRIDE value (hash only — the password itself goes nowhere):");
    console.log(hash);
    console.log("");
    console.log("Next steps:");
    console.log("  1. Render dashboard → your service → Environment → add variable:");
    console.log("       key:   ADMIN_HASH_OVERRIDE");
    console.log("       value: the 64-hex line above");
    console.log("  2. Save — the service redeploys and the posture check for");
    console.log('     "Admin login and password protection" turns SECURE.');
    console.log("  3. Clear this terminal scrollback if anyone can see your screen.");
    console.log("Local runs (optional): set the same value as a machine env var, e.g.");
    console.log('  PowerShell:  $env:ADMIN_HASH_OVERRIDE="<hash>"; npm start');
  } catch (err) {
    console.error("could not hash:", err?.message || err);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
});
