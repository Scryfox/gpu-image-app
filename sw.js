/*
 * sw.js: lets the app open offline and be installed to the home screen.
 * Only the app's own files are cached. Calls to GPU providers are never touched.
 * Bump CACHE_NAME when you change any file listed in APP_FILES.
 */
'use strict';

const CACHE_NAME = 'gpu-image-v38';
const APP_FILES = [
  './',
  './index.html',
  './app.js',
  './providers.js',
  './saved-prompts.js',
  './styles.js',
  './loras.js',
  './camera-angle.js',
  './who-does-what.js',
  './two-characters.js',
  './swipe.js',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_FILES)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  // Remove caches from older versions.
  event.waitUntil(
    caches.keys()
      .then(names => Promise.all(names.filter(n => n !== CACHE_NAME).map(n => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  // Leave provider APIs, image downloads and anything not a plain GET alone.
  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) return;

  // Network first, so updates show up straight away; cached copy when offline.
  // `no-cache` makes the browser check with GitHub Pages every time instead of reusing a
  // copy for up to 10 minutes (its max-age). Unchanged files cost only a tiny "not modified" reply.
  event.respondWith(
    fetch(request, { cache: 'no-cache' })
      .then(response => {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
        return response;
      })
      .catch(() => caches.match(request))
  );
});
