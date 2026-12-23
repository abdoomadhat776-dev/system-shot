/* سيستم شوت service worker v2: شبكة أولًا لملفات الواجهة عشان التحديث يوصل
   من غير إعادة تثبيت، وكاش احتياطي للشغل من غير نت. البيانات في localStorage. */
const CACHE = "shot-pwa-v2";
const SHELL = ["./","./index.html","./styles.css","./app.js","./data.js","./manifest.webmanifest","./icon.svg","./logo.svg"];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  e.respondWith(fetch(e.request).then((res) => {
    const copy = res.clone();
    caches.open(CACHE).then((c) => c.put(e.request, copy));
    return res;
  }).catch(() => caches.match(e.request)));
});
