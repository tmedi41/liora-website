// The site is served from the repo root, so without this the server code in /functions
// could be downloaded as plain files. Not secret, but not for the public either: 404.
// (Only runs for /functions/* requests; normal page views never touch a function.)
export function onRequest() {
  return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
}
