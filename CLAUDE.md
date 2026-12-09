# Liora Photo Co. website (lioraphoto.co)

Static marketing site for Liora Photo Co. (Houston photo booth rentals): plain HTML + one
`styles.css`, no build step. Hosted on Cloudflare Pages, project **liora-website**, which
auto-deploys from GitHub `main` (tmedi41/liora-website). The only server code is the contact
form's Pages Function.

The booking CRM is a separate repo (`~/Projects/liora-crm`, crm.lioraphoto.co). It imports
the inquiries this site saves; see "Contact form" below.

## Key rules

1. **Bump the stylesheet version whenever `styles.css` changes.** Browsers cache `styles.css`
   for 4 hours (`max-age=14400`), so returning visitors would get the new HTML with the old CSS.
   Every page links it as `styles.css?v=<version>` (`index.html`, `enhancements.html`,
   `faq.html`, `contact.html`): change the number on **all** pages in the same commit, e.g.
   `20261201-2` → `20261215-1`. `node scripts/test-inquiry.mjs` fails if the pages disagree.
2. **The contact form posts to `/api/inquiry`** (our own Pages Function). No Formspree, no
   other form service.
3. **The website is bound only to the `liora-inbox` D1 database, never to `liora-crm`.** A
   problem on the public site must never be able to reach clients, events or payments. The
   CRM reads `liora-inbox` and copies new leads in itself.
4. **Pages settings must exist in both Production and Preview** (Workers & Pages →
   liora-website → Settings, environment switch at the top). Settings only apply to *new*
   deployments: after changing them, redeploy (Deployments → ⋯ → Retry deployment).
5. **Test on a preview branch before merging to `main`.** Work on a branch, push it, test at
   `https://<branch-name>.liora-website.pages.dev`, and only merge to `main` (= live) once
   it's checked. Check a 390px-wide phone and desktop.

Never commit secrets. Local secrets go in `.dev.vars` (gitignored).

## Contact form (`contact.html` → `functions/api/inquiry.js`)

- Saves each inquiry to `liora-inbox.inquiries` and sends a web push ("New inquiry: name ·
  type · date") to the phones in `liora-inbox.push_subscriptions`. The CRM imports the rows.
- Package, guest count and start/end time travel in `details_json` under the keys `Package`,
  `Guests`, `Start time`, `End time` (HH:MM) and `Hours` (an end before the start is the next
  day). The CRM's `functions/_lib/intake.js` maps Package and the times into the event's own
  fields; rename a key on both sides together. Homepage package buttons link
  `contact.html?package=signature|grand|elite` to pre-select it.
- Also in `details_json`, shown as CRM note lines: `Heard about us` (required dropdown) and
  `SMS consent` (`Yes`/`No`). The SMS checkbox comes before a hidden `sms_consent=No` input
  and the function keeps a name's first value, so unticked = No without JavaScript.
- **Spam:** Cloudflare Turnstile (site key in `contact.html`, public; localhost uses the test
  key) + a hidden trap field `lph_x7q`. Turnstile always decides: trap filled but Turnstile
  passed = kept as a real lead with a note (browser autofill can fill hidden fields). Spam is
  saved as `spam` for review in the CRM, without a push. If Turnstile can't be reached the
  inquiry is saved as `unverified` and still pushes.
- The trap field must stay invisible: hidden off screen with **inline** styles (not
  `display:none`), `aria-hidden="true"` on its wrapper, `tabindex="-1"`, and a name, label and
  `autocomplete` value that look like no real field.
- Only `lioraphoto.co`, `liora-website.pages.dev` (and its previews) and localhost may post.
- `functions/_lib/webpush.js` is the **same file** as in the CRM repo; change both together.

### Pages settings (Production **and** Preview)

| Name | Type | Value |
|---|---|---|
| `INBOX` | D1 binding | liora-inbox (never liora-crm) |
| `TURNSTILE_SECRET` | Secret | Turnstile widget secret key |
| `VAPID_PRIVATE_KEY` | Secret | same as the CRM's |
| `VAPID_PUBLIC_KEY` | Text | same as the CRM's `wrangler.toml` |
| `VAPID_SUBJECT` | Text | `https://lioraphoto.co` |

Turnstile widget hostnames: `lioraphoto.co`, `liora-website.pages.dev`.

## Files that must not be served

The site is served from the repo root, so every committed file is public unless blocked.
`functions/_middleware.js` returns 404 for `CLAUDE.md`, `scripts/`, `functions/`,
`_baseline/` and every dotfile or dot-folder. It decodes the path first, so encoded tricks
like `/%73cripts/...` don't get past it. `_routes.json` keeps `/assets/*` out of the
function, so images and video never run it. Add a pattern there for any new non-public
file or folder, and never commit anything private.

## Local testing

```bash
node scripts/test-inquiry.mjs        # form function + page checks (no network)

# Run the site locally (uses the CRM repo's wrangler and shares its local liora-inbox,
# so test inquiries show up in the local CRM). Needs .dev.vars with Turnstile TEST keys.
~/Projects/liora-crm/node_modules/.bin/wrangler pages dev . --port 8791 --inspector-port 9331 \
  --d1 INBOX=2be69251-deaf-461e-a054-0ffe798efe50 \
  --persist-to ~/Projects/liora-crm/.wrangler/state --compatibility-date 2026-11-01
```

`.dev.vars` (never committed): `TURNSTILE_SECRET=1x0000000000000000000000000000000AA`
(Cloudflare's always-pass test secret), plus the VAPID values.
