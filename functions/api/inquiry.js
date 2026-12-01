// POST /api/inquiry  (the Contact page form)
//
// Saves the inquiry in liora-inbox (binding INBOX) and sends a web push to Tanya's phone.
// Bindings / secrets (Cloudflare dashboard -> liora-website -> Settings):
//   INBOX               D1 binding to liora-inbox (NEVER liora-crm)
//   TURNSTILE_SECRET    secret
//   VAPID_PRIVATE_KEY   secret (the same key as the CRM)
//   VAPID_PUBLIC_KEY    plain variable (the same as the CRM's wrangler.toml)
//   VAPID_SUBJECT       plain variable: https://lioraphoto.co
//
// Once the request gets here, a real visitor always sees "thank you": spam is quietly
// filed as spam, and if saving fails they're told to email instead.
import {
  HONEYPOT, HONEYPOT_OLD, MAX_BODY_BYTES, allowedOrigin, checkTurnstile, decideSpam, parseInquiry, pushMessage,
} from '../_lib/inquiry.js';
import { pushToAll } from '../_lib/webpush.js';

const wantsJson = (request) => (request.headers.get('Accept') || '').includes('application/json');

function reply(request, ok, status = 200) {
  if (wantsJson(request)) {
    return new Response(JSON.stringify(ok ? { ok: true } : { ok: false }), {
      status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }
  // Plain form post (no JavaScript): back to the Contact page with a message.
  return new Response(null, {
    status: 303,
    headers: { Location: ok ? '/contact?sent=1#sent' : '/contact?sent=0#sent', 'Cache-Control': 'no-store' },
  });
}

export async function onRequestPost({ request, env, waitUntil }) {
  if (!allowedOrigin(request.headers.get('Origin'))) return reply(request, false, 403);
  if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return reply(request, false, 413);

  let fields = {};
  try {
    const type = request.headers.get('Content-Type') || '';
    if (!/multipart\/form-data|application\/x-www-form-urlencoded/.test(type)) return reply(request, false, 415);
    const form = await request.formData();
    for (const [k, v] of form.entries()) if (typeof v === 'string' && !(k in fields)) fields[k] = v;
  } catch {
    return reply(request, false, 400);
  }

  const referer = request.headers.get('Referer');
  let page = '/contact.html';
  try { if (referer) page = new URL(referer).pathname; } catch { /* keep default */ }

  const inq = parseInquiry(fields, page);
  let spam;
  if (inq.empty) spam = { status: 'spam', reason: 'empty form', note: null };
  else {
    // Always ask Turnstile, even if the trap is filled: it is the stronger signal.
    const turnstile = await checkTurnstile(fields['cf-turnstile-response'], env.TURNSTILE_SECRET,
      request.headers.get('CF-Connecting-IP'));
    spam = decideSpam(Boolean(fields[HONEYPOT] || fields[HONEYPOT_OLD]), turnstile);
  }
  if (spam.note) inq.problems = inq.problems ? `${inq.problems}; ${spam.note}` : spam.note;

  if (!env.INBOX) {
    console.error('Inquiry not saved: the INBOX (liora-inbox) binding is missing');
    return reply(request, false, 500);
  }
  try {
    await env.INBOX.prepare(
      `INSERT INTO inquiries (name, email, phone, event_date, event_type, venue, message,
                              details_json, page, spam_status, spam_reason, problems)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(inq.name, inq.email, inq.phone, inq.event_date, inq.event_type, inq.venue, inq.message,
      inq.details_json, inq.page, spam.status, spam.reason, inq.problems).run();
  } catch (err) {
    console.error(`Inquiry not saved: ${err.message}`);
    return reply(request, false, 500);
  }

  if (spam.status !== 'spam') {
    // After the reply, so the visitor never waits for Apple's push service.
    const job = pushToAll(env.INBOX, pushMessage(inq), env).then((t) => {
      if (t.failed) console.error(`Inquiry push: ${t.sent} sent, ${t.failed} failed, ${t.removed} removed`);
    }).catch((err) => console.error(`Inquiry push failed: ${err.message}`));
    if (waitUntil) waitUntil(job); else await job;
  }
  return reply(request, true);
}

export function onRequest() {
  return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
}
