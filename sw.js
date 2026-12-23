/* سيستم شوت service worker v6: ملفات بإصدار جديد (styles-v6/app-v6/data-v6)
   عشان كاش النسخ القديمة ما يمسكش الشكل القديم. شبكة أولًا وكاش احتياطي
   للشغل من غير نت. البيانات وإعداد المزامنة في localStorage. */
const CACHE = "shot-pwa-v6";
const SHELL = ["./","./index.html","./styles-v6.css","./app-v6.js","./data-v6.js","./manifest.webmanifest","./icon.svg","./logo.svg"];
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
  }).catch(() => caches.match(e.request, { ignoreSearch: true })));
});
