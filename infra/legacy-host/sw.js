// Served as /sw.js on the former app hosts (LEGACY_HOSTNAMES), which 301 everything else to the app.
// Their installed workers keep serving the cached app: a worker update that gets a redirect fails, so
// this one has to come back 200. It takes over, drops the old app's caches and reloads each tab, which
// then reaches the network and the redirect. Vault data (OPFS) is left alone.
self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
      await self.registration.unregister();
      const windows = await self.clients.matchAll({ type: "window" });
      await Promise.all(windows.map((client) => client.navigate(client.url).catch(() => {})));
    })(),
  );
});
