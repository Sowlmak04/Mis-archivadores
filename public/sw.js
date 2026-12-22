// Generated release metadata follows. Run npm run version:generate after changes.
const RELEASE = {"version":"0.12.0","build":"2e4470b7977d16690a87bb4f2368ec03e0389826dcad5a2cc1f2c0e941dcf612","assets":{"app.js":{"hash":"8ad55ba5234af2fd811de6d9f56484eb3dd68e07ffc47ed20f5395d42ec5cd48","type":"javascript"},"styles.css":{"hash":"bb1d99a50c399e0b875bfc7ad20a2c6804bcbde2cc6e96ea9ca52a0e8c5136a3","type":"text/css"},"manifest.webmanifest":{"hash":"5f451f211a1e27ec3d23bd98d3f5d79245b39eba5887879a87bc49e52ecb9dff","type":"application/manifest+json"},"assets/icon.svg":{"hash":"97face2398181cca5304cef81e44e0eb3c1772f164f95be1deb98a5d0bedd2cb","type":"image/svg+xml"},"assets/icon-180.png":{"hash":"7a3f08dcf6ec0f85121019e3ee455ca1896db9d7b23ae18e3286fa3d443dc8ff","type":"image/png"},"assets/icon-192.png":{"hash":"cb08988bc221e370d0d09be79fd297f279471f9dd6230bd4c3222835e135d66b","type":"image/png"},"assets/icon-512.png":{"hash":"966ffb7ee993aebe5543adfeef91de0702c2ff077280f2f6cb36fa26c14e5701","type":"image/png"},"index.html":{"hash":"c7b1b8d447c12874c42e2e315e1f58fb5096bbceb78b010607cffd91c475aa4b","type":"text/html"}}};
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
