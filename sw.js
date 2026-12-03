/* 자료탐색 서비스 워커
 * - 앱 파일은 항상 네트워크에서 최신본을 먼저 받고, 인터넷이 끊겼을 때만 저장본을 쓴다.
 *   (그래서 GitHub에 새 파일을 올리면 새로고침 한 번으로 바로 반영된다)
 * - 검색 API 응답은 캐시하지 않는다.
 */
const VERSION = 'v1.0.5';
const CACHE = `jaryo-shell-${VERSION}`;
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('jaryo-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 외부 API는 네트워크로 그대로

  // 네트워크 우선(브라우저 캐시도 건너뜀) → 실패하면 저장본
  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          const key = req.mode === 'navigate' ? './index.html' : req;
          caches.open(CACHE).then((c) => c.put(key, copy));
        }
        return res;
      })
      .catch(() => caches.match(req.mode === 'navigate' ? './index.html' : req).then((r) => r || caches.match(req, { ignoreSearch: true })))
  );
});
