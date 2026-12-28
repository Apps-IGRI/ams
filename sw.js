/* Keeps IGRI AMS working offline. Pages are fetched fresh when online, so updates arrive on the next open. */
const CACHE="igri-ams-v10";const FILES=["./","index.html","cloud.js","config.js","manifest.webmanifest","icon-192.png","icon-512.png","font.woff2","font-ext.woff2","doc-font.js","logo.svg","privacy.html","verify.html"];
self.addEventListener("install",e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()));});
self.addEventListener("activate",e=>{e.waitUntil(self.clients.claim());});
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);if(e.request.method!=="GET"||u.origin!==location.origin)return;
  e.respondWith(fetch(e.request).then(r=>{const c=r.clone();caches.open(CACHE).then(x=>x.put(e.request,c));return r;}).catch(()=>caches.match(e.request,{ignoreSearch:true}).then(r=>r||caches.match("index.html"))));});
