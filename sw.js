const CACHE_NAME = 'receipt-scanner-v13';
const urlsToCache = [
  './',
  './index.html',
  './style.css?v=13',
  './parser.js?v=7',
  './app.js?v=12',
  './tests.html',
  './manifest.webmanifest',
  './icon.svg'
];

// Установка Service Worker и кэширование файлов
self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => {
        console.log('Opened cache');
        return cache.addAll(urlsToCache);
      })
  );
});

// Активация и очистка старого кэша
self.addEventListener('activate', event => {
  event.waitUntil(
    self.clients.claim().then(() => caches.keys()).then(cacheNames => {
      return Promise.all(
        cacheNames.map(cacheName => {
          if (cacheName !== CACHE_NAME) {
            return caches.delete(cacheName);
          }
        })
      );
    })
  );
});

// Share target: POST / с multipart/form-data (share_target в manifest.webmanifest).
// Достаём первый файл из formData и шлём его клиентам как {type:'share-file'}; отвечаем 204.
function handleShareTarget(request) {
  return request.formData()
    .then(formData => {
      const files = formData.getAll('files');
      if (files && files.length > 0) {
        const file = files[0];
        const message = { type: 'share-file', file: file };
        return self.clients.matchAll({ type: 'window' }).then(clients => {
          clients.forEach(client => client.postMessage(message));
        });
      }
    })
    .catch(() => { /* нет файла или не formData — просто игнор */ })
    .then(() => new Response(null, { status: 204 }));
}

// Сеть — первый приоритет для локальных файлов, кэш — запасной вариант (офлайн)
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return; // не перехватывать кросс-домен
  }
  if (event.request.method === 'POST' && url.pathname === '/') {
    // Share target: POST / с multipart/form-data (share_target в manifest)
    event.respondWith(handleShareTarget(event.request));
    return;
  }
  event.respondWith(
    fetch(event.request)
      .then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const responseToCache = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, responseToCache));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then(cached => {
        if (cached) return cached;
        if (event.request.mode === 'navigate') return caches.match('./index.html');
        return Response.error();
      }))
  );
});
