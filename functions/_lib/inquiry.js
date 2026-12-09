// Website inquiry form -> liora-inbox (the ONLY database this site is bound to: env.INBOX).
// The Liora CRM copies new rows into its own database; this site never touches CRM data.
//
// Spam protection: Cloudflare Turnstile (checked here with TURNSTILE_SECRET) + a hidden
// honeypot field. Spam is still saved (spam_status = 'spam') so it can be reviewed in the
// CRM ("filtered as spam · Review"); it just doesn't send a notification.
// If Turnstile itself can't be reached, the inquiry is saved as 'unverified' and still
// notifies: a real lead is never lost because of an outage.
//
// Tests: node scripts/test-inquiry.mjs

export const MAX_BODY_BYTES = 20000;
// Hidden spam-trap field. A nonsense name so browser/password-manager autofill never fills it.
// 'company_site' was the first name (autofill filled it for a real person); still read, in
// case an old copy of the page is open somewhere.
export const HONEYPOT = 'lph_x7q';
export const HONEYPOT_OLD = 'company_site';
export const TRAP_NOTE = 'The hidden spam-trap field was filled in (probably browser autofill), but Turnstile passed, so it was kept.';

// Turnstile is the stronger signal, so it always decides:
//   trap empty            -> Turnstile's answer
//   trap filled + ok      -> ok, with a note to check
//   trap filled + spam    -> spam
//   trap filled + Turnstile couldn't run -> spam (the trap is the only signal; reviewable in the CRM)
export function decideSpam(trapFilled, turnstile) {
  if (!trapFilled) return { ...turnstile, note: null };
  if (turnstile.status === 'ok') return { status: 'ok', reason: null, note: TRAP_NOTE };
  return {
    status: 'spam',
    reason: `hidden field filled in, and ${turnstile.status === 'spam' ? 'Turnstile failed' : 'Turnstile could not check it'}${turnstile.reason ? ` (${turnstile.reason})` : ''}`,
    note: null,
  };
}
const TURNSTILE_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

// Pages allowed to post the form. Anything else is refused (another site can't use our form).
export function allowedOrigin(origin) {
  if (!origin) return true; // some privacy browsers drop it; Turnstile still applies
  try {
    const u = new URL(origin);
    if (u.protocol === 'https:') {
      return u.hostname === 'lioraphoto.co'
        || u.hostname === 'www.lioraphoto.co'
        || u.hostname === 'liora-website.pages.dev'
        || u.hostname.endsWith('.liora-website.pages.dev'); // preview deployments
    }
    return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

const clip = (v, n) => {
  if (v == null) return null;
  const t = String(v).replace(/\u0000/g, '').trim();
  return t ? t.slice(0, n) : null;
};

function validDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) return null;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? v : null;
}

// "HH:MM" (24-hour, what <input type="time"> sends; seconds dropped) or null.
export function validTime(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)(:[0-5]\d)?$/.exec(v || '');
  return m ? `${m[1]}:${m[2]}` : null;
}

// Booth hours from start to end. An end earlier than the start is the next day
// (21:00 -> 01:00 = 4). Equal times = 0 (not a real booking). Rounded to the minute.
export function eventHours(start, end) {
  const min = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const total = (min(end) - min(start) + 1440) % 1440;
  return Math.round((total / 60) * 100) / 100;
}

// Form fields -> a liora-inbox row (plus the problems found). Never throws.
export function parseInquiry(fields, page) {
  const get = (k) => (typeof fields[k] === 'string' ? fields[k] : null);
  const problems = [];

  const name = clip(get('name'), 200);
  const email = clip(get('email'), 320);
  const phone = clip(get('phone'), 40);
  const rawDate = clip(get('event_date'), 40);
  const eventDate = validDate(rawDate);

  if (!name) problems.push('no name');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) problems.push(`email looks wrong (${email})`);
  if (!email && !phone) problems.push('no email or phone');
  if (rawDate && !eventDate) problems.push(`event date not understood (${rawDate})`);
  if (phone && phone.replace(/\D/g, '').length < 7) problems.push(`phone looks short (${phone})`);

  // Package, guests and times go into details_json under these exact keys. The CRM import
  // (liora-crm functions/_lib/intake.js) reads "Package", "Start time" and "End time" into
  // the event's own fields; anything else shows as a line in the event notes. No new inbox
  // columns, so an older CRM still works: it just shows them as note lines.
  const details = {};
  const pkg = clip(get('package'), 60);
  if (pkg) details.Package = pkg; // "Not sure yet" sends an empty value
  const guests = clip(get('guests'), 40);
  if (guests) details.Guests = guests;
  const startRaw = clip(get('start_time'), 10);
  const endRaw = clip(get('end_time'), 10);
  const start = validTime(startRaw);
  const end = validTime(endRaw);
  if (startRaw && !start) problems.push(`start time not understood (${startRaw})`);
  if (endRaw && !end) problems.push(`end time not understood (${endRaw})`);
  if (start) details['Start time'] = start;
  if (end) details['End time'] = end;
  if (start && end) {
    const hours = eventHours(start, end);
    if (hours) details.Hours = hours;
    else problems.push('start and end time are the same');
  }
  const heard = clip(get('heard_about'), 60);
  if (heard) details['Heard about us'] = heard;
  // The form always sends "No" (hidden) unless the box is ticked ("Yes" comes first).
  // Missing = an old cached form that never asked, so nothing is recorded.
  const sms = get('sms_consent');
  if (sms === 'Yes' || sms === 'No') details['SMS consent'] = sms;
  const enh = clip(get('enhancements'), 500);
  if (enh) details.Enhancements = enh;
  const intent = clip(get('intent'), 20);
  if (intent === 'book') details['Clicked'] = 'Book Now';

  return {
    name,
    email,
    phone,
    event_date: eventDate,
    // The "Choose one" placeholder is disabled so browsers never send it; drop it if a script does.
    event_type: /^\s*choose one\s*$/i.test(get('event_type') || '') ? null : clip(get('event_type'), 100),
    venue: clip(get('venue'), 300),
    message: clip(get('message'), 5000),
    details_json: Object.keys(details).length ? JSON.stringify(details) : null,
    page: clip(page, 200),
    problems: problems.length ? problems.join('; ') : null,
    empty: !name && !email && !phone && !clip(get('message'), 10),
  };
}

// Ask Cloudflare whether the Turnstile token is real.
// Returns { status: 'ok' | 'spam' | 'unverified', reason }.
export async function checkTurnstile(token, secret, ip, fetchImpl = fetch) {
  if (!secret) return { status: 'unverified', reason: 'TURNSTILE_SECRET is not set' };
  if (!token) return { status: 'spam', reason: 'no Turnstile token' };
  try {
    const body = new FormData();
    body.append('secret', secret);
    body.append('response', String(token).slice(0, 2048));
    if (ip) body.append('remoteip', ip);
    const res = await fetchImpl(TURNSTILE_URL, { method: 'POST', body });
    if (!res.ok) return { status: 'unverified', reason: `Turnstile HTTP ${res.status}` };
    const out = await res.json();
    if (out.success) return { status: 'ok', reason: null };
    const codes = (out['error-codes'] || []).join(', ') || 'failed';
    // Errors about OUR setup (bad secret) are not the visitor's fault.
    if (/invalid-input-secret|missing-input-secret|internal-error/.test(codes)) {
      return { status: 'unverified', reason: `Turnstile: ${codes}` };
    }
    return { status: 'spam', reason: `Turnstile: ${codes}` };
  } catch (err) {
    return { status: 'unverified', reason: `Turnstile unreachable: ${err.message}` };
  }
}

// "New inquiry: Cristina Reyes · Wedding · Sat, Mar 14, 2027"
export function pushMessage(inq) {
  const parts = [inq.name || inq.email || inq.phone || 'Website visitor'];
  if (inq.event_type) parts.push(inq.event_type);
  if (inq.event_date) {
    const d = new Date(`${inq.event_date}T12:00:00Z`);
    parts.push(d.toLocaleDateString('en-US', {
      weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
    }));
  }
  return {
    title: 'New inquiry',
    body: parts.join(' · ').slice(0, 180),
    url: '/#/today',
    tag: 'liora-inquiry',
  };
}
