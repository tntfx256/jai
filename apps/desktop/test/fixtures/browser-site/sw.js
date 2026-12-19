// A service worker that takes over at once and answers /sw-ping itself, so a test can tell whether it is alive.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  if (new URL(event.request.url).pathname === "/sw-ping")
    event.respondWith(new Response("pong from sw"));
});
