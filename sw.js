/* سيستم شوت service worker v4: ملفات بإصدار جديد (styles-v4/app-v4/data-v4)
   عشان كاش النسخ القديمة ما يمسكش الشكل القديم. شبكة أولًا وكاش احتياطي
   للشغل من غير نت. البيانات وإعداد المزامنة في localStorage. */
const CACHE = "shot-pwa-v4";
const SHELL = ["./","./index.html","./styles-v4.css","./app-v4.js","./data-v4.js","./manifest.webmanifest","./icon.svg","./logo.svg"];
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
