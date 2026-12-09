// refresh-board.mjs — reprint the 7-area posture board + refresh the
// machine-readable status + latest monitoring PDF, fire-and-forget after an
// admin change (note 455: password change). The operator SEES the new board
// in the terminal without running `npm run security:status` by hand — same
// rows the report prints, same PDF the report writes.
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { runSecurityChecks } from "./security-checks.mjs";

const C = {
  redBg: "\x1b[41m\x1b[37m",
  yellow: "\x1b[33m",
  green: "\x1b[32m",
  grey: "\x1b[90m",
  reset: "\x1b[0m",
};

export function printBoardRows(rows, title) {
  const useColor = !process.env.NO_COLOR;
  console.log(title || " SECURITY POSTURE — 7 areas (refreshed after admin change — no command needed)");
  for (const r of rows || []) {
    const c = r.status === "RED ALERT" ? C.redBg : r.status === "WARNING" ? C.yellow : r.status === "SECURE" ? C.green : C.grey;
    console.log(`  ${(useColor ? c : "")}${String(r.area).slice(0, 42).padEnd(42)} | ${r.status}${(useColor ? C.reset : "")}${r.status === "RED ALERT" ? "  <-- RED ALERT" : ""} — ${String(r.detail).slice(0, 160)}`);
  }
}

export async function refreshBoardNow({ rootDir, secLog = null, print = true } = {}) {
  const ROOT = rootDir || process.cwd();
  const rows = await runSecurityChecks(ROOT);
  if (print !== false) printBoardRows(rows);
  try {
    const dir = process.env.SECURITY_LOG_DIR || path.join(ROOT, "data");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "security-status.json"), JSON.stringify({ at: new Date().toISOString(), rows }, null, 2));
  } catch { /* board already printed; JSON follows on next report */ }
  try {
    if (secLog && typeof secLog.writeLatestPdf === "function") await secLog.writeLatestPdf({ latestOnly: true, quiet: true });
  } catch { /* board + JSON already refreshed */ }
  return rows;
}
