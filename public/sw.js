/* 回忆节点创作空间 service worker：只做可安装 + 离线打开外壳。
   铁律：画布数据/API/素材永不缓存——协作数据必须实时，缓存旧画布比打不开更危险。
   页面导航网络优先（部署新版立刻生效），断网才用上次的外壳兜底。 */
const CACHE = 'mns-shell-v1';
const SHELL = ['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // 数据与素材直通网络，绝不进缓存
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/assets/') ||
      url.pathname === '/health' || url.pathname === '/mcp') return;
  if (e.request.mode === 'navigate') {
    e.respondWith(fetch(e.request).then(res => {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put('/', copy)).catch(() => {});
      return res;
    }).catch(() => caches.match('/').then(hit => hit || new Response(
      '<!doctype html><meta charset="utf-8"><title>回忆节点创作空间</title>' +
      '<body style="background:#0b1026;color:#e8ecff;font-family:system-ui;padding:40px">' +
      '<h1>暂时连不上</h1><p>画布数据在服务器上，联网后重新打开就能继续；离线期间不要改画布。</p></body>',
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))));
    return;
  }
  if (SHELL.includes(url.pathname)) {
    e.respondWith(caches.match(e.request).then(hit => hit || fetch(e.request)));
  }
});
