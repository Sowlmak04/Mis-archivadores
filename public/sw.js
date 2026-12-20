// Generated release metadata follows. Run npm run version:generate after changes.
const RELEASE = {"version":"0.12.0","build":"ca5fcee935c0177597efe79dce1997bf5c3150a0d1cb112744cf886e2e36fa51","assets":{"app.js":{"hash":"bc2ade0e16531b86cfb13500c0cb579e231ff48924719eca2a7f667de27f3da9","type":"javascript"},"styles.css":{"hash":"7e0b553bdd5e927df17acf3bc14a2d60abfb77921ae64911be8b0bca5038acba","type":"text/css"},"manifest.webmanifest":{"hash":"5f451f211a1e27ec3d23bd98d3f5d79245b39eba5887879a87bc49e52ecb9dff","type":"application/manifest+json"},"assets/icon.svg":{"hash":"97face2398181cca5304cef81e44e0eb3c1772f164f95be1deb98a5d0bedd2cb","type":"image/svg+xml"},"assets/icon-180.png":{"hash":"7a3f08dcf6ec0f85121019e3ee455ca1896db9d7b23ae18e3286fa3d443dc8ff","type":"image/png"},"assets/icon-192.png":{"hash":"cb08988bc221e370d0d09be79fd297f279471f9dd6230bd4c3222835e135d66b","type":"image/png"},"assets/icon-512.png":{"hash":"966ffb7ee993aebe5543adfeef91de0702c2ff077280f2f6cb36fa26c14e5701","type":"image/png"},"index.html":{"hash":"7979f3dc3760d11615f5a5c0391be0bc2f801b8c8cf80acce38d72f52b9d3530","type":"text/html"}}};
const CACHE = `mis-archivadores-release-${RELEASE.build}`;
const PREFIX = "mis-archivadores-";
const base = new URL("./", self.location.href);
const expected = new Map(Object.entries(RELEASE.assets).map(([path, value]) => [new URL(path === "index.html" ? "./" : path, base).href, value]));

async function fetchVerified(url, metadata) {
  const response = await fetch(url, { cache: "no-store", redirect: "error" });
  const contentType = (response.headers.get("content-type") || "").split(";", 1)[0].trim().toLowerCase();
  const validType = metadata.type === "javascript" ? /^(text|application)\/javascript$/.test(contentType) : contentType === metadata.type;
  if (!response.ok || response.redirected || response.url !== url || !validType) throw new Error("Invalid release response: " + url);
  const bytes = await response.clone().arrayBuffer();
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), byte => byte.toString(16).padStart(2, "0")).join("");
  if (digest !== metadata.hash) throw new Error("Release content mismatch: " + url);
  return response;
}

async function installRelease() {
  const cache = await caches.open(CACHE);
  try {
    for (const [url, metadata] of expected) {
      const response = await fetchVerified(url, metadata);
      await cache.put(url, response);
    }
  } catch (error) {
    await caches.delete(CACHE);
    throw error;
  }
}
self.addEventListener("install", event => event.waitUntil(installRelease()));
self.addEventListener("activate", event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith(PREFIX) && key !== CACHE) await caches.delete(key);
})()));
self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== base.origin || url.pathname.startsWith("/api/")) return;
  const assetUrl = request.mode === "navigate" && (url.pathname === base.pathname || url.pathname === new URL("index.html", base).pathname)
    ? base.href : url.href;
  if (!expected.has(assetUrl)) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const response = await cache.match(assetUrl);
    if (response) return response;
    try {
      const recovered = await fetchVerified(assetUrl, expected.get(assetUrl));
      await cache.put(assetUrl, recovered.clone());
      return recovered;
    } catch {
      return Response.error();
    }
  })());
});
