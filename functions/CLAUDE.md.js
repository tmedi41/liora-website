// The site is served from the repo root, so without this CLAUDE.md (notes for working on
// this repo) would be public at /CLAUDE.md. Only runs for that one path.
export function onRequest() {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}
