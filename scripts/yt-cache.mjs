// yt-cache.mjs — tiny short-TTL cache for the /__yt YouTube read-through.
//
// Why: every livestream poll (office tabs, deployed copies via the office
// door, verify reads) fetches the same watch/channel pages, each up to 3 MB
// with a 6s upstream timeout. With several tabs open the office server
// re-downloaded identical pages many times a minute. A 30s shared cache
// collapses that to one upstream fetch per URL per half minute: live
// detection slips by at most the TTL, which sits well inside the existing
// 45s freshness window, and failures cache only 15s so recovery is fast.
// 200 bodies over 1.5 MB bypass the cache (rare huge pages aren't worth the
// RAM); at most 20 entries (~30 MB worst case, typically ~a few MB).
// Never throws; a broken cache just means fetching as before.

const OK_MS = 30 * 1000;
const FAIL_MS = 15 * 1000;
const MAX_ENTRIES = 20;
const MAX_BODY_BYTES = Math.floor(1.5 * 1024 * 1024);

export function createYtCache() {
  const items = new Map(); // target -> { at, ttl, status, body: Buffer|null, contentType, note }
  function get(target) {
    try {
      const hit = items.get(String(target));
      if (!hit) return null;
      if (Date.now() - hit.at > hit.ttl) {
        items.delete(String(target));
        return null;
      }
      // LRU refresh.
      items.delete(String(target));
      items.set(String(target), hit);
      return hit;
    } catch {
      return null;
    }
  }
  function set(target, entry) {
    try {
      const key = String(target);
      if (items.has(key)) items.delete(key);
      items.set(key, { at: Date.now(), ...entry });
      while (items.size > MAX_ENTRIES) {
        items.delete(items.keys().next().value);
      }
    } catch { /* cache is optional */ }
  }
  function cacheableOk(body) {
    try {
      return Buffer.isBuffer(body) ? body.length <= MAX_BODY_BYTES : Buffer.byteLength(body) <= MAX_BODY_BYTES;
    } catch {
      return false;
    }
  }
  return {
    get,
    setOk: (target, body, contentType) => {
      if (!cacheableOk(body)) return;
      set(target, { ttl: OK_MS, status: 200, body: Buffer.isBuffer(body) ? body : Buffer.from(body), contentType: String(contentType || "text/html; charset=utf-8") });
    },
    setFail: (target, note) => {
      set(target, { ttl: FAIL_MS, status: 502, body: null, contentType: "", note: String(note || "unreachable") });
    },
  };
}
