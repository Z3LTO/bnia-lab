// Tampon a déménagé sur tampon.bnia.fr : ce service worker se retire et vide son cache.
self.addEventListener('install',()=>self.skipWaiting());
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(n=>n.startsWith('tampon-')).map(n=>caches.delete(n)))).then(()=>self.registration.unregister())));
