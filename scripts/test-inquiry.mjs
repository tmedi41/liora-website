// Tests for the website inquiry function: node scripts/test-inquiry.mjs
// No network: Turnstile and the push service are faked, and the database is a fake D1.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  HONEYPOT, TRAP_NOTE, allowedOrigin, checkTurnstile, decideSpam, eventHours, parseInquiry, pushMessage, validTime,
} from '../functions/_lib/inquiry.js';
import { onRequestPost } from '../functions/api/inquiry.js';

let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`ok   ${name}`); }
  catch (err) { console.error(`FAIL ${name}\n     ${err.message}`); process.exitCode = 1; }
}

// ---------- fake D1 (liora-inbox) ----------
function fakeInbox({ subs = [], failInsert = false } = {}) {
  const db = { rows: [], subs, updates: [] };
  db.prepare = (sql) => ({
    bind: (...vals) => ({
      async run() {
        if (/^\s*INSERT INTO inquiries/.test(sql)) {
          if (failInsert) throw new Error('D1 down');
          const cols = sql.match(/\(([^)]+)\)/)[1].split(',').map((c) => c.trim());
          db.rows.push(Object.fromEntries(cols.map((c, i) => [c, vals[i]])));
        } else db.updates.push(sql);
        return { success: true };
      },
    }),
    async all() { return { results: db.subs }; },
  });
  return db;
}

const turnstile = (success, codes = []) => async () =>
  new Response(JSON.stringify({ success, 'error-codes': codes }), { status: 200 });

function post(fields, { origin = 'https://lioraphoto.co', json = true } = {}) {
  const body = new URLSearchParams(fields);
  return new Request('https://lioraphoto.co/api/inquiry', {
    method: 'POST',
    body,
    headers: {
      Origin: origin,
      Referer: 'https://lioraphoto.co/contact.html?intent=book',
      ...(json ? { Accept: 'application/json' } : {}),
    },
  });
}

const good = {
  name: 'Cristina Reyes', email: 'cristina@example.com', phone: '713 555 0123',
  event_date: '2027-03-14', event_type: 'Wedding', venue: 'The Astorian',
  enhancements: 'Prop Table, Extra Hour', intent: 'book', message: 'About 150 guests.',
  lph_x7q: '', 'cf-turnstile-response': 'token',
};

// Route Turnstile + push through one fake fetch.
function withFetch(turnstileFn, pushes) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://challenges.cloudflare.com/')) return turnstileFn(u, init);
    pushes.push(u);
    return new Response(null, { status: 201 });
  };
  return () => { globalThis.fetch = real; };
}

// A real VAPID pair + device keys, so the push really gets encrypted and signed.
async function vapidEnv() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const b64 = (b) => Buffer.from(b).toString('base64url');
  const dev = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const devRaw = new Uint8Array(await crypto.subtle.exportKey('raw', dev.publicKey));
  return {
    env: { VAPID_PUBLIC_KEY: b64(raw), VAPID_PRIVATE_KEY: jwk.d, VAPID_SUBJECT: 'https://lioraphoto.co', TURNSTILE_SECRET: 's' },
    sub: { id: 1, endpoint: 'https://web.push.apple.com/abc', p256dh: b64(devRaw), auth: b64(crypto.getRandomValues(new Uint8Array(16))) },
  };
}

// ---------- helpers ----------
await test('origins: site, www, pages.dev previews and localhost only', () => {
  assert.ok(allowedOrigin('https://lioraphoto.co'));
  assert.ok(allowedOrigin('https://www.lioraphoto.co'));
  assert.ok(allowedOrigin('https://liora-website.pages.dev'));
  assert.ok(allowedOrigin('https://website-inquiry-inbox.liora-website.pages.dev'));
  assert.ok(allowedOrigin('http://localhost:8788'));
  assert.ok(allowedOrigin(null));
  assert.ok(!allowedOrigin('https://evil.example'));
  assert.ok(!allowedOrigin('https://lioraphoto.co.evil.example'));
  assert.ok(!allowedOrigin('http://lioraphoto.co'));
  assert.ok(!allowedOrigin('https://other.pages.dev'));
});

await test('parse: clean fields, enhancements + Book Now kept as details', () => {
  const r = parseInquiry(good, '/contact.html');
  assert.equal(r.name, 'Cristina Reyes');
  assert.equal(r.event_date, '2027-03-14');
  assert.equal(r.problems, null);
  assert.deepEqual(JSON.parse(r.details_json), { Enhancements: 'Prop Table, Extra Hour', Clicked: 'Book Now' });
});

await test('parse: bad date / email / missing contact are noted, not dropped', () => {
  const r = parseInquiry({ name: 'X', email: 'nope', event_date: '2027-02-30' }, '/');
  assert.equal(r.event_date, null);
  assert.match(r.problems, /email looks wrong/);
  assert.match(r.problems, /event date not understood/);
  const r2 = parseInquiry({ name: 'Y' }, '/');
  assert.match(r2.problems, /no email or phone/);
});

await test('parse: long fields are clipped', () => {
  const r = parseInquiry({ name: 'a'.repeat(1000), message: 'b'.repeat(9000) }, '/');
  assert.equal(r.name.length, 200);
  assert.equal(r.message.length, 5000);
});

await test('times: 6-9 PM = 3 hrs, 9 PM-1 AM = 4 hrs (next day), equal = 0, seconds dropped', () => {
  assert.equal(eventHours('18:00', '21:00'), 3);
  assert.equal(eventHours('21:00', '01:00'), 4);
  assert.equal(eventHours('23:30', '00:15'), 0.75);
  assert.equal(eventHours('19:00', '19:00'), 0);
  assert.equal(validTime('21:00:00'), '21:00');
  for (const bad of ['', '24:00', '9:00', '21:60', 'noon', null]) assert.equal(validTime(bad), null);
});

await test('parse: package, guests and times go into details for the CRM', () => {
  const evening = parseInquiry({ ...good, package: 'The Grand', guests: '100–200', start_time: '18:00', end_time: '21:00' }, '/contact');
  assert.equal(evening.problems, null);
  assert.deepEqual(JSON.parse(evening.details_json), {
    Package: 'The Grand', Guests: '100–200', 'Start time': '18:00', 'End time': '21:00', Hours: 3,
    Enhancements: 'Prop Table, Extra Hour', Clicked: 'Book Now',
  });
  const late = JSON.parse(parseInquiry({ ...good, guests: '300+', start_time: '21:00', end_time: '01:00' }, '/contact').details_json);
  assert.equal(late.Hours, 4);
  assert.equal(late['End time'], '01:00');
  assert.ok(!('Package' in late), '"Not sure yet" sends no package');
});

await test('parse: same start/end or bad times are noted; an old cached form without them is fine', () => {
  assert.match(parseInquiry({ ...good, start_time: '19:00', end_time: '19:00' }, '/').problems, /same/);
  assert.match(parseInquiry({ ...good, start_time: '7pm', end_time: '21:00' }, '/').problems, /start time not understood/);
  const old = parseInquiry(good, '/contact.html');
  assert.equal(old.problems, null);
  assert.deepEqual(Object.keys(JSON.parse(old.details_json)), ['Enhancements', 'Clicked']);
});

await test('parse: "Heard about us" and "SMS consent" go into details', () => {
  const d = (f) => JSON.parse(parseInquiry({ ...good, ...f }, '/contact').details_json);
  assert.equal(d({ heard_about: 'Planner or venue', sms_consent: 'No' })['Heard about us'], 'Planner or venue');
  assert.equal(d({ sms_consent: 'Yes' })['SMS consent'], 'Yes');
  assert.equal(d({ sms_consent: 'No' })['SMS consent'], 'No');
  assert.ok(!('SMS consent' in d({})), 'old cached form: nothing recorded');
  assert.ok(!('SMS consent' in d({ sms_consent: 'maybe' })), 'only Yes/No');
});

await test('SMS box: ticked sends "Yes" first, unticked only the hidden "No" (first value kept)', async () => {
  for (const [ticked, want] of [[true, 'Yes'], [false, 'No']]) {
    const body = new URLSearchParams(good);
    if (ticked) body.append('sms_consent', 'Yes');
    body.append('sms_consent', 'No'); // the hidden input comes after the checkbox in contact.html
    const INBOX = fakeInbox();
    const restore = withFetch(turnstile(true), []);
    try {
      await onRequestPost({ request: new Request('https://lioraphoto.co/api/inquiry', { method: 'POST', body, headers: { Origin: 'https://lioraphoto.co', Accept: 'application/json' } }), env: { TURNSTILE_SECRET: 's', INBOX } });
    } finally { restore(); }
    assert.equal(JSON.parse(INBOX.rows[0].details_json)['SMS consent'], want);
  }
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf('type="checkbox" name="sms_consent" value="Yes"') < html.indexOf('type="hidden" name="sms_consent" value="No"'), 'checkbox before hidden');
  assert.ok(!/name="sms_consent" value="Yes" checked/.test(html), 'unchecked by default');
});

await test('contact.html: heard-about is required; no Prop Table anywhere on the site', () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  assert.match(html, /<select id="heard_about" name="heard_about" required>/);
  for (const page of ['index.html', 'faq.html', 'enhancements.html', 'contact.html']) {
    assert.ok(!/Prop Table/.test(readFileSync(new URL(`../${page}`, import.meta.url), 'utf8')), `${page} mentions Prop Table`);
  }
});

await test('contact.html: new fields, required ones, package pre-select from each homepage card', () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  const idx = (s) => html.indexOf(s);
  assert.ok(idx('id="event_date"') < idx('id="package"') && idx('id="package"') < idx('id="start_time"'));
  assert.match(html, /<select id="guests" name="guests" required>/);
  assert.match(html, /<select id="start_time" name="start_time" required>/);
  assert.match(html, /<select id="end_time" name="end_time" required aria-describedby="duration">/);
  assert.match(html, /<option value="" selected>Not sure yet<\/option>/);
  const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  for (const p of ['signature', 'grand', 'elite']) assert.ok(home.includes(`package=${p}"`), `homepage links ?package=${p}`);
});

await test('turnstile: pass, fail, our-config error, outage, missing token/secret', async () => {
  assert.equal((await checkTurnstile('t', 's', null, turnstile(true))).status, 'ok');
  assert.equal((await checkTurnstile('t', 's', null, turnstile(false, ['invalid-input-response']))).status, 'spam');
  assert.equal((await checkTurnstile('t', 's', null, turnstile(false, ['invalid-input-secret']))).status, 'unverified');
  assert.equal((await checkTurnstile('t', 's', null, async () => { throw new Error('down'); })).status, 'unverified');
  assert.equal((await checkTurnstile('', 's', null, turnstile(true))).status, 'spam');
  assert.equal((await checkTurnstile('t', '', null, turnstile(true))).status, 'unverified');
});

await test('push text: name · type · date', () => {
  const m = pushMessage({ name: 'Cristina Reyes', event_type: 'Wedding', event_date: '2027-03-14' });
  assert.equal(m.title, 'New inquiry');
  assert.equal(m.body, 'Cristina Reyes · Wedding · Sun, Mar 14, 2027');
  assert.equal(m.url, '/#/today');
});

// ---------- the whole function ----------
await test('real inquiry: saved as ok, push sent to the saved device', async () => {
  const { env, sub } = await vapidEnv();
  const INBOX = fakeInbox({ subs: [sub] });
  const pushes = [];
  const restore = withFetch(turnstile(true), pushes);
  try {
    const res = await onRequestPost({ request: post(good), env: { ...env, INBOX } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally { restore(); }
  assert.equal(INBOX.rows.length, 1);
  assert.equal(INBOX.rows[0].spam_status, 'ok');
  assert.equal(INBOX.rows[0].page, '/contact.html');
  assert.deepEqual(pushes, ['https://web.push.apple.com/abc']);
});

// Run the whole function once and return { row, pushes, status }.
async function submit(fields, turnstileFn) {
  const { env, sub } = await vapidEnv();
  const INBOX = fakeInbox({ subs: [sub] });
  const pushes = [];
  const restore = withFetch(turnstileFn, pushes);
  try {
    const res = await onRequestPost({ request: post(fields), env: { ...env, INBOX } });
    return { row: INBOX.rows[0], pushes, status: res.status };
  } finally { restore(); }
}

await test('trap filled by autofill + Turnstile passes: kept as a real lead, flagged, push sent', async () => {
  const r = await submit({ ...good, lph_x7q: 'Cristina Reyes' }, turnstile(true));
  assert.equal(r.status, 200);
  assert.equal(r.row.spam_status, 'ok');
  assert.equal(r.row.spam_reason, null);
  assert.equal(r.row.problems, TRAP_NOTE);
  assert.equal(r.pushes.length, 1);
});

await test('trap filled + Turnstile fails: spam, no push, visitor still sees ok', async () => {
  const r = await submit({ ...good, lph_x7q: 'http://seo.example' }, turnstile(false, ['invalid-input-response']));
  assert.equal(r.status, 200);
  assert.equal(r.row.spam_status, 'spam');
  assert.match(r.row.spam_reason, /hidden field filled in, and Turnstile failed/);
  assert.equal(r.pushes.length, 0);
});

await test('trap filled + Turnstile unreachable: spam (reviewable), no push', async () => {
  const r = await submit({ ...good, lph_x7q: 'x' }, async () => new Response('oops', { status: 503 }));
  assert.equal(r.row.spam_status, 'spam');
  assert.match(r.row.spam_reason, /Turnstile could not check it/);
  assert.equal(r.pushes.length, 0);
});

await test('old trap name (company_site) from a cached page follows the same rules', async () => {
  const r = await submit({ ...good, company_site: 'Acme' }, turnstile(true));
  assert.equal(r.row.spam_status, 'ok');
  assert.equal(r.row.problems, TRAP_NOTE);
});

await test('trap note is added after other problems', async () => {
  const r = await submit({ ...good, email: 'nope', lph_x7q: 'x' }, turnstile(true));
  assert.match(r.row.problems, /^email looks wrong .*; The hidden spam-trap field/);
});

await test('decideSpam: Turnstile always decides', () => {
  assert.deepEqual(decideSpam(false, { status: 'ok', reason: null }), { status: 'ok', reason: null, note: null });
  assert.equal(decideSpam(false, { status: 'unverified', reason: 'x' }).status, 'unverified');
  assert.equal(decideSpam(true, { status: 'ok', reason: null }).status, 'ok');
  assert.equal(decideSpam(true, { status: 'spam', reason: 'r' }).status, 'spam');
  assert.equal(decideSpam(true, { status: 'unverified', reason: 'r' }).status, 'spam');
});

await test('contact.html trap: nonsense name/label/autocomplete, off screen, hidden, no Tab stop', () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  const input = html.match(/<input[^>]*name="lph_x7q"[^>]*>/s)?.[0];
  assert.ok(input, 'trap input with name="lph_x7q" exists');
  assert.equal(HONEYPOT, 'lph_x7q');
  assert.match(input, /tabindex="-1"/);
  assert.match(input, /autocomplete="lph-x7q-ignore"/);
  assert.match(input, /data-1p-ignore/);
  const wrap = html.match(/<div class="lph-x" aria-hidden="true"[^>]*>([\s\S]*?)<\/div>/)?.[1];
  assert.ok(wrap, 'wrapper is aria-hidden');
  // Nothing autofill could recognize in the trap's name, id or label.
  assert.doesNotMatch(wrap, /website|company|url|phone|email|name=\"name|address|org|tel|fax/i);
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.lph-x \{ position: absolute; left: -10000px;/);
  assert.doesNotMatch(html, /company_site/);
  // Hidden even with an old cached styles.css: the hiding styles are inline too.
  assert.match(html, /<div class="lph-x" aria-hidden="true" style="position:absolute;left:-10000px;[^"]*overflow:hidden;/);
});

await test('every page loads the same versioned styles.css (browsers cache it for 4 hours)', () => {
  const versions = ['index', 'enhancements', 'faq', 'contact'].map((p) =>
    readFileSync(new URL(`../${p}.html`, import.meta.url), 'utf8').match(/href="styles\.css(\?v=[^"]+)?"/)?.[1]);
  assert.ok(versions[0], 'styles.css link has ?v=');
  assert.ok(versions.every((v) => v === versions[0]), `same version everywhere: ${versions}`);
});

await test('Turnstile fails: saved as spam, no push', async () => {
  const { env, sub } = await vapidEnv();
  const INBOX = fakeInbox({ subs: [sub] });
  const pushes = [];
  const restore = withFetch(turnstile(false, ['invalid-input-response']), pushes);
  try { await onRequestPost({ request: post(good), env: { ...env, INBOX } }); } finally { restore(); }
  assert.equal(INBOX.rows[0].spam_status, 'spam');
  assert.equal(pushes.length, 0);
});

await test('Turnstile down: saved as unverified and still pushes', async () => {
  const { env, sub } = await vapidEnv();
  const INBOX = fakeInbox({ subs: [sub] });
  const pushes = [];
  const restore = withFetch(async () => new Response('oops', { status: 503 }), pushes);
  try { await onRequestPost({ request: post(good), env: { ...env, INBOX } }); } finally { restore(); }
  assert.equal(INBOX.rows[0].spam_status, 'unverified');
  assert.equal(pushes.length, 1);
});

await test('another website posting our form: 403, nothing saved', async () => {
  const INBOX = fakeInbox();
  const res = await onRequestPost({ request: post(good, { origin: 'https://evil.example' }), env: { INBOX } });
  assert.equal(res.status, 403);
  assert.equal(INBOX.rows.length, 0);
});

await test('database down: visitor told it failed (500)', async () => {
  const restore = withFetch(turnstile(true), []);
  try {
    const res = await onRequestPost({ request: post(good), env: { TURNSTILE_SECRET: 's', INBOX: fakeInbox({ failInsert: true }) } });
    assert.equal(res.status, 500);
  } finally { restore(); }
});

await test('no JavaScript: plain form post redirects to the thank-you', async () => {
  const restore = withFetch(turnstile(true), []);
  try {
    const res = await onRequestPost({ request: post(good, { json: false }), env: { TURNSTILE_SECRET: 's', INBOX: fakeInbox() } });
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('Location'), '/contact?sent=1#sent');
  } finally { restore(); }
});

await test('push runs after the reply when waitUntil is available', async () => {
  const { env, sub } = await vapidEnv();
  const INBOX = fakeInbox({ subs: [sub] });
  const pushes = [];
  const jobs = [];
  const restore = withFetch(turnstile(true), pushes);
  try {
    await onRequestPost({ request: post(good), env: { ...env, INBOX }, waitUntil: (p) => jobs.push(p) });
    assert.equal(jobs.length, 1);
    await Promise.all(jobs);
  } finally { restore(); }
  assert.equal(pushes.length, 1);
});

await test('middleware blocks private files, including encoded and ../ tricks', async () => {
  const { isBlocked } = await import('../functions/_middleware.js');
  for (const p of ['/CLAUDE.md', '/claude.md', '/%43LAUDE.md', '/CLAUDE%2Emd', '/%2543LAUDE.md', '/scripts/test-inquiry.mjs',
    '/%73cripts/test-inquiry.mjs', '/assets/..%2Fscripts/x.mjs', '/assets/%2E%2E/CLAUDE.md', '/functions/api/inquiry.js',
    '/.gitignore', '/%2Egitignore', '/.dev.vars', '/.git/config', '/.claude/settings.local.json', '/_baseline/index.html',
    '/x/../.dev.vars', '/%E0%A4%A']) {
    assert.ok(isBlocked(p), `should block ${p}`);
  }
  for (const p of ['/', '/contact', '/contact.html', '/faq', '/enhancements.html', '/styles.css', '/robots.txt',
    '/sitemap.xml', '/api/inquiry', '/assets/favicon.png', '/scripts-and-more']) {
    assert.ok(!isBlocked(p), `should allow ${p}`);
  }
});

await test('homepage: reviews section and Google review links; contact pre-selects Brand / Corporate', async () => {
  const home = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const contact = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  assert.doesNotMatch(home, /id="brands"|corp-/);
  assert.equal(home.split('id="reviews"').length, 2);
  assert.deepEqual([...home.matchAll(/class="rev-name">([^<]+)</g)].map((m) => m[1]), ['Kenya R.', 'Lupe P.', 'Christina T.']);
  const reviews = home.match(/<a href="https:\/\/share\.google\/HSGGs8JVuBQkYV2aM"[^>]*>/g) || [];
  assert.equal(reviews.length, 2);
  for (const a of reviews) assert.match(a, /target="_blank" rel="noopener"/);
  // The section order: Packages, Kind words, Coverage, FAQ, Start with the date.
  const order = ['id="experiences"', 'id="reviews"', 'id="coverage"', 'id="faq"', 'id="inquire"'].map((x) => home.indexOf(x));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), `section order ${order}`);
  assert.match(contact, /<select id="event_type" name="event_type" required>\s*<option value="" disabled selected>Choose one<\/option>/);
  assert.match(contact, /<option value="Brand \/ Corporate">/);
  assert.match(contact, /params\.get\('type'\)[^\n]*=== 'corporate'\) document\.getElementById\('event_type'\)\.value = 'Brand \/ Corporate'/);
});

await test('event type: missing or the "Choose one" placeholder is saved as empty', async () => {
  for (const v of [undefined, '', 'Choose one', ' choose ONE ']) {
    const r = parseInquiry({ ...good, event_type: v }, '/contact.html');
    assert.equal(r.event_type, null, `event_type ${JSON.stringify(v)}`);
    assert.ok(!pushMessage(r).body.includes('Choose one'));
  }
  assert.equal(parseInquiry({ ...good, event_type: 'Brand / Corporate' }, '/').event_type, 'Brand / Corporate');
});

await test('no page links to the removed homepage #included section', async () => {
  for (const page of ['index.html', 'faq.html', 'enhancements.html', 'contact.html']) {
    const html = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
    assert.ok(!/#included\b|id="included"/.test(html), `${page} still references #included`);
  }
});

await test('contact form mobile fixes: date/time fit the card, body-font labels, iOS empty hints', async () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const fixesStart = css.indexOf('/* Contact form mobile fixes */');
  const nextSection = css.indexOf('/* Review cards */', fixesStart); // the section after it
  const fixes = css.slice(fixesStart, nextSection === -1 ? undefined : nextSection);
  assert.ok(css.includes('/* Contact form mobile fixes */'));
  assert.match(fixes, /\.field input\[type="date"\] \{[^}]*min-width: 0;[^}]*-webkit-appearance: none;/);
  assert.match(fixes, /\.field label,\s*\.contact-form-section \.enh-field legend \{ font-family: var\(--font-body\); \}/);
  assert.match(fixes, /@supports \(-webkit-touch-callout: none\)/);
  assert.match(html, /<div class="field" data-hint="Select date">\s*<label for="event_date">/);
  // Review cards: every rule scoped to the reviews section.
  const revCss = css.slice(css.indexOf('/* Review cards */')).replace(/\/\*[\s\S]*?\*\//g, '');
  for (const sel of revCss.match(/[^{}]+(?=\{)/g).map((x) => x.trim()))
    for (const part of sel.split(',')) assert.match(part.trim(), /rev-section/, `unscoped review selector: ${part}`);
  assert.ok(!/Select time|type="time"|cf-time/.test(html + css), 'time-input leftovers');
  // Every rule in the section is scoped to the contact form.
  for (const sel of fixes.replace(/\/\*[\s\S]*?\*\//g, '').match(/[^{}]+(?=\{)/g).map((x) => x.trim()).filter((x) => !x.startsWith('@')))
    for (const part of sel.split(',')) assert.match(part.trim(), /contact-form-section/, `unscoped selector: ${part}`);
});

await test('time dropdowns: 15-minute steps, 12-hour labels, HH:MM values the parser accepts', async () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  const opts = (id) => {
    const sel = html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))[1];
    return [...sel.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)<\/option>/g)].map((m) => ({ v: m[1], attrs: m[2], label: m[3] }));
  };
  const label = (v, nd) => { const [h, m] = v.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}${nd ? ' (next day)' : ''}`; };
  const steps = (from, to) => { const out = []; for (let t = from; t <= to; t += 15) out.push(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`); return out; };
  for (const [id, want] of [
    ['start_time', steps(7 * 60, 23 * 60 + 45).map((v) => [v, label(v)])],
    ['end_time', [...steps(7 * 60 + 15, 23 * 60 + 45).map((v) => [v, label(v)]), ...steps(0, 120).map((v) => [v, label(v, true)])]],
  ]) {
    const o = opts(id);
    assert.deepEqual([o[0].v, o[0].label, /disabled selected/.test(o[0].attrs)], ['', 'Choose a time', true], `${id} placeholder`);
    assert.deepEqual(o.slice(1).map((x) => [x.v, x.label]), want, `${id} options`);
    for (const x of o.slice(1)) assert.equal(validTime(x.v), x.v);
  }
  assert.equal(opts('end_time').find((x) => x.v === '01:00').label, '1:00 AM (next day)');
  assert.equal(opts('start_time').find((x) => x.v === '18:30').label, '6:30 PM');
  // A late booking from the dropdowns: 9 PM to 1 AM = 4 hours.
  const d = JSON.parse(parseInquiry({ ...good, start_time: '21:00', end_time: '01:00' }, '/contact').details_json);
  assert.deepEqual([d['Start time'], d['End time'], d.Hours], ['21:00', '01:00', 4]);
});

await test('duration line: overnight only via "(next day)" end times; earlier same-day end or same time blocks sending', async () => {
  const html = readFileSync(new URL('../contact.html', import.meta.url), 'utf8');
  // Run the page's own duration script against stand-in elements built from the real options.
  const code = html.slice(html.indexOf("  var startInput = document.getElementById('start_time');"), html.indexOf('  updateDuration();'));
  const options = (id) => [...html.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))[1]
    .matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => ({ value: m[1], text: m[2] }));
  const el = (id) => {
    const opts = options(id);
    return { options: opts, selectedIndex: 0, validity: '', get value() { return opts[this.selectedIndex].value; },
      pick(v) { this.selectedIndex = opts.findIndex((o) => o.value === v); assert.ok(this.selectedIndex > 0, v); },
      setCustomValidity(m) { this.validity = m; }, addEventListener() {} };
  };
  const start = el('start_time'), end = el('end_time');
  const line = { textContent: '', cls: new Set(), classList: { add(c) { line.cls.add(c); }, remove(c) { line.cls.delete(c); } } };
  const document = { getElementById: (id) => ({ start_time: start, end_time: end, duration: line })[id] };
  const updateDuration = new Function('document', `${code}; return updateDuration;`)(document);
  const run = (s, e) => { start.pick(s); end.pick(e); updateDuration(); return [line.textContent, line.cls.has('is-error'), end.validity !== '']; };
  const before = "End time is before start time. Pick a later time, or a 'next day' time if your event goes past midnight.";
  assert.deepEqual(run('18:30', '22:30'), ["That's 4 hours.", false, false]);
  assert.deepEqual(run('21:00', '01:00'), ["That's 4 hours, ending after midnight.", false, false]);
  assert.deepEqual(run('23:45', '02:00'), ["That's 2 hours 15 minutes, ending after midnight.", false, false]);
  assert.deepEqual(run('20:00', '00:00'), ["That's 4 hours, ending after midnight.", false, false]);
  assert.deepEqual(run('21:00', '20:00'), [before, true, true]);
  assert.deepEqual(run('09:00', '07:15'), [before, true, true]);
  assert.match(run('19:00', '19:00')[0], /same as the start time/);
  assert.deepEqual(run('19:00', '19:00').slice(1), [true, true]);
  assert.deepEqual(run('21:00', '23:00'), ["That's 2 hours.", false, false], 'fixing it clears the error');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
