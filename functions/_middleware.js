// The site is served straight from the repo root, so every committed file is downloadable
// unless blocked here. This decodes the path first, so /%73cripts/... or /%43LAUDE.md can't
// sneak past (a plain route only matches the undecoded path).
// _routes.json keeps /assets/* (images, video) out of this function entirely.
const BLOCKED = [
  /^\/claude\.md/,          // notes for working on this repo
  /^\/scripts(\/|$)/,       // tests
  /^\/functions(\/|$)/,     // server code (Pages doesn't publish it, but just in case)
  /^\/_baseline(\/|$)/,
  /^\/\./,                  // dotfiles and dot-folders: .gitignore, .dev.vars, .git, .claude, .wrangler
];

export function isBlocked(pathname) {
  let p = pathname;
  try {
    // Decode repeatedly (max 3) so double-encoding doesn't help either.
    for (let i = 0; i < 3; i += 1) {
      const d = decodeURIComponent(p);
      if (d === p) break;
      p = d;
    }
  } catch {
    return true; // malformed encoding: nothing legitimate looks like that
  }
  p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase();
  // Resolve ./ and ../ the way the file server would.
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '..') out.pop();
    else if (seg !== '.' && seg !== '') out.push(seg);
  }
  const norm = `/${out.join('/')}`;
  return BLOCKED.some((re) => re.test(norm));
}

export async function onRequest({ request, next }) {
  if (isBlocked(new URL(request.url).pathname)) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
  }
  return next();
}
