/* Live-end watcher (notes 392, 394, 404): intentionally inert — the hook
   itself never writes, files, stamps or toasts. The transport's own
   natural-end effect stamps the stream's end (switch off, session cleared,
   cut at the ended moment, ended-by channel, newest command) — remembered,
   recents-seeded, guest untouched, publish still manual. Only the office's
   manual Stop writes an end with the guest slot cleared; a guest ending
   changes nothing by itself. The hook stays mounted (Admin mounts it) so the
   transport rows keep their shared check, but it never writes. */

export function useAutoStopLive(_enabled = true): null {
  return null;
}
