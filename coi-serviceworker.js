// Adds COOP/COEP headers to this site's own responses so browsers that
// support it become cross-origin isolated, which lets the FFmpeg fallback use
// its faster multithreaded core. The app works without it.

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" && request.method !== "HEAD") return;
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;
  // Cross-origin requests (CDN downloads) are left to the browser untouched.
  if (new URL(request.url).origin !== self.location.origin) return;

  event.respondWith(fetch(request).then((response) => {
    if (response.status === 0 || response.type === "opaque" || response.type === "opaqueredirect") return response;
    const headers = new Headers(response.headers);
    headers.set("Cross-Origin-Opener-Policy", "same-origin");
    headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    headers.set("Cross-Origin-Resource-Policy", "same-origin");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }));
});
