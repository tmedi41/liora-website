// Web push, by hand with Web Crypto (no npm package): VAPID signing (RFC 8292) and
// aes128gcm payload encryption (RFC 8291 / RFC 8188). Works in Cloudflare Workers/Pages
// and in Node 20+ (tests: npm run test:push).
//
// The SAME FILE is copied into the website repo (liora-website/functions/_lib/webpush.js),
// which sends the "New inquiry" notification. Change both together.
//
// Keys:
//   VAPID_PUBLIC_KEY   base64url, 65-byte uncompressed P-256 point (not secret)
//   VAPID_PRIVATE_KEY  base64url, 32-byte private scalar "d" (SECRET: .dev.vars / dashboard)
//   Make a pair with: node scripts/make-vapid.mjs
// The notification content is encrypted for the device, so Apple/Google can't read it.

const enc = new TextEncoder();

export function b64urlEncode(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8);
  return new Uint8Array(bits);
}

// ---------- VAPID ----------

async function vapidSigningKey(publicKeyB64, privateKeyB64) {
  const pub = b64urlDecode(publicKeyB64);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY must be a 65-byte uncompressed P-256 key');
  const jwk = {
    kty: 'EC', crv: 'P-256',
    x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33, 65)),
    d: privateKeyB64, ext: false,
  };
  return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

// Signed JWT for the push service of this endpoint (valid 12 hours).
export async function vapidJwt(endpoint, { publicKey, privateKey, subject, now = Date.now() }) {
  const aud = new URL(endpoint).origin;
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64urlEncode(enc.encode(JSON.stringify({
    aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject,
  })));
  const key = await vapidSigningKey(publicKey, privateKey);
  // Web Crypto returns the raw r||s signature, which is exactly what ES256 JWTs use.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `${header}.${claims}.${b64urlEncode(sig)}`;
}

// ---------- payload encryption (aes128gcm) ----------

// Encrypt `payload` (string) for a subscription's keys { p256dh, auth } (base64url).
// Returns the request body bytes. `_test` lets tests pin the random parts.
export async function encryptPayload(payload, keys, _test = {}) {
  const uaPublic = b64urlDecode(keys.p256dh);
  const authSecret = b64urlDecode(keys.auth);
  if (uaPublic.length !== 65) throw new Error('Bad p256dh key');
  if (authSecret.length < 16) throw new Error('Bad auth secret');

  const asKeys = _test.asKeys || await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = _test.salt || crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const plaintext = concat(enc.encode(payload), new Uint8Array([2])); // 0x02 = last (only) record
  if (plaintext.length > 3900) throw new Error('Notification is too long');
  const aesKey = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, plaintext));

  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// ---------- sending ----------

// Only real browser push services, so a saved "endpoint" can never make us POST elsewhere.
const PUSH_HOSTS = [
  /^web\.push\.apple\.com$/,                // Safari / iPhone home-screen apps
  /^fcm\.googleapis\.com$/,                  // Chrome, Edge (Android + desktop)
  /^updates\.push\.services\.mozilla\.com$/, // Firefox
  /^[a-z0-9-]+\.notify\.windows\.com$/,      // Windows
];
export function isPushEndpoint(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

// Send one notification. `message` = { title, body, url, tag }.
// Returns { ok, status, gone } — gone = the device unsubscribed (delete the subscription).
export async function sendPush(sub, message, env, { ttl = 86400, fetchImpl = fetch } = {}) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) throw new Error('VAPID keys are not set');
  if (!isPushEndpoint(sub.endpoint)) throw new Error('Not a known push service endpoint');
  const body = await encryptPayload(JSON.stringify(message), { p256dh: sub.p256dh, auth: sub.auth });
  const jwt = await vapidJwt(sub.endpoint, {
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY,
    subject: env.VAPID_SUBJECT || 'https://lioraphoto.co',
  });
  const res = await fetchImpl(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${jwt}, k=${env.VAPID_PUBLIC_KEY}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: 'high',
    },
    body,
  });
  return { ok: res.status >= 200 && res.status < 300, status: res.status, gone: res.status === 404 || res.status === 410 };
}

// Send to every saved subscription in liora-inbox; forget devices that are gone.
// Never throws. Returns { sent, failed, removed }.
export async function pushToAll(inboxDb, message, env, opts = {}) {
  const tally = { sent: 0, failed: 0, removed: 0 };
  let subs = [];
  try {
    subs = (await inboxDb.prepare('SELECT id, endpoint, p256dh, auth FROM push_subscriptions').all()).results;
  } catch (err) {
    console.error(`Push: couldn't read subscriptions: ${err.message}`);
    return tally;
  }
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  await Promise.all(subs.map(async (sub) => {
    try {
      const r = await sendPush(sub, message, env, opts);
      if (r.ok) {
        tally.sent += 1;
        await inboxDb.prepare('UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE id = ?').bind(now, sub.id).run();
      } else if (r.gone) {
        tally.removed += 1;
        await inboxDb.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(sub.id).run();
      } else {
        tally.failed += 1;
        console.error(`Push to subscription ${sub.id} failed: HTTP ${r.status}`);
        await inboxDb.prepare('UPDATE push_subscriptions SET failures = failures + 1 WHERE id = ?').bind(sub.id).run();
      }
    } catch (err) {
      tally.failed += 1;
      console.error(`Push to subscription ${sub.id} failed: ${err.message}`);
    }
  }));
  return tally;
}
