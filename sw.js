// Guarda o app no celular para funcionar sem internet (trilha, garagem).
// Ao mudar qualquer arquivo do app, suba a versão para o celular baixar de novo.
const VERSION = 'painel-tr4-v119';
const TILES = 'painel-tr4-mapa';          // pedaços do mapa já vistos (sobrevive às versões)
const FILES = [
  './', 'index.html', 'style.css', 'manifest.webmanifest',
  'js/app.js', 'js/obd.js', 'js/store.js', 'js/nav.js', 'js/spotify.js', 'js/player.js', 'js/anims.js', 'js/lidar.js', 'js/cenas.js', 'js/mundo.js', 'js/aovivo.js', 'js/ceu.js', 'js/curiosidades.js', 'js/perto.js', 'js/retro3d.js', 'js/carro-tr4.js', 'js/estrada.js', 'js/pesquisa.js', 'js/vendor/qrcode.js',
  'enviar.html', 'enviar.webmanifest', 'js/enviar.js', 'scanner.html', 'js/scanner.js',
  'img/cad360.webp', 'johnny/index.html', 'johnny/jc_reborn.js', 'johnny/jc_reborn.wasm', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== VERSION && k !== TILES).map(k => caches.delete(k))))
    .then(aparaMapa)
    .then(() => self.clients.claim()));
});

// Rede primeiro (pega atualizações quando há internet), cache quando não há.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'GET' && url.hostname === 'tile.openstreetmap.org') { e.respondWith(tile(e.request)); return; }
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(pagina(e.request));
});

// Rede primeiro, mas sem travar o painel: se a rede falhar, der erro (503 etc.) ou demorar mais de 4 s, usa a cópia
// guardada (quando tem); só guarda resposta boa, para um erro não apagar a cópia que funciona.
async function pagina(req) {
  const cached = caches.match(req, { ignoreSearch: true });
  const net = fetch(req, { cache: 'no-cache' }).then(r => {          // confere com o site (não usa a cópia velha de 10 min)
    if (r.ok && r.type === 'basic') { const copy = r.clone(); caches.open(VERSION).then(c => c.put(req, copy)).catch(() => {}); }
    return r;
  });
  net.catch(() => {});
  const r = await Promise.race([net, new Promise(res => setTimeout(() => res(null), 4000))]).catch(() => null);
  if (r?.ok) return r;
  const c = await cached;
  if (c) return c;
  return r || net;                                                   // sem cópia: espera a rede (ou devolve o erro dela)
}

// Mapa: usa o que já baixou (funciona sem sinal onde você já passou) e guarda até ~4000 pedaços
let puts = 0;
async function aparaMapa() {                                        // o mais antigo sai primeiro (o contador zera quando o celular para o service worker)
  try {
    const cache = await caches.open(TILES), keys = await cache.keys();
    for (const k of keys.slice(0, Math.max(0, keys.length - 4000))) await cache.delete(k);
  } catch {}
}
async function tile(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (r.ok) {
    try { await cache.put(req, r.clone()); } catch { aparaMapa(); }   // memória cheia: o mapa ainda aparece, e abre espaço
    if (++puts % 100 === 1) aparaMapa();                            // logo no começo de cada vez que o service worker acorda, e a cada 100
  }
  return r;
}
