/* Clipia France Store — service worker
   Installation de la PWA + consultation hors ligne des pages et
   visuels déjà visités : chaque page et chaque fichier consultés
   sont gardés en cache et resservis hors ligne. */
var CACHE = "clipia-france-store-v1";

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (cache) {
      /* Pré-cache de la page d'accueil (portée du service worker). */
      return cache.add(self.registration.scope).catch(function () {});
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        return k === CACHE ? null : caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    /* Pages : réseau d'abord, cache en secours (hors ligne). */
    e.respondWith(
      fetch(req).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        return res;
      }).catch(function () {
        return caches.match(req).then(function (hit) {
          return hit || caches.match(self.registration.scope);
        });
      })
    );
    return;
  }

  /* Fichiers (images, manifeste, icônes…) : cache d'abord, réseau
     ensuite, et mise en cache de tout ce qui est consulté. */
  e.respondWith(
    caches.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res && res.status === 200) {
          var copy = res.clone();
          caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        }
        return res;
      });
    })
  );
});
