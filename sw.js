const CACHE_NAME = 'receipt-scanner-v2';
const urlsToCache = [
  './',
  './index.html',
  './style.css',
  './parser.js',
  './app.js',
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

// Обработка запросов: только локальные (same-origin) файлы
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) {
    return; // не перехватывать кросс-домен
  }
  event.respondWith(
    caches.match(event.request)
      .then(response => {
        // Кэш - первый приоритет
        if (response) {
          return response;
        }
        
        // Не в кэше - запрос к сети
        return fetch(event.request).then(
          response => {
            // Проверяем валидность ответа
            if (!response || response.status !== 200 || response.type !== 'basic') {
              return response;
            }
            
            // Кэшируем новый ответ
            const responseToCache = response.clone();
            caches.open(CACHE_NAME)
              .then(cache => {
                cache.put(event.request, responseToCache);
              });
            
            return response;
          }
        );
      })
  );
});