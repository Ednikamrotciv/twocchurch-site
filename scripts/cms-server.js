
/* ============================================================================
   World Overcomers — content server for #/admin

   This block is PUBLIC source. It holds NO credential of any kind: there is
   no shipped password and no shipped password hash. The office password exists
   only as a SHA-256 hash inside the server's private store (data/cms-state.bin,
   git-ignored) and in the dashboard-written data/auth.json beside it — both
   created the moment the office sets the password, never shipped with the code.
   Anyone reading this source learns nothing that signs in.

   FIRST RUN: with no password configured anywhere (empty store, no auth file,
   no ADMIN_HASH_OVERRIDE env), every main-password sign-in is refused and the
   dashboard offers first-run setup instead: the office types the one-time
   setup token the backend printed to its own terminal/log plus a new password
   (8+ characters — its hash rides the repo inside data/auth.json, so prefer
   a long one: short passwords fall easier to offline brute force). The token
   is minted once and shared by every copy until claimed (rides git with the
   deploy like auth.json), and burns on first use; whoever holds the host console (or the
   Render logs) is the office. Claim it ONCE anywhere — the claiming browser
   carries the same password to the other copy at once (local <-> deployed),
   then the next auto-push + rebuild carries it everywhere else by itself.
   Never claim on two copies: the first claim wins and every other copy flips
   to password sign-in by itself.

   WHY IT LOOKS LIKE THIS
   ----------------------
   Handlers get 50 ms of CPU and the runtime is an interpreter, so every byte
   written has to be earned. Measured on this server: JSON.parse is native and
   cheap (~2 ms per 100 KB), but a per-character encode loop costs about
   0.45 us per character. Therefore:

     * Content is stored as ONE BLOB PER SECTION, so publishing an edited
       section only re-encodes that section (usually a few KB, not the whole
       website).
     * Blobs are UTF-16 code units written straight into a Uint16Array view -
       no multi-byte branching, and no TextEncoder (the runtime has neither
       TextEncoder nor TextDecoder).
     * Only sections the office has actually edited are stored here. Anything
       else falls back to the content shipped with the site.

   DURABLE STATE LAYOUT  (state = zero-initialized Uint8Array, kept forever)

     bytes 0        magic 0xC7
     bytes 1        format version (2)
     bytes 2..5     revision              uint32 BE
     bytes 6..13    published at          float64 BE (ms since epoch)
     bytes 14..17   meta length           uint32  (code units)
     bytes 18..21   reserved
     bytes 22..25   section count         uint32
     bytes 26..29   section chars         uint32  (code units, all blobs)
     bytes 30..33   reserved
     bytes 34..     section index: 64 slots x 48 bytes
                      +0  id length (uint16)
                      +2  offset    (uint32, code units from BASE_CHARS)
                      +6  length    (uint32, code units)
                      +10 id bytes  (ASCII, <= 32 chars)

     then section blobs packed in index order (UTF-16 code units) from
     BASE_CHARS (= HEADER / 2), followed by the meta blob (UTF-16):
     JSON { by, log: [ {rev, at, by, note, changed} ], logWiped }.

   When a blob grows or shrinks the tail moves, which is done with
   Uint16Array.copyWithin (a native memmove).
   ========================================================================== */

var MAGIC = 0xc7;
var FMT = 2;
var SLOTS = 64;
var REC = 48;
var HEADER = 34 + SLOTS * REC;
var BASE_CHARS = HEADER / 2;
var MAX_SECTION_CHARS = 200000;
var MAX_LOG = 40;
/* History generation: states stamped with an older generation drop their
   publish log the first time this code loads, then record again. */
var LOG_GEN = 3;
var AUTH_WINDOW = 600000;

/* Admin sessions end after 15 minutes without an admin action (note 433):
   every successful sign-in stamps the connection, and every admin-only door
   below re-stamps it. Public reads never stamp, so an open tab still times
   out. These live only in memory: a new deploy is a new process, and the
   client's deploy-bound session (see cms.ts) signs the office back in.
   The administrator ACCOUNTS themselves (main-password override, sub-admin
   roster, invites, two-factor, main-off switch, password generation) persist
   in the store across every deploy and are never reset by one. */
var SESSION_MS = 15 * 60 * 1000;
var adminLast = new Map();
var seenAdmin = new Set();

/* Sub-admins and one-time invite codes live in the meta blob beside the
   publish log (see writeMeta): a handful of tiny records, so every publish
   re-encodes them for free. Only SHA-256 hashes are ever stored — a password
   or invite code is checked by hashing what the caller sent and comparing. */
/* Main-password sign-in can be retired once named sub-admins exist (the office
   password is shared, sub-admins are not). MAIN_OFF never locks everyone out:
   switching it off needs a sub-admin to exist, deleting the last sub-admin or
   revoking the last invite while it is off is refused, and any signed-in
   sub-admin can switch it back on. */
var MAIN_OFF = false;
var MAX_SUBS = 20;
var MAX_INVITES = 20;
var INVITE_MS = 7 * 24 * 60 * 60 * 1000;

/* NO SHIPPED CREDENTIAL — this stays the empty string in production. There is
   no default password: with no password configured anywhere, main-password
   sign-in is refused outright (see claimSetup below) and the dashboard offers
   first-run setup instead of a login. NEVER put a password hash here: this
   source ships publicly, so any value written here is brute-forceable offline
   by everyone who reads it. The office password lives ONLY in the private
   store (MAIN_HASH, git-ignored) and the dashboard-written data/auth.json —
   both created at setup/change time, never shipped. Kept as a named slot (and
   as the verify-update test seam) so the precedence below reads explicitly;
   security-checks RED-ALERTs any 64-hex value ever placed here. */
var ADMIN_HASH = "";

/* A changed main password is stored as a hash override in the meta blob (see
   writeMeta) — the slot above stays empty forever and is never a fallback.
   Only the hash is ever stored, never the password itself. The dashboard
   change is fully automatic: the office types the new password, the backend
   hashes it (SHA-256, same as sign-in), saves the hash to durable storage,
   and it is authoritative at once. The host persists the same hash to
   data/auth.json (hash + generation only — no password, no TOTP, no roster)
   so the next deploy and every restart retrieve it with no manual hash or env
   work. Minimum 8 characters (prefer a long random secret): the auth file
   rides the repo, so its hash is readable by anyone with repo access. */

/* How many times the main password has been set or changed. Reported with
   every sign-in and content answer so a browser holding the old password signs
   itself out the moment it hears a newer number — no reload, no confusion. */
var PWGEN = 0;
/* Main-office password hash (set at first-run setup, changed from the
   dashboard). Seeded at boot from the durable auth file when the store has
   none (or an older generation), then kept in the store like any account
   state. Never holds the env fallback below — the env is not persisted, so a
   later env edit still takes effect after a state wipe. Only the hash is ever
   stored. */
var MAIN_HASH = "";
/* Legacy protected-env override (set by the host from ADMIN_HASH_OVERRIDE,
   never committed): when a valid 64-hex SHA-256 rides self, it becomes the
   main-password hash when no setup/dashboard hash is stored. It is only a
   fallback now — the durable auth file above already carries the office
   password across sleeps and deploys, so nobody needs to set this. Only a
   hash ever rides here; the plaintext appears nowhere. Normal runs ignore
   this entirely. Kept apart from MAIN_HASH so loadState (which restores the
   setup/dashboard hash) can never wipe it: effective hash is MAIN_HASH ||
   ENV_HASH — and empty when neither is set, in which case main-password
   sign-in is refused until first-run setup runs. */
var ENV_HASH = "";
try {
  if (typeof self.__adminHashOverride === "string" && /^[0-9a-f]{64}$/.test(self.__adminHashOverride)) {
    ENV_HASH = self.__adminHashOverride;
  }
} catch (e) {
  /* an unreadable override must never break boot — the store stands alone */
}
/* Effective main-password hash: setup/dashboard hash wins, then the host env.
   Empty when no password is configured anywhere — no shipped fallback. */
/* First-run setup token: minted once per copy when missing (local AND Render),
   stable across restarts — kept in data/.setup-token until claimed (one file
   that rides git to every copy, see cms-local.mjs), ridden in ahead of this
   source — it never touches source or any answer. The office push converges
   copies onto one token; until then always use a terminal's token on THAT
   SAME copy's /admin. The ONLY
   way to create the first office password (see
   claimSetup): whoever reads the host's own terminal/log (the office) types it
   into the dashboard once, and it burns on first use. */
var SETUP_TOKEN = "";
try {
  if (typeof self.__setupToken === "string" && /^[0-9a-f]{32}$/.test(self.__setupToken)) {
    SETUP_TOKEN = self.__setupToken;
  }
} catch (e) {
  /* an unreadable token must never break boot — setup simply stays closed */
}
function mainHashEffective() {
  return MAIN_HASH || ENV_HASH || ADMIN_HASH;
}
/* True while no office password exists anywhere: main-password sign-in is
   refused, and the dashboard must offer first-run setup instead of a login. */
function needsSetup() {
  return !mainHashEffective();
}

/* Report the durable auth file's contents to the host (see cms-local.mjs):
   hash + generation only. The host writes data/auth.json from this, which is
   what the next deploy and every restart read back. Never holds a password. */
function publishAuthFile() {
  try {
    self.__authFile = JSON.stringify({ mainHash: MAIN_HASH, pwgen: PWGEN });
  } catch (e) {
    /* reporting must never break auth */
  }
}

/* ------------------------------------------------------------------- views */

function dv() {
  return new DataView(state.buffer, state.byteOffset, state.byteLength);
}
function u16() {
  return new Uint16Array(state.buffer, state.byteOffset, state.byteLength >> 1);
}

/* ------------------------------------------------------------------ utf-8 */

/* Only used to hash the (short) admin password. */
function utf8Bytes(str) {
  var out = new Uint8Array(str.length * 3);
  var n = 0;
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) {
      out[n++] = c;
    } else if (c < 0x800) {
      out[n++] = 0xc0 | (c >> 6);
      out[n++] = 0x80 | (c & 63);
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      var c2 = str.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out[n++] = 0xf0 | (cp >> 18);
        out[n++] = 0x80 | ((cp >> 12) & 63);
        out[n++] = 0x80 | ((cp >> 6) & 63);
        out[n++] = 0x80 | (cp & 63);
        i++;
      } else {
        out[n++] = 0xef;
        out[n++] = 0xbf;
        out[n++] = 0xbd;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      out[n++] = 0xef;
      out[n++] = 0xbf;
      out[n++] = 0xbd;
    } else {
      out[n++] = 0xe0 | (c >> 12);
      out[n++] = 0x80 | ((c >> 6) & 63);
      out[n++] = 0x80 | (c & 63);
    }
  }
  return out.subarray(0, n);
}

/* ------------------------------------------------- sha-1 (for totp) */

function sha1Bytes(msg) {
  var H = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
  var bitLen = msg.length * 8;
  var len = msg.length + 9;
  while (len % 64 !== 0) len++;
  var buf = new Uint8Array(len);
  buf.set(msg, 0);
  buf[msg.length] = 0x80;
  var hi = Math.floor(bitLen / 4294967296);
  var lo = bitLen >>> 0;
  buf[len - 8] = (hi >>> 24) & 255;
  buf[len - 7] = (hi >>> 16) & 255;
  buf[len - 6] = (hi >>> 8) & 255;
  buf[len - 5] = hi & 255;
  buf[len - 4] = (lo >>> 24) & 255;
  buf[len - 3] = (lo >>> 16) & 255;
  buf[len - 2] = (lo >>> 8) & 255;
  buf[len - 1] = lo & 255;
  var off, i, w, a, b, c, d, e, f, k, t, x;
  for (off = 0; off < len; off += 64) {
    w = new Array(80);
    for (i = 0; i < 16; i++) {
      w[i] = (buf[off + i * 4] << 24) | (buf[off + i * 4 + 1] << 16) | (buf[off + i * 4 + 2] << 8) | buf[off + i * 4 + 3];
    }
    for (i = 16; i < 80; i++) {
      x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    a = H[0];
    b = H[1];
    c = H[2];
    d = H[3];
    e = H[4];
    for (i = 0; i < 80; i++) {
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      t = ((((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0) >>> 0;
      e = d >>> 0;
      d = c >>> 0;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a >>> 0;
      a = t;
    }
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
  }
  var out = new Uint8Array(20);
  for (i = 0; i < 5; i++) {
    var h = H[i] >>> 0;
    out[i * 4] = (h >>> 24) & 255;
    out[i * 4 + 1] = (h >>> 16) & 255;
    out[i * 4 + 2] = (h >>> 8) & 255;
    out[i * 4 + 3] = h & 255;
  }
  return out;
}

function hmacSha1(key, msg) {
  var k = key.length > 64 ? sha1Bytes(key) : key;
  var block = new Uint8Array(64);
  for (var i = 0; i < k.length; i++) block[i] = k[i];
  var ipad = new Uint8Array(64);
  var opad = new Uint8Array(64);
  for (i = 0; i < 64; i++) {
    ipad[i] = block[i] ^ 0x36;
    opad[i] = block[i] ^ 0x5c;
  }
  var inner = new Uint8Array(64 + msg.length);
  inner.set(ipad, 0);
  inner.set(msg, 64);
  var mid = sha1Bytes(inner);
  var outer = new Uint8Array(84);
  outer.set(opad, 0);
  outer.set(mid, 64);
  return sha1Bytes(outer);
}

var B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Decode(s) {
  var acc = 0;
  var bits = 0;
  var out = [];
  for (var i = 0; i < s.length; i++) {
    var v = B32_ALPHABET.indexOf(s.charAt(i));
    if (v < 0) return null;
    acc = acc * 32 + v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push(Math.floor(acc / Math.pow(2, bits)) & 255);
      acc = acc % Math.pow(2, bits);
    }
  }
  return out;
}

/* Six-digit authenticator code for a base32 secret at a 30-second step. */
function hotpCode(key, counter) {
  var msg = new Uint8Array(8);
  var c = counter;
  for (var i = 7; i >= 0; i--) {
    msg[i] = c % 256;
    c = Math.floor(c / 256);
  }
  var h = hmacSha1(key, msg);
  var o = h[19] & 15;
  var v = ((h[o] & 127) * 16777216) + (h[o + 1] * 65536) + (h[o + 2] * 256) + h[o + 3];
  var s = String(v % 1000000);
  while (s.length < 6) s = "0" + s;
  return s;
}

/* True when `code` is the current, previous or next 30-second code — the
   slack covers phone/server clock drift either way. */
function totpCheck(secret, code) {
  if (typeof secret !== "string" || !/^[A-Z2-7]{32}$/.test(secret)) return false;
  if (typeof code !== "string" || !/^[0-9]{6}$/.test(code)) return false;
  var key = base32Decode(secret);
  if (!key || !key.length) return false;
  var step = Math.floor(Date.now() / 30000);
  for (var d = -1; d <= 1; d++) {
    if (hotpCode(key, step + d) === code) return true;
  }
  return false;
}

/* ---------------------------------------------------------------- sha-256 */

function sha256Hex(input) {
  var K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

  var msg = utf8Bytes(input);
  var len = msg.length;
  var total = ((len + 9 + 63) >> 6) << 6;
  var buf = new Uint8Array(total);
  buf.set(msg, 0);
  buf[len] = 0x80;
  var bits = len * 8;
  var hi = Math.floor(bits / 4294967296);
  var lo = bits >>> 0;
  buf[total - 8] = (hi >>> 24) & 255;
  buf[total - 7] = (hi >>> 16) & 255;
  buf[total - 6] = (hi >>> 8) & 255;
  buf[total - 5] = hi & 255;
  buf[total - 4] = (lo >>> 24) & 255;
  buf[total - 3] = (lo >>> 16) & 255;
  buf[total - 2] = (lo >>> 8) & 255;
  buf[total - 1] = lo & 255;

  var w = new Uint32Array(64);
  for (var chunk = 0; chunk < total; chunk += 64) {
    for (var t = 0; t < 16; t++) {
      var p = chunk + t * 4;
      w[t] = ((buf[p] << 24) | (buf[p + 1] << 16) | (buf[p + 2] << 8) | buf[p + 3]) >>> 0;
    }
    for (t = 16; t < 64; t++) {
      var w15 = w[t - 15], w2 = w[t - 2];
      var s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      var s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (t = 0; t < 64; t++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ (~e & g);
      var temp1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e;
      e = (d + temp1) >>> 0;
      d = c; c = b; b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
  }
  var hex = "";
  for (var k = 0; k < 8; k++) {
    var v = H[k].toString(16);
    hex += v.length === 8 ? v : ("00000000" + v).slice(-8);
  }
  return hex;
}

/* --------------------------------------------------------- blob read/write */

function writeString(str, charOffset) {
  var view = u16();
  for (var i = 0; i < str.length; i++) view[charOffset + i] = str.charCodeAt(i);
}

function readString(charOffset, len) {
  if (len <= 0) return "";
  var view = u16();
  var out = "";
  var CHUNK = 4096;
  for (var i = 0; i < len; i += CHUNK) {
    var end = i + CHUNK < len ? i + CHUNK : len;
    out += String.fromCharCode.apply(null, view.subarray(charOffset + i, charOffset + end));
  }
  return out;
}

/* ------------------------------------------------------------ durable state */

var REV = 0, AT = 0, BY = "";
/* The code update the published content was last blessed from (note 249:
   visitors wait on maintenance until a publish from the newest code). */
var NOTES = 0;
/* Deploy lock (no numbers): opaque ID of the copy the last publish/bless came from. */
var PUBLISH_DEPLOY = "";
function validDeployId(v) { return typeof v === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : ""; }
/* The code word a publish was blessed from (publish reaches everywhere): every
   publish stamps the word of the copy that blessed it, so answers attest even
   when the host never told us its own word. Admin-only, format-checked — the
   same trust the published words already ride on. */
var PUBLISH_CODE = "";
function validCodeWord(v) { return typeof v === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(v) ? v : ""; }
/* The attested word, newest first: the last publish's own stamp beats the
   host's word; a missing word still proves nothing, exactly as before. */
function publishCodeWord() { return PUBLISH_CODE || (typeof self.__codeWord === "string" ? self.__codeWord : ""); }
var LOG = [];
/* Deleted-content rollback (72h): every publish/adoption/undo that replaces
   words keeps the replaced sections' previous values here, and every trashed
   upload, removed sub-admin or withdrawn invite keeps a pointer here — so the
   History panel can put any deletion back within 72 hours. Entries prune by
   age (72h), count and total size on every write; the button vanishes
   client-side at the same age and the server refuses expired ids. Kept in the
   meta blob (no state-layout change); growth is reserved in each writer's
   free-space check, and an oversize entry is skipped rather than failing the
   publish. Entry shapes:
     {id, at, rev, by, kind:"publish"|"restore", note, sections:{id:prev|null}}
     {id, at, rev, by, kind:"delete", note, files:[{name, trash}]}
     {id, at, rev, by, kind:"delete-admin", note, sub:{name, hash}}
     {id, at, rev, by, kind:"invite", note, invite:{name, codeHash}} */
var ROLLBACKS = [];
var ROLLBACK_MS = 72 * 3600 * 1000;
var MAX_ROLLBACKS = 15;
var MAX_ROLLBACK_CHARS = 600000;
var MAX_RB_ENTRY_CHARS = 300000;
var rbSeq = 0;
/* In-progress multi-batch publish: the replaced values accumulate here across
   batches (only the first batch marks `first`) and finalize on the last
   batch. Abandoned when the store runs tight — the publish still lands. */
var openRb = null;
function stateFree() {
  try {
    return state.length - (HEADER + (SECTION_CHARS + META_CHARS) * 2);
  } catch (e) {
    return 0;
  }
}
function rbSectionsChars(sections) {
  var n = 0;
  try {
    for (var k in sections) {
      if (Object.prototype.hasOwnProperty.call(sections, k)) {
        var v = sections[k];
        n += (v === null || v === undefined ? 8 : String(v).length + 40);
      }
    }
  } catch (e) {}
  return n;
}
function pruneRollbacks(now) {
  try {
    var kept = [];
    var n = 0;
    for (var i = 0; i < ROLLBACKS.length && kept.length < MAX_ROLLBACKS; i++) {
      var e = ROLLBACKS[i];
      if (!e || typeof e.at !== "number" || !(e.at > 0) || now - e.at > ROLLBACK_MS) continue;
      n += rbSectionsChars(e.sections || {});
      if (n > MAX_ROLLBACK_CHARS) break;
      kept.push(e);
    }
    ROLLBACKS = kept;
  } catch (e) {
    ROLLBACKS = [];
  }
}
function cleanRbSections(raw) {
  var out = {};
  var n = 0;
  if (!raw || typeof raw !== "object") return null;
  for (var id in raw) {
    if (!Object.prototype.hasOwnProperty.call(raw, id)) continue;
    if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return null;
    var v = raw[id];
    if (v !== null && v !== undefined) {
      if (typeof v !== "string" || v.length > MAX_SECTION_CHARS) return null;
      try {
        var parsed = JSON.parse(v);
        if (parsed === null || typeof parsed !== "object") return null;
      } catch (e) {
        return null;
      }
      out[id] = v;
    } else {
      out[id] = null;
    }
    if (++n > SLOTS) return null;
  }
  if (!n) return null;
  return out;
}
function cleanRbFiles(raw) {
  var out = [];
  if (!raw || !raw.length) return null;
  for (var i = 0; i < raw.length && out.length < 30; i++) {
    var f = raw[i];
    if (!f || typeof f.name !== "string" || typeof f.trash !== "string") return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(f.name)) return null;
    if (!/^[0-9]{10,25}-[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(f.trash)) return null;
    if (f.trash.slice(f.trash.indexOf("-") + 1) !== f.name) return null;
    out.push({ name: f.name, trash: f.trash });
  }
  if (!out.length) return null;
  return out;
}
function cleanRollbacks(raw) {
  var out = [];
  if (!raw || !raw.length) return out;
  var now = Date.now();
  for (var i = 0; i < raw.length && out.length < MAX_ROLLBACKS; i++) {
    var e = raw[i];
    if (!e || typeof e !== "object") continue;
    if (typeof e.at !== "number" || !(e.at > 0) || now - e.at > ROLLBACK_MS) continue;
    if (typeof e.id !== "string" || !/^[0-9]{10,25}:[0-9]{1,12}:[0-9]{1,12}$/.test(e.id)) continue;
    var kind = e.kind;
    if (kind !== "publish" && kind !== "restore" && kind !== "delete" && kind !== "delete-admin" && kind !== "invite") continue;
    var item = {
      id: e.id,
      at: Math.floor(e.at),
      rev: typeof e.rev === "number" ? Math.floor(e.rev) : 0,
      by: typeof e.by === "string" ? e.by.slice(0, 60) : "",
      kind: kind,
      note: typeof e.note === "string" ? e.note.slice(0, 160) : "",
    };
    if (kind === "publish" || kind === "restore") {
      var secs = cleanRbSections(e.sections);
      if (!secs) continue;
      item.sections = secs;
    } else if (kind === "delete") {
      var files = cleanRbFiles(e.files);
      if (!files) continue;
      item.files = files;
    } else if (kind === "delete-admin") {
      if (!e.sub || !validSubName(e.sub.name) || typeof e.sub.hash !== "string" || !/^[0-9a-f]{64}$/.test(e.sub.hash)) continue;
      item.sub = { name: e.sub.name, hash: e.sub.hash };
    } else {
      if (!e.invite || !validSubName(e.invite.name) || typeof e.invite.codeHash !== "string" || !/^[0-9a-f]{64}$/.test(e.invite.codeHash)) continue;
      item.invite = { name: e.invite.name, codeHash: e.invite.codeHash };
    }
    out.push(item);
  }
  return out;
}
/* Display name for a History row by a signed-in conn: sub-admins show their
   roster name, the main admin shows the office ("Admin" in the panel). */
function actorBy(conn) {
  try {
    var who = adminIds.get(conn.id);
    if (who && who.role === "sub" && who.name) return String(who.name).slice(0, 60);
  } catch (e) {}
  return "";
}
function actorRole(conn) {
  try {
    var who = adminIds.get(conn.id);
    if (who && who.role === "sub") return "sub";
  } catch (e) {}
  return "main";
}
/* Every admin state-change lands in the shared History: publishes, undos,
   rollbacks, file deletes/restores, roster and security changes. kind:
   publish | delete | admin | restore. rb/rbKind mark entries the panel can
   put back within 72h (sections | files | roster | invite). byOverride names
   the actor when the publish stamp (BY) is not theirs — roster and security
   changes by the main admin show as the office ("Admin" in the panel). */
function noteLog(kind, note, conn, rb, rbKind, byOverride) {
  try {
    var entry = {
      rev: REV,
      at: Date.now(),
      by: byOverride !== undefined ? String(byOverride).slice(0, 60) : (actorBy(conn) || BY),
      role: actorRole(conn),
      note: String(note == null ? "" : note).slice(0, 160),
      changed: [],
      kind: kind,
    };
    if (rb) {
      entry.rb = rb;
      entry.rbKind = rbKind;
    }
    LOG.unshift(entry);
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
  } catch (e) {}
}
/* The office's latest on-air answer (note 318, memory-only): the deployed
   server cannot read YouTube itself (bot-walled datacenter IPs get a login
   wall with no live marker), but the office copy can — so a signed-in office
   tab reports each definitive answer here and visitors read it back. A
   restart clears it and the office re-reports within a poll. */
var LIVE_REPORT = null;
var REPORT_RELAY_MS = 150_000;
/* Server-side relay gate (note 368): the server is the one choke point every
   bundle version reads through, so it enforces what no old tab can be trusted
   with. A stored answer is relayed only while it is fresh on the SERVER clock
   (a closed tab's last word dies here for every version at once — old bundles
   without a freshness check can never play a dead report again) and only when
   its reporter runs the published update or newer (NOTES is the newest update
   any publish or adoption claimed; an outdated tab's answers — once a wrong
   video id mid-service — never steer this site again, even while that tab is
   still open). A gated-out answer is dropped from the store on read. Before
   the first publish (NOTES 0) any fresh answer still flows, so the office can
   prove a broadcast end to end on a new copy. */
function reportRelayable(rep, floor, now) {
  if (!rep || typeof rep !== "object") return false;
  var at = Number(rep.at) || 0;
  var notes = Math.floor(Number(rep.notes) || 0);
  if (!(at > 0) || now - at > REPORT_RELAY_MS) return false;
  if (floor > 0 && notes < floor) return false;
  return true;
}
function gatedReport() {
  if (!reportRelayable(LIVE_REPORT, NOTES, Date.now())) {
    if (LIVE_REPORT) LIVE_REPORT = null;
    return null;
  }
  return LIVE_REPORT;
}
/* The publish before this one: {at, rev, sections} — one undo, inside about
   15 minutes of the publish (note 291). A publish always deletes the one
   before it as the live words; this copy only lives long enough to take it
   back, then clears off the server. Kept in the meta blob, so no state-layout
   change was needed. */
var PREV = null;
var UNDO_MS = 15 * 60 * 1000;
/* @twocorg arrives ready (note 352): stored words keep whatever channel the
   office last published — debugging handles included — across every update.
   The first boot of this update moves a non-@twocorg channel to @twocorg
   once (see below); the flag rides the meta blob so a later intentional edit
   is never touched — the field stays editable. */
var CH_READY = false;
/* Recents + slides arrive clean (note 360): take-offs from a debugging
   channel and slide uploads from it are cleared once (see below); the flag
   rides the meta blob so later office work is never touched. */
var MEDIA_CLEAN = false;
/* This update overrides the last one (note 362): the stamp below carries the update
   number itself (see the boot block), so the whole clear re-runs once per update — one-shot
   ever-flags from older updates can never catch later drift. */
var OVERRIDE_CLEAN = 0;
/* Welcome lock (this fix): the box must never sit blank — a stored slides
   section left empty or foreign (the empty era, a stray publish) becomes the
   lone welcome card, once per store (flag rides the meta blob, same pattern).
   Later office slides are never touched. */
var WELCOME_LOCK = false;
/* Set while loading a state stamped with an older history generation: the
   record is forgotten and the clean state is written back at once. */
var FRESH_GEN = false;
var INDEX = [];          /* [{id, off, len}] in packing order */
var SECTIONS = {};       /* id -> JSON string */
var META_CHARS = 0;
var SECTION_CHARS = 0;

function readIndex(view) {
  var n = view.getUint32(22, false);
  var out = [];
  for (var i = 0; i < n && i < SLOTS; i++) {
    var o = 34 + i * REC;
    var idLen = view.getUint16(o, false);
    var id = "";
    for (var c = 0; c < idLen && c < 32; c++) id += String.fromCharCode(state[o + 10 + c]);
    if (!id) continue;
    out.push({ id: id, off: view.getUint32(o + 2, false), len: view.getUint32(o + 6, false) });
  }
  return out;
}

function totalSectionChars() {
  var sum = 0;
  for (var i = 0; i < INDEX.length; i++) sum += INDEX[i].len;
  return sum;
}

function writeHeader() {
  var view = dv();
  state[0] = MAGIC;
  state[1] = FMT;
  view.setUint32(2, REV, false);
  view.setFloat64(6, AT, false);
  view.setUint32(14, META_CHARS, false);
  view.setUint32(18, 0, false);
  view.setUint32(22, INDEX.length, false);
  view.setUint32(26, SECTION_CHARS, false);
  view.setUint32(30, 0, false);
  for (var i = 0; i < INDEX.length; i++) {
    var entry = INDEX[i];
    var o = 34 + i * REC;
    view.setUint16(o, entry.id.length, false);
    view.setUint32(o + 2, entry.off, false);
    view.setUint32(o + 6, entry.len, false);
    for (var c = 0; c < entry.id.length; c++) state[o + 10 + c] = entry.id.charCodeAt(c) & 127;
  }
}

/* The previous publish only counts when it is shaped right (note 291) —
   anything else is forgotten, never restored. */
function cleanPrev(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.at !== "number" || typeof raw.rev !== "number") return null;
  var secs = raw.sections;
  if (!secs || typeof secs !== "object") return null;
  var out = {};
  var n = 0;
  for (var id in secs) {
    if (!Object.prototype.hasOwnProperty.call(secs, id)) continue;
    if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return null;
    var v = secs[id];
    if (typeof v !== "string" || v.length > MAX_SECTION_CHARS) return null;
    try {
      var parsed = JSON.parse(v);
      if (parsed === null || typeof parsed !== "object") return null;
    } catch (e) {
      return null;
    }
    out[id] = v;
    if (++n > SLOTS) return null;
  }
  if (!n) return null;
  return { at: raw.at, rev: Math.floor(raw.rev), sections: out };
}

/* The previous publish, if still inside its ~15-minute undo window. Expired
   means forgotten on the spot (lazy expiry: enforced on every read and every
   write, so nothing expired is ever served or kept). */
function livePrev(now) {
  if (!PREV) return null;
  if (typeof PREV.at !== "number" || now - PREV.at > UNDO_MS) {
    PREV = null;
    return null;
  }
  return PREV;
}

function undoLeftSec(now) {
  var p = livePrev(now);
  if (!p) return 0;
  var left = Math.ceil((UNDO_MS - (now - p.at)) / 1000);
  return left > 0 ? left : 0;
}

function writeMeta() {
  var meta = JSON.stringify({ by: BY, log: LOG, logGen: LOG_GEN, subs: SUBS, invites: INVITES, totp: TOTP, mainOff: MAIN_OFF, mainHash: MAIN_HASH, pwgen: PWGEN, notes: NOTES, prev: PREV, chReady: CH_READY, mediaClean: MEDIA_CLEAN, overrideClean: OVERRIDE_CLEAN, welcomeLock: WELCOME_LOCK, publishDeploy: PUBLISH_DEPLOY, publishCode: PUBLISH_CODE, rollbacks: ROLLBACKS });
  META_CHARS = meta.length;
  writeString(meta, BASE_CHARS + SECTION_CHARS);
  /* The header carries META_CHARS: without this, an admin-only change (an
     invite, a sub-admin, two-factor) would sit in state with a stale length,
     and the next load would read a truncated blob and wipe the publish log
     with it. */
  writeHeader();
}

/* Sub-admin roster. SUBS = [{name, hash, at}], INVITES = [{name, codeHash, at}].
   Loaded from the meta blob (missing in older state means none yet), saved by
   writeMeta. Invite codes expire and are pruned whenever they are read. */
var SUBS = [];
var INVITES = [];

function validSubName(name) {
  return typeof name === "string" && /^[A-Za-z][A-Za-z0-9 .'\-]{0,39}$/.test(name);
}
function cleanSubs(raw) {
  var out = [];
  if (raw && raw.length) {
    for (var i = 0; i < raw.length && out.length < MAX_SUBS; i++) {
      var s = raw[i];
      if (s && validSubName(s.name) && typeof s.hash === "string" && /^[0-9a-f]{64}$/.test(s.hash)) {
        out.push({ name: s.name, hash: s.hash, at: typeof s.at === "number" ? s.at : 0 });
      }
    }
  }
  return out;
}
function pruneInvites(now) {
  var kept = [];
  for (var i = 0; i < INVITES.length; i++) {
    if (typeof INVITES[i].at === "number" && now - INVITES[i].at < INVITE_MS) kept.push(INVITES[i]);
  }
  INVITES = kept;
}
function cleanInvites(raw, now) {
  var out = [];
  if (raw && raw.length) {
    for (var i = 0; i < raw.length && out.length < MAX_INVITES; i++) {
      var v = raw[i];
      if (v && validSubName(v.name) && typeof v.codeHash === "string" && /^[0-9a-f]{64}$/.test(v.codeHash)) {
        if (typeof v.at === "number" && now - v.at < INVITE_MS) out.push({ name: v.name, codeHash: v.codeHash, at: v.at });
      }
    }
  }
  return out;
}
function nameTaken(name) {
  var i;
  for (i = 0; i < SUBS.length; i++) if (SUBS[i].name === name) return true;
  for (i = 0; i < INVITES.length; i++) if (INVITES[i].name === name) return true;
  return false;
}

/* Main-admin two-factor: TOTP = { secret (base32), backups ([sha256 hex]) } or
   null. The secret is made by the office's own browser (real randomness) and
   only stored after a code proves the authenticator app reads it. */
var TOTP = null;
var BACKUP_COUNT = 10;

function cleanTotp(raw) {
  if (!raw || typeof raw.secret !== "string" || !/^[A-Z2-7]{32}$/.test(raw.secret)) return null;
  var kept = [];
  if (raw.backups && raw.backups.length) {
    for (var i = 0; i < raw.backups.length && kept.length < BACKUP_COUNT; i++) {
      if (typeof raw.backups[i] === "string" && /^[0-9a-f]{64}$/.test(raw.backups[i])) kept.push(raw.backups[i]);
    }
  }
  var out = { secret: raw.secret, backups: kept };
  if (typeof raw.q === "string" && raw.q.length > 0 && raw.q.length <= 120 &&
      typeof raw.qhash === "string" && /^[0-9a-f]{64}$/.test(raw.qhash)) {
    out.q = raw.q;
    out.qhash = raw.qhash;
  }
  return out;
}
/* The way back in without the authenticator: a security question only the
   office can answer. Answers match loosely — trimmed, lowercased, whitespace
   collapsed — and only the hash is ever stored. (Single-use spare codes came
   before the question and are still honoured when present, but no new ones
   are made.) */
function normAnswer(s) {
  return String(s == null ? "" : s).trim().toLowerCase().replace(/\s+/g, " ");
}
/* "answer", "spare:<index>", or "" — never consumes anything. */
function fallbackKind(typed) {
  if (!TOTP) return "";
  if (TOTP.qhash && sha256Hex(normAnswer(typed)) === TOTP.qhash && normAnswer(typed)) return "answer";
  var cleaned = cleanCode(typed);
  if (cleaned) {
    var digest = sha256Hex(cleaned);
    for (var i = 0; i < TOTP.backups.length; i++) {
      if (TOTP.backups[i] === digest) return "spare:" + i;
    }
  }
  return "";
}
/* Authenticator and backup codes arrive typed by hand — spaces and dashes are
   formatting, not content. */
function cleanCode(s) {
  return String(s).replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
}

function loadState() {
  if (state.length < HEADER) return;
  var view = dv();
  if (state[0] !== MAGIC || state[1] !== FMT) return;
  REV = view.getUint32(2, false);
  AT = view.getFloat64(6, false);
  META_CHARS = view.getUint32(14, false);
  INDEX = readIndex(view);
  SECTION_CHARS = totalSectionChars();
  if ((BASE_CHARS + SECTION_CHARS + META_CHARS) * 2 > state.length) {
    INDEX = [];
    META_CHARS = 0;
    SECTION_CHARS = 0;
    return;
  }
  var meta = META_CHARS ? readString(BASE_CHARS + SECTION_CHARS, META_CHARS) : "";
  try {
    var parsed = JSON.parse(meta);
    BY = typeof parsed.by === "string" ? parsed.by : "";
    /* Clean start: anything recorded under an older generation is forgotten —
       the log, the version counter and the last-published stamp — so the next
       publish is recorded as version 1 with no past. */
    if (parsed.logGen !== LOG_GEN) {
      LOG = [];
      BY = "";
      ROLLBACKS = [];
      openRb = null;
            NOTES = 0; // note 301: a new history generation is unreviewed — visitors wait until the office publishes
    PUBLISH_DEPLOY = "";
    PUBLISH_CODE = "";
      REV = 0;
      AT = 0;
      FRESH_GEN = true;
    } else if (parsed.log && parsed.log.length) {
      LOG = parsed.log;
    } else {
      LOG = [];
    }
    SUBS = cleanSubs(parsed.subs);
    INVITES = cleanInvites(parsed.invites, Date.now());
    TOTP = cleanTotp(parsed.totp);
    MAIN_OFF = !!(parsed && parsed.mainOff);
    MAIN_HASH = typeof parsed.mainHash === "string" && /^[0-9a-f]{64}$/.test(parsed.mainHash) ? parsed.mainHash : "";
    PWGEN = typeof parsed.pwgen === "number" && parsed.pwgen >= 0 ? Math.floor(parsed.pwgen) : 0;
    NOTES = typeof parsed.notes === "number" && parsed.notes >= 0 ? Math.floor(parsed.notes) : 0;
    PREV = cleanPrev(parsed.prev);
    ROLLBACKS = cleanRollbacks(parsed.rollbacks);
    pruneRollbacks(Date.now());
    CH_READY = parsed.chReady === true;
    MEDIA_CLEAN = parsed.mediaClean === true;
    OVERRIDE_CLEAN = typeof parsed.overrideClean === "number" && parsed.overrideClean > 0 ? Math.floor(parsed.overrideClean) : 0;
    WELCOME_LOCK = parsed.welcomeLock === true;
    PUBLISH_DEPLOY = validDeployId(parsed.publishDeploy);
    PUBLISH_CODE = validCodeWord(parsed.publishCode);
  } catch (e) {
    NOTES = 0;
    BY = "";
    LOG = [];
    ROLLBACKS = [];
    openRb = null;
    SUBS = [];
    INVITES = [];
    TOTP = null;
    MAIN_OFF = false;
    MAIN_HASH = "";
    PWGEN = 0;
    PREV = null;
    CH_READY = false;
    MEDIA_CLEAN = false;
    OVERRIDE_CLEAN = 0;
    WELCOME_LOCK = false;
    PUBLISH_DEPLOY = "";
    PUBLISH_CODE = "";
  }
  SECTIONS = {};
  for (var i = 0; i < INDEX.length; i++) {
    SECTIONS[INDEX[i].id] = readString(BASE_CHARS + INDEX[i].off, INDEX[i].len);
  }
  if (FRESH_GEN) {
    FRESH_GEN = false;
    writeMeta();
    writeHeader();
  }
}

/* Write one section blob (value === null clears it).
   Returns an error string, or "" on success. Pass defer=true to skip the
   trailing writeMeta/writeHeader when a caller writes several sections and
   flushes once at the end (publish, adopts, undo, rollback) — the bytes on
   disk are identical, with one meta re-encode instead of one per section. */
function setSection(id, value, defer) {
  var found = -1;
  for (var i = 0; i < INDEX.length; i++) {
    if (INDEX[i].id === id) {
      found = i;
      break;
    }
  }
  var oldLen = found >= 0 ? INDEX[found].len : 0;
  var newText = value === null ? "" : value;
  var newLen = newText.length;
  if (newLen > MAX_SECTION_CHARS) return "too-big";
  if (newLen === 0 && found < 0) return "";

  var at = found >= 0 ? INDEX[found].off : SECTION_CHARS;
  var delta = newLen - oldLen;
  var tailEnd = SECTION_CHARS + META_CHARS;
  if (delta !== 0) {
    u16().copyWithin(BASE_CHARS + at + oldLen + delta, BASE_CHARS + at + oldLen, BASE_CHARS + tailEnd);
  }
  if (newLen > 0) writeString(newText, BASE_CHARS + at);

  if (found >= 0) {
    if (newLen === 0) {
      INDEX.splice(found, 1);
      delete SECTIONS[id];
    } else {
      INDEX[found].len = newLen;
      SECTIONS[id] = newText;
    }
  } else {
    INDEX.push({ id: id, off: at, len: newLen });
    SECTIONS[id] = newText;
  }
  for (var j = 0; j < INDEX.length; j++) {
    if (INDEX[j].off > at) INDEX[j].off += delta;
  }
  SECTION_CHARS = totalSectionChars();
  if (defer !== true) {
    writeMeta();
    writeHeader();
  }
  return "";
}

loadState();

/* Durable auth seed (the zero-manual-step password carry): the host reads
   data/auth.json (written on every setup and every dashboard password change,
   committed by auto-push) and rides it here as self.__authSeed before this
   code runs. A diskless sleep or a fresh deploy boots with an empty store —
   the seed restores the office password then, with no hash typed and no env
   edited. Newer generation wins either way, so a running store newer than the
   file is never downgraded; the host syncs the file back up to the store after
   boot. Hash only, never a password. A copy with no seed, no store hash and
   no env override has no password at all: sign-in is refused until first-run
   setup (claimSetup) creates one. */
try {
  var __seed = null;
  try { __seed = self.__authSeed; } catch (e) { __seed = null; }
  if (__seed && typeof __seed === "object") {
    var __sHash = String((__seed && __seed.mainHash) || "").toLowerCase();
    var __sGen = (__seed && typeof __seed.pwgen === "number" && __seed.pwgen >= 0) ? Math.floor(__seed.pwgen) : 0;
    if (/^[0-9a-f]{64}$/.test(__sHash)) {
      if (!MAIN_HASH || __sGen > PWGEN) {
        MAIN_HASH = __sHash;
        PWGEN = __sGen;
        try { writeMeta(); writeHeader(); } catch (e) {}
      }
    }
  }
} catch (e) {
  /* a bad seed must never break boot — the store stands as loaded */
}
publishAuthFile();

/* A stored handle clears once, on the first boot of this update, on every copy that runs
   it — no reset tap, no retype, and restoring it must not re-put a handle in
   the field. A pasted livestream link is kept exactly as it was. Empty stays empty (fresh copies read
   the church fallback by themselves), and the
   CH_READY flag above means a later intentional edit is never touched. No
   stamp, no rev bump, no publish: the office still publishes to bless the
   update, and that publish refreshes the recents from @twocorg. */
try {
  if (!CH_READY) {
    CH_READY = true;
    var readyObj = null;
    try { readyObj = JSON.parse(SECTIONS.live || ""); } catch (e) { readyObj = null; }
    if (readyObj && typeof readyObj === "object" && !Array.isArray(readyObj)) {
      var readyCh = String(readyObj.youtubeChannel || "").trim().replace(/@@+/g, "@").replace(/\s+/g, "");
      var readyIsLink = /(?:[?&]v=|youtu\.be\/|youtube\.com\/(?:live|embed|shorts|watch|v)\/)[\w-]{11}/.test(readyCh) || /^[\w-]{11}$/.test(readyCh);
      if (readyCh && !readyIsLink) {
        readyObj.youtubeChannel = "";
        setSection("live", JSON.stringify(readyObj));
      }
    }
    writeMeta();
    writeHeader();
  }
} catch (e) {
  /* a failed clear must never break boot — the console still stands */
}

/* Recents + slides arrive clean (note 360): the office asked for every
   take-off cleared and the slide uploads gone, with only the welcome card
   left like the older update. The first boot of this update clears stored
   take-offs (`live.hiddenReplays`) and plants the lone welcome card over any
   stored slides section that is not exactly it — once, on every copy that
   runs it, no stamp, no rev bump, no publish. A later take-off or a new
   slide is never touched (MEDIA_CLEAN above); a store with no slides
   section keeps none (the fallback already shows the welcome card). */
var WELCOME_SLIDE_360 = [{ id: "welcome-home", image: "https://user.uploads.dev/file/ec157920014fb49a718f07e297b665c4.jpg", headline: "Welcome home", line: "First Sunday or fiftieth — there is a seat here with your name on it.", cta: "Plan your visit", link: "/visit", design: "auto", active: true }];
try {
  if (!MEDIA_CLEAN) {
    MEDIA_CLEAN = true;
    try {
      var live360 = JSON.parse(SECTIONS.live || "null");
      if (live360 && typeof live360 === "object" && !Array.isArray(live360) && Array.isArray(live360.hiddenReplays) && live360.hiddenReplays.length) {
        live360.hiddenReplays = [];
        setSection("live", JSON.stringify(live360));
      }
    } catch (e) {
      /* a broken live section is the restore's work, not ours */
    }
    try {
      if (typeof SECTIONS.slides === "string") {
        var slides360 = JSON.parse(SECTIONS.slides);
        var onlyWelcome = Array.isArray(slides360) && slides360.length === 1 && slides360[0] && typeof slides360[0] === "object" && String(slides360[0].id || "") === "welcome-home";
        if (!onlyWelcome) setSection("slides", JSON.stringify(WELCOME_SLIDE_360));
      }
    } catch (e) {
      try { setSection("slides", JSON.stringify(WELCOME_SLIDE_360)); } catch (e2) {}
    }
    writeMeta();
    writeHeader();
  }
} catch (e) {
  /* a failed clear must never break boot — the console still stands */
}

/* This update overrides the last one (notes 362, 386): one-shot flags from older
   updates (351/352's channel move, 360's media clear) can never run again, so
   anything that drifted since — a restored debugging channel, a stray stream
   link, re-hidden take-offs, re-added slides — would ride along forever. The
   stamp carries the update number itself, so the first boot of THIS update (and
   every future one) re-runs the whole clear once, on every copy that runs it:
   stored channel back to @twocorg, stray youtubeId dropped, take-offs cleared,
   any slides but the lone welcome card replanted — and since note 386 the
   temporary guest channel too, so every fix arrives fresh, new and clean. No
   stamp, no rev bump, no publish — later office work is never touched. */
var OVERRIDE_NO_414 = 414;
try {
  if (OVERRIDE_CLEAN !== OVERRIDE_NO_414) {
    OVERRIDE_CLEAN = OVERRIDE_NO_414;
    try {
      // PINNED-PRESERVATION (reliable-livestream fix): the stored livestream
      // configuration survives sleep/restart/redeploy untouched. Fill the
      // channel default only when missing/empty; never overwrite an admin
      // value, never clear youtubeId/pinned/guest/hiddenReplays. The admin's
      // published selection is changed ONLY by an explicit Publish.
      var live414 = JSON.parse(SECTIONS.live || "null");
      if (live414 && typeof live414 === "object" && !Array.isArray(live414)) {
        var touched414 = false;
        var ch414raw = String(live414.youtubeChannel || "").trim().replace(/@@+/g, "@").replace(/\s+/g, "");
        var ch414IsLink = /(?:[?&]v=|youtu\.be\/|youtube\.com\/(?:live|embed|shorts|watch|v)\/)[\w-]{11}/.test(ch414raw) || /^[\w-]{11}$/.test(ch414raw);
        if (!ch414raw) { /* empty watches the church — stays empty */ }
        else if (!ch414IsLink) { live414.youtubeChannel = ""; touched414 = true; }
        else if (ch414raw !== String(live414.youtubeChannel || "")) { live414.youtubeChannel = ch414raw; touched414 = true; }
        if (touched414) setSection("live", JSON.stringify(live414));
      } else if (SECTIONS.live === undefined) {
        try { setSection("live", JSON.stringify({ youtubeChannel: "" })); } catch (e2) {}
      }
    } catch (e) {
      /* a broken live section is the restore's work, not ours */
    }
    try {
      if (typeof SECTIONS.slides === "string") {
        var slides414 = JSON.parse(SECTIONS.slides);
        var onlyWelcome414 = Array.isArray(slides414) && slides414.length === 1 && slides414[0] && typeof slides414[0] === "object" && String(slides414[0].id || "") === "welcome-home";
        if (!onlyWelcome414) setSection("slides", JSON.stringify(WELCOME_SLIDE_360));
      }
    } catch (e) {
      try { setSection("slides", JSON.stringify(WELCOME_SLIDE_360)); } catch (e2) {}
    }
    writeMeta();
    writeHeader();
  }
} catch (e) {
  /* a failed clear must never break boot — the console still stands */
}

/* Welcome lock (this fix): the box must never sit blank on local or deploy.
   Any stored slides section that is not exactly the lone welcome card (left
   empty or foreign) becomes it — once per store, no stamp, no rev bump, no
   publish. A store with no slides section keeps none (the code default and
   the seed already show the welcome card), and later office slides are never
   touched. */
try {
  if (!WELCOME_LOCK) {
    WELCOME_LOCK = true;
    try {
      if (typeof SECTIONS.slides === "string") {
        var slidesLock = JSON.parse(SECTIONS.slides);
        var onlyWelcomeLock = Array.isArray(slidesLock) && slidesLock.length === 1 && slidesLock[0] && typeof slidesLock[0] === "object" && String(slidesLock[0].id || "") === "welcome-home";
        if (!onlyWelcomeLock) setSection("slides", JSON.stringify(WELCOME_SLIDE_360));
      }
    } catch (e) {
      try { setSection("slides", JSON.stringify(WELCOME_SLIDE_360)); } catch (e2) {}
    }
    writeMeta();
    writeHeader();
  }
} catch (e) {
  /* a failed lock must never break boot — the console still stands */
}

/* Clean deploys keep accounts (note 433): with clean-deploy.txt beside
   package.json the host boots this build fresh — welcome-home slide only, no
   former publish staged, no former undo — but administrator accounts are
   application data, not code: the main-password override, sub-admin roster,
   invites, two-factor, main-off switch and password generation all survive.
   Only the published words, stamps, log, undo and history reset. Set by the
   host (cms-local.mjs) before this code runs; idempotent while the flag file
   is present (cleared words stay cleared); normal boots never enter here.
   The office Recover restores the words afterwards, and the first Publish
   consumes the flag as before. */
try {
  if (typeof self.__cleanDeploy !== "undefined" && self.__cleanDeploy) {
    INDEX = [];
    SECTIONS = {};
    SECTION_CHARS = 0;
    REV = 0;
    AT = 0;
    BY = "";
    LOG = [];
    PREV = null;
    NOTES = 0;
    PUBLISH_DEPLOY = "";
    PUBLISH_CODE = "";
    writeMeta();
    writeHeader();
  }
} catch (e) {
  /* a failed clear must never break boot — the console still stands */
}

/* --------------------------------------------------------------- authority */

var admins = new Set();
/* Which admin each live connection signed in as: id -> {role, name}. Needed so
   deleting a sub-admin signs their live sessions out too (a bare id set could
   not say whose connection to drop). */
var adminIds = new Map();
var connFails = new Map();
var netFails = new Map();
/* Step one of a two-factor sign-in: the main password checked out on this
   connection and the code is still owed. Stamped so a stale note dies. */
var pending2fa = new Map();
var PENDING_2FA_MS = 5 * 60 * 1000;

function isMain(conn) {
  if (!admins.has(conn.id)) return false;
  var ident = adminIds.get(conn.id);
  return !!ident && ident.role === "main";
}
function isSub(conn) {
  if (!admins.has(conn.id)) return false;
  var ident = adminIds.get(conn.id);
  return !!ident && ident.role === "sub";
}

/* Single main-admin session: only one live main admin at a time. True when
   another connection holds a live (unexpired) main session. Expired mains
   are evicted here so a stale tab never blocks the office. Sub-admins are
   untouched — they stay concurrent. */
function otherMainLive(exceptId) {
  var now = Date.now();
  var found = false;
  try {
    adminIds.forEach(function (ident, id) {
      if (id === exceptId) return;
      if (!ident || ident.role !== "main") return;
      if (!admins.has(id)) return;
      var last = null;
      try { last = adminLast.get(id); } catch (e) {}
      if (last && now - last <= SESSION_MS) {
        found = true;
      } else {
        /* Expired or unstamped — free the slot. */
        try { admins.delete(id); } catch (e) {}
        try { adminIds.delete(id); } catch (e) {}
        try { adminLast.delete(id); } catch (e) {}
        try { pending2fa.delete(id); } catch (e) {}
        try { seenAdmin.delete(id); } catch (e) {}
      }
    });
  } catch (e) {}
  return found;
}

/* Re-stamp this conn's admin session (a successful sign-in or admin action).
   Bookkeeping must never break auth. */
function touchAdmin(conn) {
  try {
    adminLast.set(conn.id, Date.now());
    seenAdmin.add(conn.id);
    if (adminLast.size > 3000) adminLast.clear();
    if (seenAdmin.size > 3000) seenAdmin.clear();
  } catch (e) {
    /* bookkeeping must never break auth */
  }
}

/* True while this conn holds a live (unexpired) admin session. Read-only:
   reports without stamping, so background polls never extend idleness. */
function sessionLive(conn) {
  try {
    var last = adminLast.get(conn.id);
    return admins.has(conn.id) && !!last && Date.now() - last <= SESSION_MS;
  } catch (e) {
    return false;
  }
}

/* "" = this conn holds a live admin session (activity re-stamped); otherwise
   the refusal to send. The first refusal after a 15-minute idle says
   idle-expired so the office knows WHY the publish failed; later ones say
   unauthorized like any stranger. */
function sessionDeny(conn) {
  try {
    var last = adminLast.get(conn.id);
    if (admins.has(conn.id) && last && Date.now() - last <= SESSION_MS) {
      touchAdmin(conn);
      return "";
    }
  } catch (e) {
    /* fall through to the refusal */
  }
  if (admins.has(conn.id) || seenAdmin.has(conn.id)) {
    var seen = false;
    try {
      seen = seenAdmin.has(conn.id);
    } catch (e) {}
    admins.delete(conn.id);
    adminIds.delete(conn.id);
    try {
      adminLast.delete(conn.id);
    } catch (e) {}
    try {
      pending2fa.delete(conn.id);
    } catch (e) {}
    try {
      seenAdmin.delete(conn.id);
    } catch (e) {}
    return seen ? "idle-expired" : "unauthorized";
  }
  return "unauthorized";
}

function connectKey(conn) {
  return conn.net && conn.net.length > 2 ? conn.net[2] : 0;
}

function allowAttempt(conn) {
  var now = Date.now();
  var c = connFails.get(conn.id);
  if (c && now - c.t < AUTH_WINDOW && c.n >= 5) return false;
  var n = netFails.get(connectKey(conn));
  if (n && now - n.t < AUTH_WINDOW && n.n >= 40) return false;
  return true;
}

function noteFail(map, key) {
  var now = Date.now();
  var entry = map.get(key);
  if (!entry || now - entry.t > AUTH_WINDOW) {
    entry = { n: 0, t: now };
    map.set(key, entry);
  }
  entry.n++;
  if (map.size > 3000) map.clear();
}

function ok(extra) {
  var out = { ok: true };
  for (var k in extra) out[k] = extra[k];
  return JSON.stringify(out);
}
function fail(err) {
  return JSON.stringify({ ok: false, err: err });
}

/* ------------------------------------------- shared draft (multi-admin) */
/* One admin's unsaved work is every admin's: staged sections live here in memory
   and ride data/.draft-share.json via the host (best-effort — a restart without
   the file just means no shared draft until someone stages again). Published
   words never read this; Publish still carries each tab's own draft. */
var DRAFT_SHARE = { rev: 0, at: 0, by: "", sections: {}, writers: {} };
try {
  var __dseed = typeof self.__draftShareSeed === "string" ? self.__draftShareSeed : "";
  if (__dseed) {
    var __dsp = JSON.parse(__dseed);
    if (__dsp && typeof __dsp === "object" && __dsp.sections && typeof __dsp.sections === "object") {
      var __dsk = Object.keys(__dsp.sections);
      if (__dsk.length <= SLOTS) {
        var __dok = true, __dtot = 0, __dsid, __dsv, __dpi;
        for (__dpi = 0; __dpi < __dsk.length; __dpi++) {
          __dsid = __dsk[__dpi];
          __dsv = __dsp.sections[__dsid];
          if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(__dsid) || typeof __dsv !== "string" || !__dsv.length || __dsv.length > MAX_SECTION_CHARS) { __dok = false; break; }
          __dtot += __dsv.length;
          if (__dtot > 2 * 1024 * 1024) { __dok = false; break; }
          try { var __dpj = JSON.parse(__dsv); if (__dpj === null || typeof __dpj !== "object") { __dok = false; break; } } catch (e) { __dok = false; break; }
        }
        if (__dok) {
          DRAFT_SHARE.rev = Math.floor(Number(__dsp.rev) || 0);
          DRAFT_SHARE.at = Math.floor(Number(__dsp.at) || 0);
          DRAFT_SHARE.by = String(__dsp.by || "").slice(0, 60);
          DRAFT_SHARE.sections = __dsp.sections;
          DRAFT_SHARE.writers = (__dsp.writers && typeof __dsp.writers === "object") ? __dsp.writers : {};
        }
      }
    }
  }
} catch (e) { /* corrupt seed — start empty */ }
function persistDraftShare() {
  try {
    if (typeof self.__persistDraftShare === "function") self.__persistDraftShare(JSON.stringify(DRAFT_SHARE));
  } catch (e) { /* best-effort only */ }
}

/* ------------------------------------------------------------------- events */

self.onopen = function (info) {
  try {
    info.conn.subscribe("content");
    try { info.conn.subscribe("draft"); } catch (e) {}
  } catch (e) {
    /* best-effort nudge channel */
  }
};

self.onclose = function (info) {
  admins.delete(info.conn.id);
  adminIds.delete(info.conn.id);
  try {
    adminLast.delete(info.conn.id);
  } catch (e) {}
  try {
    seenAdmin.delete(info.conn.id);
  } catch (e) {}
  pending2fa.delete(info.conn.id);
  connFails.delete(info.conn.id);
};

self.onmessage = function () {};

self.rpc = {
  getContent: function (info) {
    var parts = [];
    for (var i = 0; i < INDEX.length; i++) {
      parts.push(JSON.stringify(INDEX[i].id) + ":" + SECTIONS[INDEX[i].id]);
    }
    /* Reading also enforces the undo window (note 291): an expired previous
       publish clears off the server here if nothing else got to it first. */
    var now = Date.now();
    var hadPrev = !!PREV;
    var left = undoLeftSec(now);
    if (hadPrev && !PREV) {
      writeMeta();
      writeHeader();
    }
    return ok({
      rev: REV,
      at: AT,
      by: BY,
      notes: NOTES,
      publishDeploy: PUBLISH_DEPLOY,
      /* Same-code attestation (office request: a Publish clears the notice on
         live AND local): the word this backend runs, so an unstamped copy
         can prove a witnessed publish came from its own running code.
         Empty when the host never told us — which proves nothing. */
      code: publishCodeWord(),
      sections: "{" + parts.join(",") + "}",
      log: LOG,
      /* Live session only (note 433): background polls report, never stamp —
         an idle tab reads signed out here even before its next publish. */
      admin: sessionLive(info.conn),
      pwgen: PWGEN,
      undoLeft: left,
    });
  },

  /* Freshness stamp (note 384): the tiny rev/notes/at answer every connected
     tab asks on the short cadence, so a publish whose socket shout was missed
     still lands within the half minute on every copy. Public read — it names
     no words, only whether the words moved. `words` counts the stored
     sections (note 427: the server-authoritative notice), so a waiting copy
     can lift on the stamp alone without pulling the whole content. */
  contentRev: function (info) {
    return ok({ rev: REV, notes: NOTES, publishDeploy: PUBLISH_DEPLOY, at: AT, code: publishCodeWord(), words: INDEX.length });
  },

  /* File-door guard (uploads, restores, deletes): true only for a live admin
     session on this connection. A 15-minute-idle conn reports false, so the
     file doors stop with the session. Public read — it names no words, only
     whether this conn may write. Reads report, never stamp. */
  checkAdmin: function (info) {
    return ok({ admin: sessionLive(info.conn) });
  },

  /* Office-reported on-air answer (note 318): reads are public (visitors ask
     every check); writes take an admin connection (the signed-in office tab).
     Only strict, recent answers are kept — anything else is refused, never
     stored — so a stale tab, a wrong channel or a forged video id can never
     put words on the visitors' screen. */
  /* Shared draft staging (multi-admin): any signed-in admin's unsaved sections
     stage here; every other admin on this backend adopts them (last writer wins
     per section; a tab's own unsaved edits are never overwritten client-side).
     Same shape validation as publish (ids, parse-to-object, per-section and
     total caps) — bodies ride the publish-family WAF lane. */
  stageDraft: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.sections !== "object" || payload.sections === null) return fail("bad-payload");
    var ids = [];
    var id;
    for (id in payload.sections) {
      if (Object.prototype.hasOwnProperty.call(payload.sections, id)) ids.push(id);
    }
    if (!ids.length) return fail("empty");
    if (ids.length > 24) return fail("too-many");
    var i, value, total = 0;
    for (i = 0; i < ids.length; i++) {
      id = ids[i];
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return fail("bad-id");
      value = payload.sections[id];
      if (typeof value !== "string" || !value.length || value.length > MAX_SECTION_CHARS) return fail("bad-value");
      total += value.length;
      if (total > 2 * 1024 * 1024) return fail("too-large");
      try {
        var sparsed = JSON.parse(value);
        if (sparsed === null || typeof sparsed !== "object") return fail("bad-value");
      } catch (e) {
        return fail("bad-value");
      }
    }
    var now = Date.now();
    var who = "";
    try {
      var sident = adminIds.get(info.conn.id);
      who = (sident && sident.name) || "";
    } catch (e) {}
    if (!who) who = typeof payload.by === "string" ? payload.by.slice(0, 60) : "";
    for (i = 0; i < ids.length; i++) {
      DRAFT_SHARE.sections[ids[i]] = payload.sections[ids[i]];
      DRAFT_SHARE.writers[ids[i]] = { by: who, at: now };
    }
    /* Bound the scratchpad: oldest-staged sections drop first. */
    try {
      var allk = Object.keys(DRAFT_SHARE.sections);
      if (allk.length > SLOTS) {
        allk.sort(function (a, b) {
          var ta = 0, tb = 0;
          try { ta = DRAFT_SHARE.writers[a] ? DRAFT_SHARE.writers[a].at : 0; } catch (e) {}
          try { tb = DRAFT_SHARE.writers[b] ? DRAFT_SHARE.writers[b].at : 0; } catch (e) {}
          return ta - tb;
        });
        while (allk.length > SLOTS) {
          var sdrop = allk.shift();
          delete DRAFT_SHARE.sections[sdrop];
          delete DRAFT_SHARE.writers[sdrop];
        }
      }
    } catch (e) { /* bounding never breaks a stage */ }
    DRAFT_SHARE.rev += 1;
    DRAFT_SHARE.at = now;
    DRAFT_SHARE.by = who;
    persistDraftShare();
    try {
      pubsub.publish("draft", JSON.stringify({ drev: DRAFT_SHARE.rev, at: now, by: who }));
    } catch (e) { /* a missed nudge is harmless: clients poll */ }
    return ok({ drev: DRAFT_SHARE.rev, at: now });
  },
  /* Read the shared draft (multi-admin): admin-only, read-only (never stamps,
     so background polls cannot extend idleness). */
  getSharedDraft: function (info) {
    try {
      if (!sessionLive(info.conn)) return fail("denied");
    } catch (e) {
      return fail("denied");
    }
    return ok({ drev: DRAFT_SHARE.rev, at: DRAFT_SHARE.at, by: DRAFT_SHARE.by, sections: DRAFT_SHARE.sections, writers: DRAFT_SHARE.writers });
  },
  liveReport: function (info, raw) {
    if (!raw) return ok({ report: gatedReport() });
    var liveDeny = sessionDeny(info.conn);
    if (liveDeny) return fail(liveDeny === "unauthorized" ? "denied" : liveDeny);
    var rep;
    try {
      rep = JSON.parse(raw);
    } catch (e) {
      return fail("bad-report");
    }
    if (!rep || typeof rep !== "object") return fail("bad-report");
    var target = String(rep.target || "").slice(0, 300);
    if (!/^https:\/\/(www\.youtube\.com|youtube\.com|m\.youtube\.com|youtu\.be)\//.test(target)) return fail("bad-report");
    if (rep.state !== "live" && rep.state !== "off") return fail("bad-report");
    var videoId = String(rep.videoId || "");
    if (videoId && !/^[\w-]{11}$/.test(videoId)) return fail("bad-report");
    var channelId = String(rep.channelId || "");
    if (channelId && !/^UC[\w-]{20,24}$/.test(channelId)) return fail("bad-report");
    /* The reporter's own update (note 333): readers only trust their own
       update's reports, so mixed-version office tabs cannot steer each other. */
    var notes = Math.floor(Number(rep.notes) || 0);
    if (!Number.isFinite(notes) || notes < 0) notes = 0;
    var title = String(rep.title || "").slice(0, 200);
    var checkedAt = Number(rep.checkedAt) || 0;
    var now = Date.now();
    if (!(checkedAt > 0) || checkedAt > now + 5 * 60 * 1000 || now - checkedAt > 10 * 60 * 1000) return fail("bad-report");
    LIVE_REPORT = { target: target, state: rep.state, videoId: videoId, title: title, channelId: channelId, checkedAt: checkedAt, at: now, notes: notes };
    return ok({ stored: true });
  },

  /* Live-follow adoption (note 344): the office backend's own minute loop
     writes the live site's newer words here with the per-boot token (see
     cms-local.mjs) — never the admin password, which the backend does not
     know. Same validation and the same write path as publish (space check,
     undo snapshot, stamp, history, live nudge); the history names the live
     office author with note "from the live site". Over plain HTTP this door
     additionally opens to loopback remotes only (see serve.mjs and
     vite-cms-backend.mjs) — the token alone is already unguessable and never
     leaves the process. */
  adoptLive: function (info, raw) {
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload !== "object") return fail("bad-payload");
    if (typeof self.__adoptToken !== "string" || !self.__adoptToken) return fail("denied");
    if (payload.token !== self.__adoptToken) return fail("denied");
    if (!payload.sections || typeof payload.sections !== "object") return fail("empty");
    var ids = [];
    var id;
    for (id in payload.sections) {
      if (Object.prototype.hasOwnProperty.call(payload.sections, id)) ids.push(id);
    }
    if (!ids.length) return fail("empty");
    if (ids.length > SLOTS) return fail("too-many");
    var notes = typeof payload.notes === "number" && payload.notes >= 0 && payload.notes <= 999999 ? Math.floor(payload.notes) : 0;
    var deploy = validDeployId(payload.deploy);
    var i, value;
    for (i = 0; i < ids.length; i++) {
      id = ids[i];
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return fail("bad-id");
      value = payload.sections[id];
      if (typeof value !== "string" || value.length > MAX_SECTION_CHARS) return fail("bad-value");
      try {
        var parsed = JSON.parse(value);
        if (parsed === null || typeof parsed !== "object") return fail("bad-value");
      } catch (e) {
        return fail("bad-value");
      }
    }
    var free = state.length - (HEADER + (SECTION_CHARS + META_CHARS) * 2);
    for (i = 0; i < ids.length; i++) {
      value = payload.sections[ids[i]];
      if (typeof value === "string") free -= value.length * 2;
    }
    if (!PREV) free -= SECTION_CHARS * 2 + 1024;
    if (free < 8192) return fail("no-space");
    var undoSnap = null;
    if (ids.length) {
      var keep = {};
      for (var k in SECTIONS) {
        if (Object.prototype.hasOwnProperty.call(SECTIONS, k)) keep[k] = SECTIONS[k];
      }
      if (Object.keys(keep).length) undoSnap = { at: 0, rev: REV, sections: keep };
    }
    REV += 1;
    AT = Date.now();
    BY = typeof payload.by === "string" ? payload.by.slice(0, 60) : "";
    /* Same stale-tab guard as publish: the words adopt, but only a
       same-or-newer update may move the deploy and code. */
    var notesAdvanceAdopt = notes >= NOTES;
    if (notes > NOTES) NOTES = notes;
    if (notesAdvanceAdopt && typeof deploy === "string" && deploy && (ids.length || notes)) PUBLISH_DEPLOY = deploy;
    var acode = validCodeWord(payload.code);
    if (notesAdvanceAdopt && acode && (ids.length || notes)) PUBLISH_CODE = acode;
    var changed = [];
    for (i = 0; i < ids.length && i < 24; i++) changed.push(ids[i]);
    /* 72h rollback for adopted words too: the live site's publish may have
       deleted something the office wants back. Skip-if-tight like publish. */
    var rbIdLive = "";
    try {
      var rbSecs = {};
      var rbCostLive = 0;
      for (i = 0; i < ids.length; i++) {
        var rbid = ids[i];
        var rbprev = Object.prototype.hasOwnProperty.call(SECTIONS, rbid) ? SECTIONS[rbid] : null;
        var rbc = rbprev === null ? 8 : (String(rbprev).length + 40);
        if (rbCostLive + rbc > MAX_RB_ENTRY_CHARS) break;
        rbSecs[rbid] = rbprev;
        rbCostLive += rbc;
      }
      if (Object.keys(rbSecs).length && stateFree() - (rbCostLive * 2 + 1024) >= 8192) {
        rbSeq += 1;
        var rbEntryLive = {
          id: String(AT) + ":" + String(REV) + ":" + String(rbSeq),
          at: AT,
          rev: REV,
          by: BY,
          kind: "publish",
          note: "from the live site",
          sections: rbSecs,
        };
        ROLLBACKS.unshift(rbEntryLive);
        pruneRollbacks(Date.now());
        rbIdLive = rbEntryLive.id;
      }
    } catch (e) {}
    var who = adminIds.get(info.conn.id);
    var adoptEntry = {
      rev: REV,
      at: AT,
      by: BY,
      role: who && who.role === "sub" ? "sub" : "main",
      note: "from the live site",
      changed: changed,
      kind: "publish",
    };
    if (rbIdLive) {
      adoptEntry.rb = rbIdLive;
      adoptEntry.rbKind = "sections";
    }
    LOG.unshift(adoptEntry);
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    for (i = 0; i < ids.length; i++) {
      var err = setSection(ids[i], payload.sections[ids[i]], true);
      if (err) { writeMeta(); writeHeader(); return fail(err); }
    }
    if (undoSnap) {
      undoSnap.at = AT;
      PREV = undoSnap;
    }
    writeMeta();
    writeHeader();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on their next sync */
    }
    return ok({ adopted: ids });
  },

  /* Feed-follow adoption (publish-at-once): the live box's own loop writes
     the office mirror's newer words here with the per-boot token — same door
     as adoptLive (token + loopback at the http doors). Unlike adoptLive it
     never bumps the revision or the clock: the stamp stays the feed's own, so
     the office never re-adopts what it just published and the two loops
     cannot chase each other. Same validation otherwise; the live nudge goes
     out when words actually move. */
  adoptFeed: function (info, raw) {
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload !== "object") return fail("bad-payload");
    if (typeof self.__adoptToken !== "string" || !self.__adoptToken) return fail("denied");
    if (payload.token !== self.__adoptToken) return fail("denied");
    if (!payload.sections || typeof payload.sections !== "object") return fail("empty");
    var ids = [];
    var id;
    for (id in payload.sections) {
      if (Object.prototype.hasOwnProperty.call(payload.sections, id)) ids.push(id);
    }
    if (!ids.length) return fail("empty");
    if (ids.length > SLOTS) return fail("too-many");
    var notes = typeof payload.notes === "number" && payload.notes >= 0 && payload.notes <= 999999 ? Math.floor(payload.notes) : 0;
    var deploy = validDeployId(payload.deploy);
    var at = typeof payload.at === "number" && isFinite(payload.at) && payload.at > 0 ? Math.floor(payload.at) : 0;
    var i, value;
    for (i = 0; i < ids.length; i++) {
      id = ids[i];
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return fail("bad-id");
      value = payload.sections[ids[i]];
      if (typeof value !== "string" || value.length > MAX_SECTION_CHARS) return fail("bad-value");
      try {
        var parsed = JSON.parse(value);
        if (parsed === null || typeof parsed !== "object") return fail("bad-value");
      } catch (e) {
        return fail("bad-value");
      }
    }
    var free = state.length - (HEADER + (SECTION_CHARS + META_CHARS) * 2);
    for (i = 0; i < ids.length; i++) {
      value = payload.sections[ids[i]];
      if (typeof value === "string") free -= value.length * 2;
    }
    if (free < 8192) return fail("no-space");
    for (i = 0; i < ids.length; i++) {
      var err = setSection(ids[i], payload.sections[ids[i]], true);
      if (err) { writeMeta(); writeHeader(); return fail(err); }
    }
    /* Same stale-tab guard as publish: the words adopt, but only a
       same-or-newer update may move the deploy and code. */
    var notesAdvanceFeed = notes >= NOTES;
    if (notes > NOTES) NOTES = notes;
    if (at > 0) AT = at;
    BY = typeof payload.by === "string" ? payload.by.slice(0, 60) : "";
    if (notesAdvanceFeed && typeof deploy === "string" && deploy && (ids.length || notes)) PUBLISH_DEPLOY = deploy;
    var fcode = validCodeWord(payload.code);
    if (notesAdvanceFeed && fcode && (ids.length || notes)) PUBLISH_CODE = fcode;
    /* The mirror adoption is admin-visible history too — with the same 72h
       rollback as any publish. Never bumps the revision or the clock (see
       above); the id carries the wall clock for the 72h expiry. */
    var rbIdFeed = "";
    try {
      var rbSecsFeed = {};
      var rbCostFeed = 0;
      for (i = 0; i < ids.length; i++) {
        var rbidF = ids[i];
        var rbprevF = Object.prototype.hasOwnProperty.call(SECTIONS, rbidF) ? SECTIONS[rbidF] : null;
        var rbcF = rbprevF === null ? 8 : (String(rbprevF).length + 40);
        if (rbCostFeed + rbcF > MAX_RB_ENTRY_CHARS) break;
        rbSecsFeed[rbidF] = rbprevF;
        rbCostFeed += rbcF;
      }
      if (Object.keys(rbSecsFeed).length && stateFree() - (rbCostFeed * 2 + 1024) >= 8192) {
        rbSeq += 1;
        var rbNowFeed = Date.now();
        var rbEntryFeed = {
          id: String(rbNowFeed) + ":" + String(REV) + ":" + String(rbSeq),
          at: rbNowFeed,
          rev: REV,
          by: BY,
          kind: "publish",
          note: "from the public mirror",
          sections: rbSecsFeed,
        };
        ROLLBACKS.unshift(rbEntryFeed);
        pruneRollbacks(rbNowFeed);
        rbIdFeed = rbEntryFeed.id;
      }
    } catch (e) {}
    var whoFeed = null;
    try { whoFeed = adminIds.get(info.conn.id); } catch (e) {}
    var feedEntry = {
      rev: REV,
      at: typeof at === "number" && at > 0 ? at : Date.now(),
      by: BY,
      role: whoFeed && whoFeed.role === "sub" ? "sub" : "main",
      note: "from the public mirror",
      changed: ids.slice(0, 24),
      kind: "publish",
    };
    if (rbIdFeed) {
      feedEntry.rb = rbIdFeed;
      feedEntry.rbKind = "sections";
    }
    LOG.unshift(feedEntry);
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    writeMeta();
    writeHeader();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on their next sync */
    }
    return ok({ adopted: ids });
  },

  /* First-run setup: public read, one bit. True while no office password
     exists anywhere (empty store, no auth file, no env override) — the
     dashboard shows the setup screen instead of the login when this is true.
     Names no credential; rate-limited like login so it cannot be used as an
     oracle any faster than the login itself. */
  setupStatus: function (info) {
    if (!allowAttempt(info.conn)) return fail("rate");
    return ok({ needsSetup: needsSetup() });
  },

  /* Create the FIRST office password (no session exists yet, so the session
     cannot be the proof — the stable setup token is). Takes {token,
     password}: the token the backend printed to its own terminal/log, and a
     8..128-character password the backend hashes itself (SHA-256, same as
     sign-in) — no pre-hashed field is accepted here, so a short password
     cannot slip past the length rule. Refused once a password exists
     ("already-set": change it from the dashboard instead), refused without
     the live token ("bad-token": only the host console ever holds it), and
     the token burns on first success (a reboot before claiming keeps the
     same token). Guessing
     is rate-limited like login (5 tries per connection, 40 per network per
     10 minutes over a 128-bit token: infeasible). On success the claimer
     signs straight in as the main admin — or earns only the second step when
     two-factor is already on, exactly like a password sign-in. The hash is
     stored, published to the host's data/auth.json (see publishAuthFile), and
     the generation bumps, so the next deploy and every restart sign in with
     this password and offer no second setup. Claim ONCE anywhere: the
     claiming browser carries the same password to the other copy at once,
     and the auto-push + rebuild carries it everywhere else by itself —
     never claim setup on two copies with different passwords. */
  claimSetup: function (info, raw) {
    if (!allowAttempt(info.conn)) return fail("rate");
    var bad = function (err) {
      noteFail(connFails, info.conn.id);
      noteFail(netFails, connectKey(info.conn));
      return fail(err);
    };
    if (mainHashEffective()) return bad("already-set");
    if (!SETUP_TOKEN) return bad("no-token");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return bad("bad-payload");
    }
    if (!payload || typeof payload.token !== "string") return bad("bad-token");
    /* Pasted whole terminal lines, stray spaces, or capitals must not fail —
       and neither must a terminal that WRAPPED mid-token (the paste then
       carries a newline inside the code, so no 32-hex run survives): first
       look for a 32-hex run (clean token or whole-line paste), else drop
       every non-hex character and take the trailing code (the banner prints
       the token last, so a wrapped paste still ends with it). A forged token
       still fails — only the exact live token passes. */
    var pastedLower = String(payload.token || "").toLowerCase();
    var tokenRun = /[0-9a-f]{32}/.exec(pastedLower);
    var pastedToken = tokenRun ? tokenRun[0] : pastedLower.replace(/[^0-9a-f]/g, "").slice(-32);
    if (pastedToken !== SETUP_TOKEN) return bad("bad-token");
    if (!payload || typeof payload.password !== "string" || payload.password.length < 8 || payload.password.length > 128) return bad("bad-password");
    SETUP_TOKEN = "";
    var firstHash = "";
    try {
      firstHash = sha256Hex(payload.password);
    } catch (e) {
      return bad("bad-password");
    }
    try { payload.password = ""; } catch (e) {}
    MAIN_HASH = firstHash;
    PWGEN++;
    noteLog("admin", "Set the office password (first setup)", info.conn, null, null, "");
    writeMeta();
    publishAuthFile();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on next load */
    }
    if (TOTP) {
      pending2fa.set(info.conn.id, Date.now());
      if (pending2fa.size > 3000) pending2fa.clear();
      return ok({ role: "main", needCode: true, q: TOTP.q || "" });
    }
    admins.add(info.conn.id);
    adminIds.set(info.conn.id, { role: "main", name: "" });
    touchAdmin(info.conn);
    return ok({ role: "main", pwgen: PWGEN });
  },

  login: function (info, raw) {
    if (!allowAttempt(info.conn)) return fail("rate");
    /* Either box opens whichever account matches — a sub-admin password works
       in the main box and the office password works in the sub-admin box. Only
       a tie needs the location: the same text cannot serve two accounts at
       once, so the sub-admin box looks at sub-admins first and the main box at
       the office password first. `raw` is the password itself (older bundles)
       or JSON {password, want} (want "sub" from the sub-admin box). */
    var password = raw;
    var wantSub = false;
    if (typeof raw === "string" && raw.charAt(0) === "{") {
      try {
        var asked = JSON.parse(raw);
        if (asked && typeof asked.password === "string") {
          password = asked.password;
          wantSub = asked.want === "sub";
        }
      } catch (e) {}
    }
    if (typeof password !== "string" || !password) {
      noteFail(connFails, info.conn.id);
      noteFail(netFails, connectKey(info.conn));
      return fail("denied");
    }
    var digest = sha256Hex(password);
    var mainMatch = digest === mainHashEffective();
    var i, subIdx = -1;
    for (i = 0; i < SUBS.length; i++) {
      if (SUBS[i].hash === digest) {
        subIdx = i;
        break;
      }
    }
    /* The main admin's password (the office's authenticator, unchanged). With
       two-factor on it only earns the second step, never the keys — and once
       the main sign-in is retired it earns nothing at all. */
    var openMain = function () {
      if (MAIN_OFF) {
        noteFail(connFails, info.conn.id);
        noteFail(netFails, connectKey(info.conn));
        return fail("denied");
      }
      /* One main admin at a time: a live main session elsewhere refuses a
         second sign-in until it signs out or idles out (15 min). Not a
         guessing failure — no rate-limit burn. */
      if (otherMainLive(info.conn.id)) return fail("main-active");
      if (TOTP) {
        pending2fa.set(info.conn.id, Date.now());
        if (pending2fa.size > 3000) pending2fa.clear();
        return ok({ role: "main", needCode: true, q: TOTP.q || "" });
      }
      admins.add(info.conn.id);
      adminIds.set(info.conn.id, { role: "main", name: "" });
      touchAdmin(info.conn);
      return ok({ role: "main", pwgen: PWGEN });
    };
    var openSub = function () {
      admins.add(info.conn.id);
      adminIds.set(info.conn.id, { role: "sub", name: SUBS[subIdx].name });
      touchAdmin(info.conn);
      return ok({ role: "sub", name: SUBS[subIdx].name, pwgen: PWGEN });
    };
    if (wantSub && subIdx >= 0) return openSub();
    if (mainMatch) return openMain();
    if (subIdx >= 0) return openSub();
    /* A one-time invite code signs nobody in by itself — it only names the
       invitation, so the caller can set the sub-admin's real password next
       (see setSubPassword). The code stays valid until it is used. */
    pruneInvites(Date.now());
    for (i = 0; i < INVITES.length; i++) {
      if (INVITES[i].codeHash === digest) {
        return ok({ role: "invite", name: INVITES[i].name });
      }
    }
    noteFail(connFails, info.conn.id);
    noteFail(netFails, connectKey(info.conn));
    return fail("denied");
  },

  /* Turn a one-time invite code into a sub-admin. Public (the unused code IS
     the credential), so it is rate-limited like login. The code is consumed:
     it works exactly once, and afterwards the password signs in like the
     main admin's does. */
  setSubPassword: function (info, raw) {
    if (!allowAttempt(info.conn)) return fail("rate");
    var bad = function (err) {
      noteFail(connFails, info.conn.id);
      noteFail(netFails, connectKey(info.conn));
      return fail(err);
    };
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return bad("bad-payload");
    }
    if (!payload || typeof payload.code !== "string" || typeof payload.password !== "string") return bad("bad-payload");
    if (payload.password.length < 8 || payload.password.length > 128) return bad("bad-password");
    pruneInvites(Date.now());
    var digest = sha256Hex(payload.code);
    var found = -1;
    for (var i = 0; i < INVITES.length; i++) {
      if (INVITES[i].codeHash === digest) {
        found = i;
        break;
      }
    }
    if (found < 0) return bad("bad-code");
    var name = INVITES[found].name;
    if (!validSubName(name)) return bad("bad-code");
    if (SUBS.length >= MAX_SUBS) return bad("too-many");
    for (i = 0; i < SUBS.length; i++) {
      if (SUBS[i].name === name) return bad("name-taken");
    }
    INVITES.splice(found, 1);
    SUBS.push({ name: name, hash: sha256Hex(payload.password), at: Date.now() });
    writeMeta();
    admins.add(info.conn.id);
    adminIds.set(info.conn.id, { role: "sub", name: name });
    touchAdmin(info.conn);
    noteLog("admin", name + " joined as a sub-admin", info.conn);
    writeMeta();
    return ok({ role: "sub", name: name, pwgen: PWGEN });
  },

  /* Step two of a two-factor sign-in: the authenticator's 6-digit code, or one
     of the single-use backup codes. Backup codes are spent the moment one
     works. Guessing is rate-limited like login. */
  login2fa: function (info, raw) {
    if (!allowAttempt(info.conn)) return fail("rate");
    var bad = function (err) {
      noteFail(connFails, info.conn.id);
      noteFail(netFails, connectKey(info.conn));
      return fail(err);
    };
    var at = pending2fa.get(info.conn.id);
    if (!at || Date.now() - at > PENDING_2FA_MS) {
      pending2fa.delete(info.conn.id);
      return bad("no-pending");
    }
    if (!TOTP) {
      pending2fa.delete(info.conn.id);
      return bad("off");
    }
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return bad("bad-payload");
    }
    if (!payload || typeof payload.code !== "string") return bad("bad-payload");
    var raw = payload.code;
    if (!raw || raw.length > 140) return bad("bad-code");
    var done = function () {
      if (otherMainLive(info.conn.id)) {
        pending2fa.delete(info.conn.id);
        return fail("main-active");
      }
      pending2fa.delete(info.conn.id);
      admins.add(info.conn.id);
      adminIds.set(info.conn.id, { role: "main", name: "" });
      touchAdmin(info.conn);
      return ok({ role: "main", pwgen: PWGEN });
    };
    var cleaned = cleanCode(raw);
    if (cleaned && totpCheck(TOTP.secret, cleaned)) return done();
    var fb = fallbackKind(raw);
    if (fb === "answer") return done();
    if (fb.slice(0, 6) === "spare:") {
      TOTP.backups.splice(parseInt(fb.slice(6), 10), 1);
      writeMeta();
      return done();
    }
    return bad("bad-code");
  },

  /* Explicit sign-out: frees the single main-admin slot at once, so a
     second main can sign in without waiting out the 15-minute idle. Client
     logout calls this best-effort; closing the tab frees via onclose either
     way. Always ok — signing out twice is harmless. */
  logout: function (info) {
    try { admins.delete(info.conn.id); } catch (e) {}
    try { adminIds.delete(info.conn.id); } catch (e) {}
    try { adminLast.delete(info.conn.id); } catch (e) {}
    try { pending2fa.delete(info.conn.id); } catch (e) {}
    try { seenAdmin.delete(info.conn.id); } catch (e) {}
    return ok({});
  },

  totpStatus: function (info) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    return ok({ enabled: !!TOTP, hasQ: !!(TOTP && TOTP.qhash), q: TOTP && TOTP.q ? TOTP.q : "" });
  },

  /* Enroll the authenticator app. The browser made the secret; the code typed
     from the app proves it was recorded right, and the security question is
     the way back in when the phone is lost. Only then is anything stored. */
  totpSetup: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.secret !== "string" || !/^[A-Z2-7]{32}$/.test(payload.secret)) return fail("bad-secret");
    if (typeof payload.q !== "string" || payload.q.trim().length < 4 || payload.q.length > 120) return fail("bad-question");
    var norm = normAnswer(payload.answer);
    if (!norm || norm.length < 4 || String(payload.answer).length > 140) return fail("bad-answer");
    if (typeof payload.code !== "string" || !totpCheck(payload.secret, cleanCode(payload.code))) return fail("bad-code");
    var backups = [];
    if (payload.backups && payload.backups.length) {
      for (var i = 0; i < payload.backups.length && backups.length < BACKUP_COUNT; i++) {
        if (typeof payload.backups[i] === "string" && /^[0-9a-f]{64}$/.test(payload.backups[i])) backups.push(payload.backups[i]);
      }
    }
    TOTP = { secret: payload.secret, backups: backups, q: payload.q.trim(), qhash: sha256Hex(norm) };
    noteLog("admin", "Turned on two-factor authentication", info.conn, null, null, "");
    writeMeta();
    return ok({});
  },

  /* Set or refresh the security question and answer. Takes a signed-in main
     admin plus proof it is them: a current app code, the current answer, or
     one of the old spare codes. */
  setSecurityQA: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    if (!TOTP) return fail("off");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.proof !== "string" || !payload.proof) return fail("bad-payload");
    var cleaned = cleanCode(payload.proof);
    var proved = !!(cleaned && totpCheck(TOTP.secret, cleaned));
    var fb = proved ? "" : fallbackKind(payload.proof);
    if (!proved && fb !== "answer" && fb.slice(0, 6) !== "spare:") return fail("bad-code");
    if (typeof payload.q !== "string" || payload.q.trim().length < 4 || payload.q.length > 120) return fail("bad-question");
    var norm = normAnswer(payload.answer);
    if (!norm || norm.length < 4 || String(payload.answer).length > 140) return fail("bad-answer");
    TOTP.q = payload.q.trim();
    TOTP.qhash = sha256Hex(norm);
    noteLog("admin", "Updated the security question", info.conn, null, null, "");
    writeMeta();
    return ok({});
  },

  /* Switch two-factor back off. Takes the security answer only — the office
     proves it without needing the phone in hand. */
  totpDisable: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    if (!TOTP) return fail("off");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.code !== "string") return fail("bad-payload");
    var typed = payload.code;
    if (!typed || typed.length > 140) return fail("bad-code");
    if (!TOTP.qhash) return fail("no-question");
    if (fallbackKind(typed) === "answer") {
      TOTP = null;
      noteLog("admin", "Turned off two-factor authentication", info.conn, null, null, "");
      writeMeta();
      return ok({});
    }
    return fail("bad-code");
  },
  /* One-click switch-off from the header toggle. The session is the proof —
     same trust as a password change — and the cleared state is saved the
     same way: TOTP = null + writeMeta, like MAIN_HASH + writeMeta. */
  totpOffNow: function (info) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    if (!TOTP) return fail("off");
    TOTP = null;
    noteLog("admin", "Turned off two-factor authentication", info.conn, null, null, "");
    writeMeta();
    return ok({});
  },
  /* Retire (or restore) the main password sign-in. Switching it off takes the
     main admin and a remaining sub-admin; switching it back on takes either —
     otherwise the office could lock itself out with no way back in. */
  setMainOff: function (info, raw) {
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.off !== "boolean") return fail("bad-payload");
    if (payload.off) {
      var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
      if (SUBS.length === 0) return fail("no-subs");
      MAIN_OFF = true;
      noteLog("admin", "Retired the main password sign-in", info.conn, null, null, "");
    } else {
      var denySess = sessionDeny(info.conn);
      if (denySess || (!isMain(info.conn) && !isSub(info.conn))) return fail(denySess || "unauthorized");
      MAIN_OFF = false;
      noteLog("admin", "Restored the main password sign-in", info.conn, null, null, "");
    }
    writeMeta();
    return ok({ off: MAIN_OFF });
  },

  /* Change the main password. Takes the signed-in main admin — the session is
     the proof — and only while two-factor is on, plus the security answer (or
     a current app code) with every change. The backend hashes the new
     password itself (SHA-256, same as sign-in): the dashboard sends the
     password over the encrypted connection and the server hashes it — a
     legacy pre-hashed `hash` field is still accepted for older tabs. Only
     the hash is ever stored, and it is authoritative at once: the generation
     bumps, every other main-admin session is signed out on the spot, and a
     nudge tells their tabs to clear themselves — sub-admins are untouched,
     their passwords did not change. The host persists the same hash to
     data/auth.json (see publishAuthFile), so the next deploy and every
     restart retrieve it with no manual step. 8 characters minimum (prefer a
     long random secret — the auth file rides the repo, so its hash is
     readable by repo readers). */
  setMainPassword: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    if (!TOTP) return fail("need-2fa");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    var newHash = "";
    if (payload && typeof payload.password === "string" && payload.password.length >= 8 && payload.password.length <= 128) {
      try {
        newHash = sha256Hex(payload.password);
      } catch (e) {
        return fail("bad-password");
      }
    } else if (payload && typeof payload.hash === "string" && /^[0-9a-f]{64}$/.test(payload.hash)) {
      newHash = payload.hash;
    } else {
      return fail("bad-password");
    }
    if (!payload || typeof payload.proof !== "string" || !payload.proof) return fail("bad-payload");
    var cleaned = cleanCode(payload.proof);
    var proved = !!(cleaned && totpCheck(TOTP.secret, cleaned));
    if (!proved && !fallbackKind(payload.proof)) return fail("bad-code");
    MAIN_HASH = newHash;
    PWGEN++;
    try { payload.password = ""; } catch (e) {}
    /* Every other main-admin session ends here (their password changed);
       sub-admin sessions are untouched — their passwords did not change. */
    var evicted = [];
    adminIds.forEach(function (ident, id) {
      if (id !== info.conn.id && ident && ident.role === "main") {
        admins.delete(id);
        adminIds.delete(id);
        evicted.push(id);
      }
    });
    try {
      for (var ei = 0; ei < evicted.length; ei++) adminLast.delete(evicted[ei]);
    } catch (e) {}
    noteLog("admin", "Changed the main password", info.conn, null, null, "");
    writeMeta();
    publishAuthFile();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on next load */
    }
    return ok({ pwgen: PWGEN });
  },

  /* Any signed-in admin may ask whether the main password still works. */
  mainState: function (info) {
    var denySess = sessionDeny(info.conn);
    if (denySess || (!isMain(info.conn) && !isSub(info.conn))) return fail(denySess || "unauthorized");
    return ok({ off: MAIN_OFF });
  },

  /* The roster. Main admin only — names and dates go out, hashes never do. */
  listSubs: function (info) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    pruneInvites(Date.now());
    var subs = [];
    for (var i = 0; i < SUBS.length; i++) subs.push({ name: SUBS[i].name, at: SUBS[i].at });
    var invites = [];
    for (i = 0; i < INVITES.length; i++) {
      invites.push({ name: INVITES[i].name, at: INVITES[i].at, expires: INVITES[i].at + INVITE_MS });
    }
    return ok({ subs: subs, invites: invites });
  },

  /* Invite a sub-admin. The browser generates the code (real randomness) and
     sends only its SHA-256; the code itself is shown once, to be passed on. */
  createInvite: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || !validSubName(payload.name)) return fail("bad-name");
    if (typeof payload.codeHash !== "string" || !/^[0-9a-f]{64}$/.test(payload.codeHash)) return fail("bad-code");
    pruneInvites(Date.now());
    if (nameTaken(payload.name)) return fail("name-taken");
    if (INVITES.length >= MAX_INVITES) return fail("too-many");
    INVITES.push({ name: payload.name, codeHash: payload.codeHash, at: Date.now() });
    noteLog("admin", "Invited " + payload.name + " as a sub-admin", info.conn, null, null, "");
    writeMeta();
    return ok({});
  },

  revokeInvite: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.name !== "string") return fail("bad-payload");
    for (var i = 0; i < INVITES.length; i++) {
      if (INVITES[i].name === payload.name) {
        if (MAIN_OFF && SUBS.length === 0 && INVITES.length <= 1) return fail("last-way-in");
        /* 72h rollback: re-offering restores the same code hash. */
        var rbIdInv = "";
        try {
          var nowInv = Date.now();
          pruneRollbacks(nowInv);
          rbSeq += 1;
          var rbInv = {
            id: String(nowInv) + ":" + String(REV) + ":" + String(rbSeq),
            at: nowInv,
            rev: REV,
            by: "",
            kind: "invite",
            note: "Withdrew the invite for " + payload.name,
            invite: { name: INVITES[i].name, codeHash: INVITES[i].codeHash },
          };
          ROLLBACKS.unshift(rbInv);
          pruneRollbacks(nowInv);
          rbIdInv = rbInv.id;
        } catch (e) {}
        INVITES.splice(i, 1);
        noteLog("delete", "Withdrew the invite for " + payload.name, info.conn, rbIdInv || null, "invite", "");
        writeMeta();
        return ok({});
      }
    }
    return fail("unknown");
  },

  /* Delete a sub-admin. Their live sessions are signed out on the spot. */
  deleteSub: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.name !== "string") return fail("bad-payload");
    var found = false;
    var dropHash = "";
    for (var i = 0; i < SUBS.length; i++) {
      if (SUBS[i].name === payload.name) {
        if (MAIN_OFF && SUBS.length <= 1) return fail("last-way-in");
        dropHash = SUBS[i].hash;
        SUBS.splice(i, 1);
        found = true;
        break;
      }
    }
    if (!found) return fail("unknown");
    /* 72h rollback: the hash never leaves the server — rollback re-adds it. */
    var rbIdSub = "";
    try {
      var nowSub = Date.now();
      pruneRollbacks(nowSub);
      rbSeq += 1;
      var rbSub = {
        id: String(nowSub) + ":" + String(REV) + ":" + String(rbSeq),
        at: nowSub,
        rev: REV,
        by: "",
        kind: "delete-admin",
        note: "Removed sub-admin " + payload.name,
        sub: { name: payload.name, hash: dropHash },
      };
      ROLLBACKS.unshift(rbSub);
      pruneRollbacks(nowSub);
      rbIdSub = rbSub.id;
    } catch (e) {}
    var droppedSubs = [];
    adminIds.forEach(function (ident, id) {
      if (ident && ident.role === "sub" && ident.name === payload.name) {
        admins.delete(id);
        adminIds.delete(id);
        droppedSubs.push(id);
      }
    });
    try {
      for (var di = 0; di < droppedSubs.length; di++) adminLast.delete(droppedSubs[di]);
    } catch (e) {}
    noteLog("delete", "Removed sub-admin " + payload.name, info.conn, rbIdSub || null, "roster", "");
    writeMeta();
    return ok({});
  },

  /* Patch publish. raw = { by, note, notes, code, deploy, changed: [id], sections } (note 249:
     notes carries the publishing code's update, code carries its word; empty sections still bless. */
  publish: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.sections !== "object" || payload.sections === null) return fail("bad-payload");

    var ids = [];
    var id;
    for (id in payload.sections) {
      if (Object.prototype.hasOwnProperty.call(payload.sections, id)) ids.push(id);
    }
    var notes = typeof payload.notes === "number" && payload.notes >= 0 && payload.notes <= 999999 ? Math.floor(payload.notes) : 0;
    var deploy = validDeployId(payload.deploy);
    if (!ids.length && !notes) return fail("empty");
    if (ids.length > SLOTS) return fail("too-many");

    var i, value;
    for (i = 0; i < ids.length; i++) {
      id = ids[i];
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(id)) return fail("bad-id");
      value = payload.sections[id];
      if (value === null) continue;
      if (typeof value !== "string" || value.length > MAX_SECTION_CHARS) return fail("bad-value");
      try {
        var parsed = JSON.parse(value);
        if (parsed === null || typeof parsed !== "object") return fail("bad-value");
      } catch (e) {
        return fail("bad-value");
      }
    }

    var free = state.length - (HEADER + (SECTION_CHARS + META_CHARS) * 2);
    for (i = 0; i < ids.length; i++) {
      value = payload.sections[ids[i]];
      if (typeof value === "string") free -= value.length * 2;
    }
    /* The undo snapshot about to be kept (note 291) is a full copy of the
       live sections — reserve for it when none is kept yet. */
    if (!PREV) free -= SECTION_CHARS * 2 + 1024;
    if (free < 8192) return fail("no-space");

    /* A publish deletes the previous publish as the live words — but the
       superseded set is kept for one ~15-minute undo first (note 291). Only
       the first batch of a multi-batch publish snapshots (the client marks it
       `first`), so the copy predates the whole publish, not its middle. */
    var undoSnap = null;
    if (payload.first === true && ids.length) {
      var keep = {};
      for (var k in SECTIONS) {
        if (Object.prototype.hasOwnProperty.call(SECTIONS, k)) keep[k] = SECTIONS[k];
      }
      if (Object.keys(keep).length) undoSnap = { at: 0, rev: REV, sections: keep };
    }

    /* 72h rollback: keep this publish's replaced values. Accumulated across
       batches (only the first batch marks `first`) and finalized with the
       history entry on the last batch. Space-checked like the words — a tight
       store keeps the publish and drops the net, never the other way round. */
    if (ids.length) {
      var rbNow = Date.now();
      if (payload.first === true || !openRb) openRb = { at0: rbNow, sections: {}, cost: 0 };
      if (openRb && rbNow - openRb.at0 > 10 * 60 * 1000) openRb = { at0: rbNow, sections: {}, cost: 0 };
      if (openRb) {
        for (var ri = 0; ri < ids.length; ri++) {
          var rid = ids[ri];
          if (!Object.prototype.hasOwnProperty.call(openRb.sections, rid)) {
            var rprev = Object.prototype.hasOwnProperty.call(SECTIONS, rid) ? SECTIONS[rid] : null;
            var rcost = rprev === null ? 8 : (String(rprev).length + 40);
            if (openRb.cost + rcost > MAX_RB_ENTRY_CHARS) break;
            openRb.sections[rid] = rprev;
            openRb.cost += rcost;
          }
        }
        /* Reserve the entry like the words: a tight store keeps the publish
           and drops the safety net. */
        if (stateFree() - (openRb.cost * 2 + 1024) < 8192) openRb = null;
      }
    }

    REV += 1;
    AT = Date.now();
    BY = typeof payload.by === "string" ? payload.by.slice(0, 60) : "";
    /* The attestation never moves backwards (stale-tab guard): words from an
       older update still write — the office clicked — but only a same-or-newer
       update may move the deploy and code the waiting copies prove. */
    var notesAdvance = notes >= NOTES;
    if (notes > NOTES) NOTES = notes;
    if (notesAdvance && typeof deploy === "string" && deploy && (ids.length || notes)) PUBLISH_DEPLOY = deploy;
    /* The publish stamps the code it was blessed from (publish reaches
       everywhere): answers attest this word even when the host never told us
       its own — admin-only, format-checked, same trust as the words. */
    var pcode = validCodeWord(payload.code);
    if (notesAdvance && pcode && (ids.length || notes)) PUBLISH_CODE = pcode;
    var changed = [];
    if (payload.changed && payload.changed.length) {
      for (i = 0; i < payload.changed.length && i < 24; i++) {
        var name = String(payload.changed[i]);
        if (/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(name)) changed.push(name);
      }
    }
    /* A publish sent in several batches (see sendPatch in cms.ts) records one
       history entry, on its last batch — `quiet` batches only store content. */
    if (!payload.quiet) {
      /* Finalize the 72h rollback entry for this publish (every admin sees a
         Roll back button on the history row for 72h). */
      var rbId = "";
      try {
        if (openRb && openRb.sections && Object.keys(openRb.sections).length) {
          rbSeq += 1;
          var rbNote = typeof payload.note === "string" ? payload.note.slice(0, 160) : "";
          var rbEntry = {
            id: String(AT) + ":" + String(REV) + ":" + String(rbSeq),
            at: AT,
            rev: REV,
            by: BY,
            kind: "publish",
            note: rbNote,
            sections: openRb.sections,
          };
          ROLLBACKS.unshift(rbEntry);
          pruneRollbacks(Date.now());
          rbId = rbEntry.id;
        }
      } catch (e) {}
      openRb = null;
      var who = adminIds.get(info.conn.id);
      var logEntry = {
        rev: REV,
        at: AT,
        by: BY,
        role: who && who.role === "sub" ? "sub" : "main",
        note: typeof payload.note === "string" ? payload.note.slice(0, 160) : "",
        changed: changed,
        kind: "publish",
      };
      if (rbId) {
        logEntry.rb = rbId;
        logEntry.rbKind = "sections";
      }
      LOG.unshift(logEntry);
      if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    }

    for (i = 0; i < ids.length; i++) {
      var err = setSection(ids[i], payload.sections[ids[i]], true);
      if (err) { writeMeta(); writeHeader(); return fail(err); }
    }
    /* The publish landed whole: the superseded set becomes the undo window. */
    if (undoSnap) {
      undoSnap.at = AT;
      PREV = undoSnap;
    }
    /* A notes-only publish moves no sections, so persist the blessing here. */
    writeMeta();
    writeHeader();

    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on next load */
    }
    return ok({ rev: REV, notes: NOTES, publishDeploy: PUBLISH_DEPLOY });
  },
  /* Put the previous publish back whole (note 291): one undo, inside about
     15 minutes of the publish it supersedes. It replaces the current publish
     outright — a publish always deletes the one before it — and the undo
     itself consumes the window: afterwards nothing of either is kept. Peek
     mode (`peek:true` in the payload) only READS: the superseded words come
     back as {sections} with the window unconsumed, nothing applied or
     logged — the browser stages them into the shared draft and Publish (the
     final push for every edit, fix, rollback and undo) carries them. */
  undoPublish: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var now = Date.now();
    var prev = livePrev(now);
    if (!prev) {
      if (PREV) {
        PREV = null;
        writeMeta();
        writeHeader();
      }
      return fail("expired");
    }
    /* Peek mode (staged undo): hand the superseded words back with the
       window unconsumed — nothing applied, logged or consumed. */
    var peekOnlyUndo = false;
    try {
      var askedPeek = typeof raw === "string" && raw ? JSON.parse(raw) : null;
      peekOnlyUndo = !!(askedPeek && askedPeek.peek === true);
    } catch (e) {}
    if (peekOnlyUndo) {
      var peekIds = [];
      var pid;
      for (pid in prev.sections) {
        if (Object.prototype.hasOwnProperty.call(prev.sections, pid)) peekIds.push(pid);
      }
      return ok({ sections: prev.sections, ids: peekIds });
    }
    var ids = [];
    var id;
    for (id in prev.sections) {
      if (Object.prototype.hasOwnProperty.call(prev.sections, id)) ids.push(id);
    }
    /* 72h rollback of the undo itself: keep what the undo replaces, so an
       undo can be taken back within 72h like any publish. Skip-if-tight. */
    var rbIdUndo = "";
    try {
      var rbSecsUndo = {};
      var rbCostUndo = 0;
      var rbSeenUndo = {};
      var rbu;
      for (rbu = 0; rbu < ids.length; rbu++) rbSeenUndo[ids[rbu]] = true;
      for (cur in SECTIONS) {
        if (Object.prototype.hasOwnProperty.call(SECTIONS, cur)) rbSeenUndo[cur] = true;
      }
      for (var rbuId in rbSeenUndo) {
        if (!Object.prototype.hasOwnProperty.call(rbSeenUndo, rbuId)) continue;
        var rbprevU = Object.prototype.hasOwnProperty.call(SECTIONS, rbuId) ? SECTIONS[rbuId] : null;
        var rbcU = rbprevU === null ? 8 : (String(rbprevU).length + 40);
        if (rbCostUndo + rbcU > MAX_RB_ENTRY_CHARS) break;
        rbSecsUndo[rbuId] = rbprevU;
        rbCostUndo += rbcU;
      }
      if (Object.keys(rbSecsUndo).length && stateFree() - (rbCostUndo * 2 + 1024) >= 8192) {
        rbSeq += 1;
        var rbEntryUndo = {
          id: String(now) + ":" + String(REV + 1) + ":" + String(rbSeq),
          at: now,
          rev: REV + 1,
          by: typeof BY === "string" ? BY : "",
          kind: "publish",
          note: "Undid the last publish",
          sections: rbSecsUndo,
        };
        ROLLBACKS.unshift(rbEntryUndo);
        pruneRollbacks(now);
        rbIdUndo = rbEntryUndo.id;
      }
    } catch (e) {}
    /* Sections the previous publish never held leave with the current one —
       the restore is exact, not a merge. */
    var cur;
    for (cur in SECTIONS) {
      if (
        Object.prototype.hasOwnProperty.call(SECTIONS, cur) &&
        !Object.prototype.hasOwnProperty.call(prev.sections, cur)
      ) {
        var clr = setSection(cur, null, true);
        if (clr) { writeMeta(); writeHeader(); return fail(clr); }
      }
    }
    for (var i = 0; i < ids.length; i++) {
      var err = setSection(ids[i], prev.sections[ids[i]], true);
      if (err) { writeMeta(); writeHeader(); return fail(err); }
    }
    var by = BY;
    var undoDeploy = "";
    if (typeof raw === "string" && raw) {
      try {
        var asked = JSON.parse(raw);
        if (asked && typeof asked.by === "string" && asked.by) by = asked.by.slice(0, 60);
        if (asked && validDeployId(asked.deploy)) undoDeploy = validDeployId(asked.deploy);
      } catch (e) {
        /* the stored name stands */
      }
    }
    PREV = null;
    REV += 1;
    AT = now;
    BY = by;
    if (undoDeploy) PUBLISH_DEPLOY = undoDeploy;
    var who = adminIds.get(info.conn.id);
    var undoEntry = {
      rev: REV,
      at: AT,
      by: BY,
      role: who && who.role === "sub" ? "sub" : "main",
      note: "Undid the last publish",
      changed: ids.slice(0, 24),
      kind: "publish",
    };
    if (rbIdUndo) {
      undoEntry.rb = rbIdUndo;
      undoEntry.rbKind = "sections";
    }
    LOG.unshift(undoEntry);
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    writeMeta();
    writeHeader();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on next load */
    }
    return ok({ rev: REV, notes: NOTES, publishDeploy: PUBLISH_DEPLOY });
  },
  /* Put back a deletion within 72 hours (the History panel's Roll back
     button): replaced words stage back into the shared draft (Publish is the
     final push for every edit, fix, rollback and undo — nothing here touches
     the live site); a removed sub-admin or a withdrawn invite is re-created
     from the stored hash (which never leaves the server, and no draft holds
     them, so those apply at once); trashed uploads hand their trash pointers
     back for the browser to copy home through /__restore-trash. Expired or
     unknown ids fail "expired" — the panel drops the button. Peek mode
     (`peek:true`) only READS: words come back as {sections} and files as
     {files} with nothing applied, logged or consumed; admin records (which
     cannot stage) fail "immediate" so the panel applies them directly. */
  rollback: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload.id !== "string") return fail("bad-payload");
    if (!/^[0-9]{10,25}:[0-9]{1,12}:[0-9]{1,12}$/.test(payload.id)) return fail("bad-payload");
    var now = Date.now();
    pruneRollbacks(now);
    var entry = null;
    for (var ri = 0; ri < ROLLBACKS.length; ri++) {
      if (ROLLBACKS[ri] && ROLLBACKS[ri].id === payload.id) {
        entry = ROLLBACKS[ri];
        break;
      }
    }
    if (!entry || now - entry.at > ROLLBACK_MS) {
      if (entry) {
        var rest = [];
        for (var rj = 0; rj < ROLLBACKS.length; rj++) {
          if (ROLLBACKS[rj] !== entry) rest.push(ROLLBACKS[rj]);
        }
        ROLLBACKS = rest;
        writeMeta();
      }
      return fail("expired");
    }
    var by = BY;
    if (typeof payload.by === "string" && payload.by) by = payload.by.slice(0, 60);
    var whoRb = null;
    try {
      whoRb = adminIds.get(info.conn.id);
    } catch (e) {}
    var roleRb = whoRb && whoRb.role === "sub" ? "sub" : "main";
    /* Trashed uploads: the bytes live on the host disk — the browser copies
       them home through /__restore-trash and logs the restore. Read-only:
       the same answer serves peek mode and the direct call. */
    if (entry.kind === "delete" && entry.files) {
      return ok({ files: entry.files });
    }
    /* Peek mode (staged rollback): hand the stored words back without
       applying, logging or consuming anything — the browser stages them into
       the shared draft and Publish carries them. Admin records cannot stage
       (no draft holds them) and fail "immediate" so the panel applies them
       with the direct call below. */
    var peekOnlyRb = false;
    try {
      peekOnlyRb = !!(payload && payload.peek === true);
    } catch (e) {}
    if (peekOnlyRb) {
      if (entry.kind === "delete-admin" || entry.kind === "invite") return fail("immediate");
      if (entry.sections && typeof entry.sections === "object") {
        return ok({ sections: entry.sections });
      }
      return fail("empty");
    }
    /* Removed sub-admin: the hash never leaves the server — re-add it here. */
    if (entry.kind === "delete-admin" && entry.sub) {
      if (nameTaken(entry.sub.name)) return fail("name-taken");
      if (SUBS.length >= MAX_SUBS) return fail("too-many");
      SUBS.push({ name: entry.sub.name, hash: entry.sub.hash, at: now });
      LOG.unshift({
        rev: REV,
        at: now,
        by: by,
        role: roleRb,
        note: "Restored sub-admin " + entry.sub.name,
        changed: [],
        kind: "restore",
      });
      if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
      writeMeta();
      return ok({ rev: REV, restored: "sub" });
    }
    /* Withdrawn invite: re-offer it with a fresh clock — an explicit rollback
       re-opens the door the office closed. */
    if (entry.kind === "invite" && entry.invite) {
      pruneInvites(now);
      if (nameTaken(entry.invite.name)) return fail("name-taken");
      if (INVITES.length >= MAX_INVITES) return fail("too-many");
      INVITES.push({ name: entry.invite.name, codeHash: entry.invite.codeHash, at: now });
      LOG.unshift({
        rev: REV,
        at: now,
        by: by,
        role: roleRb,
        note: "Re-offered the invite for " + entry.invite.name,
        changed: [],
        kind: "restore",
      });
      if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
      writeMeta();
      return ok({ rev: REV, restored: "invite" });
    }
    /* Words: put the kept values back as a new publish. */
    var secs = entry.sections || {};
    var ids = [];
    var sk;
    for (sk in secs) {
      if (!Object.prototype.hasOwnProperty.call(secs, sk)) continue;
      if (!/^[a-zA-Z][a-zA-Z0-9-]{0,31}$/.test(sk)) return fail("bad-value");
      var sv = secs[sk];
      if (sv !== null && sv !== undefined) {
        if (typeof sv !== "string" || sv.length > MAX_SECTION_CHARS) return fail("bad-value");
        try {
          var sparsed = JSON.parse(sv);
          if (sparsed === null || typeof sparsed !== "object") return fail("bad-value");
        } catch (e) {
          return fail("bad-value");
        }
      }
      ids.push(sk);
    }
    if (!ids.length) return fail("empty");
    if (ids.length > SLOTS) return fail("too-many");
    /* Reserve the rollback-of-rollback plus the growth: a tight store refuses
       the rollback instead of writing it half. */
    var preSecs = {};
    var preCost = 0;
    var pi;
    for (pi = 0; pi < ids.length; pi++) {
      var pk = ids[pi];
      preSecs[pk] = Object.prototype.hasOwnProperty.call(SECTIONS, pk) ? SECTIONS[pk] : null;
      preCost += preSecs[pk] === null ? 8 : String(preSecs[pk]).length + 40;
    }
    var growth = 0;
    for (pi = 0; pi < ids.length; pi++) {
      var nk = ids[pi];
      var nvv = secs[nk];
      var nll = nvv === null || nvv === undefined ? 0 : String(nvv).length;
      var oll = Object.prototype.hasOwnProperty.call(SECTIONS, nk) ? String(SECTIONS[nk]).length : 0;
      if (nll > oll) growth += nll - oll;
    }
    var needRb = growth * 2 + preCost * 2 + 2048;
    if (!PREV) needRb += SECTION_CHARS * 2 + 1024;
    if (stateFree() - needRb < 8192) return fail("no-space");
    var keepRb = {};
    for (var kk in SECTIONS) {
      if (Object.prototype.hasOwnProperty.call(SECTIONS, kk)) keepRb[kk] = SECTIONS[kk];
    }
    for (pi = 0; pi < ids.length; pi++) {
      var werr = setSection(ids[pi], secs[ids[pi]] === undefined ? null : secs[ids[pi]], true);
      if (werr) { writeMeta(); writeHeader(); return fail(werr); }
    }
    var undoSnapRb = null;
    if (Object.keys(keepRb).length) undoSnapRb = { at: 0, rev: REV, sections: keepRb };
    REV += 1;
    AT = now;
    BY = by;
    if (undoSnapRb) {
      undoSnapRb.at = AT;
      PREV = undoSnapRb;
    }
    /* The safety net for the safety net: taking back a rollback is itself a
       restore within 72h. Skipped when oversize — the restore still lands. */
    var newRbId = "";
    try {
      if (preCost <= MAX_RB_ENTRY_CHARS) {
        rbSeq += 1;
        var rbNote = ("Rolled back " + (entry.note || "a publish")).slice(0, 160);
        var newRb = {
          id: String(AT) + ":" + String(REV) + ":" + String(rbSeq),
          at: AT,
          rev: REV,
          by: BY,
          kind: "restore",
          note: rbNote,
          sections: preSecs,
        };
        ROLLBACKS.unshift(newRb);
        pruneRollbacks(now);
        newRbId = newRb.id;
      }
    } catch (e) {}
    var rbChanged = ids.slice(0, 24);
    var rbLogEntry = {
      rev: REV,
      at: AT,
      by: BY,
      role: roleRb,
      note: ("Rolled back " + (entry.note || "a publish")).slice(0, 160),
      changed: rbChanged,
      kind: "restore",
    };
    if (newRbId) {
      rbLogEntry.rb = newRbId;
      rbLogEntry.rbKind = "sections";
    }
    LOG.unshift(rbLogEntry);
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    writeMeta();
    writeHeader();
    try {
      pubsub.publish("content", JSON.stringify({ rev: REV, at: AT, by: BY }));
    } catch (e) {
      /* a missed nudge is harmless: clients refresh on next load */
    }
    return ok({ rev: REV, restored: "sections" });
  },
  /* A trashed upload's history row: the host moved the bytes to data/.trash/
     and hands the trash name here. Any signed-in admin may record it. */
  noteFileDelete: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || typeof payload !== "object") return fail("bad-payload");
    var name = String(payload.name || "");
    var trash = String(payload.trash || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) || name.indexOf("..") !== -1) return fail("bad-name");
    if (!/^[0-9]{10,25}-[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(trash) || trash.indexOf("..") !== -1) return fail("bad-name");
    if (trash.slice(trash.indexOf("-") + 1) !== name) return fail("bad-name");
    var now = Date.now();
    pruneRollbacks(now);
    rbSeq += 1;
    var entry = {
      id: String(now) + ":" + String(REV) + ":" + String(rbSeq),
      at: now,
      rev: REV,
      by: actorBy(info.conn) || BY,
      kind: "delete",
      note: "Deleted " + name + " from the office",
      files: [{ name: name, trash: trash }],
    };
    ROLLBACKS.unshift(entry);
    pruneRollbacks(now);
    var who = null;
    try {
      who = adminIds.get(info.conn.id);
    } catch (e) {}
    LOG.unshift({
      rev: REV,
      at: now,
      by: entry.by,
      role: who && who.role === "sub" ? "sub" : "main",
      note: entry.note,
      changed: [],
      kind: "delete",
      rb: entry.id,
      rbKind: "files",
    });
    if (LOG.length > MAX_LOG) LOG.length = MAX_LOG;
    writeMeta();
    return ok({});
  },
  /* A restored upload's history row (after /__restore-trash): kind restore,
     no rollback of its own — the trash stays until it expires. */
  noteActivity: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess) return fail(denySess);
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    if (!payload || payload.kind !== "restore") return fail("bad-payload");
    if (typeof payload.note !== "string" || !payload.note.length || payload.note.length > 120) return fail("bad-payload");
    noteLog("restore", payload.note, info.conn, null, null, actorBy(info.conn) || "");
    writeMeta();
    return ok({});
  },
  /* Forget one publish-history row. Content is untouched — the next publish
     keeps the rest of the record. Main admin only. */
  deleteLogEntry: function (info, raw) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      return fail("bad-payload");
    }
    var at = Math.floor(Number(payload && payload.at)) || 0;
    var revWant = Math.floor(Number(payload && payload.rev)) || 0;
    if (!at) return fail("bad-payload");
    var kept = [];
    var dropped = null;
    for (var li = 0; li < LOG.length; li++) {
      var le = LOG[li];
      if (!dropped && Math.floor(Number(le.at)) === at && Math.floor(Number(le.rev)) === revWant) {
        dropped = le;
        continue;
      }
      kept.push(le);
    }
    /* Fall back to timestamp-only match when the revision moved on. */
    if (!dropped) {
      kept = [];
      for (var lj = 0; lj < LOG.length; lj++) {
        var le2 = LOG[lj];
        if (!dropped && Math.floor(Number(le2.at)) === at) {
          dropped = le2;
          continue;
        }
        kept.push(le2);
      }
    }
    if (!dropped) return fail("not-found");
    LOG = kept;
    /* The rollback net goes with the record it annotates. */
    if (dropped.rb) {
      var rkept = [];
      for (var rk = 0; rk < ROLLBACKS.length; rk++) {
        if (ROLLBACKS[rk] && ROLLBACKS[rk].id === dropped.rb) continue;
        rkept.push(ROLLBACKS[rk]);
      }
      ROLLBACKS = rkept;
    }
    writeMeta();
    return ok({});
  },
  /* Forget the publish history. Content is untouched — the next publish
     starts the record again from there. Main admin only. */
  clearLog: function (info) {
    var denySess = sessionDeny(info.conn);
    if (denySess || !isMain(info.conn)) return fail(denySess || "unauthorized");
    LOG = [];
    BY = "";
    REV = 0;
    AT = 0;
    PREV = null;
    /* The rollback net goes with the record it annotates. */
    ROLLBACKS = [];
    openRb = null;
    writeMeta();
    writeHeader();
    return ok({});
  },
};
