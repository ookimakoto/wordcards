// Service Worker：アプリのファイルを端末に保存して、オフラインでも開けるようにする。
// ファイルを変えたら VERSION を上げる（上げると、開いている画面に「新しい版があります」が出る）。
// 同じサイトのファイルだけを扱い、Supabase など外への通信には手を出さない。

const VERSION = 'wc-0.3.1';
// フォント（fonts/*.woff）は版ごとに取り直さない：大きいので、使った分だけ別の入れ物（FONT_CACHE）に入れておく。
// フォントを作り直したら FONT_CACHE の数字を上げる
const FONT_CACHE = 'fonts-higure-1';
const FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'config.js',
  'vendor/supabase.js',
  'css/fonts.css',
  'css/tokens.css',
  'css/app.css',
  'js/main.js',
  'js/types.js',
  'js/storage.js',
  'js/store.js',
  'js/deck.js',
  'js/quiz.js',
  'js/csv.js',
  'js/importer.js',
  'js/sync.js',
  'js/syncrows.js',
  'js/authlink.js',
  'js/ui/dom.js',
  'js/ui/toast.js',
  'js/ui/dialog.js',
  'js/ui/swipe.js',
  'js/ui/common.js',
  'js/ui/shell.js',
  'js/ui/card.js',
  'js/ui/quizview.js',
  'js/ui/list.js',
  'js/ui/progress.js',
  'js/ui/data.js',
  'sample/sample-book.json',
  'icons/icon.svg',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload'：ブラウザのキャッシュ（GitHub Pages は 10 分）を通さず、サーバーから取り直す。
  // 通すと、公開の直後に開いた端末では、新しい版の中に古いファイルが入ることがある
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => (k.startsWith('wc-') && k !== VERSION) || (k.startsWith('fonts-') && k !== FONT_CACHE)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 外への通信（Supabase など）はそのまま通す
  if (req.mode === 'navigate') {
    // アプリの画面を開くとき：保存しておいた index.html を出す（オフラインでも開ける）
    // ほかのページ（tests/ など）は、ふつうにサーバーから読む
    const root = new URL(self.registration.scope).pathname;
    if (url.pathname === root || url.pathname === root + 'index.html') {
      event.respondWith(caches.match('index.html').then((r) => r || fetch(req)));
    }
    return;
  }
  if (url.pathname.endsWith('.woff')) {
    // フォント：入れ物にあればそれを出し、なければ読んで入れておく（次からはオフラインでも出る）
    event.respondWith(caches.open(FONT_CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) c.put(req, res.clone());
      return res;
    }))));
    return;
  }
  event.respondWith(caches.match(req).then((r) => r || fetch(req)));
});
