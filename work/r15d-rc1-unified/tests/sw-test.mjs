// sw.js gezinme davranışı: zayıf sinyalde (ağ ne cevap veriyor ne hata) uygulama cihazdaki kopyayla açılmalı.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const kod = fs.readFileSync(new URL('../app/sw.js', import.meta.url), 'utf8');

function kur({ ag, onbellek = true }) {
  const dinleyiciler = {};
  const kayitli = new Map(onbellek ? [['./index.html', new Response('ONBELLEK')]] : []);
  const ctx = {
    self: { addEventListener: (ad, fn) => { dinleyiciler[ad] = fn; }, skipWaiting() {}, clients: { claim() {} } },
    caches: {
      match: async anahtar => { const r = kayitli.get(typeof anahtar === 'string' ? anahtar : anahtar.url); return r && r.clone(); },
      open: async () => ({
        put: async (k, v) => { kayitli.set(k, v); },
        match: async k => kayitli.get(k)?.clone(),
        // Cloudflare Pages /index.html → / yönlendirir; tarayıcı bunu "redirected" cevap olarak saklar.
        addAll: async () => {
          const r = new Response('SAYFA');
          Object.defineProperty(r, 'redirected', { value: true });
          r.clone = () => r;
          kayitli.set('./index.html', r);
        },
      }),
      keys: async () => [], delete: async () => true,
    },
    fetch: ag, location: { origin: 'https://saha.test' }, URL, Response, Promise,
    setTimeout: (fn) => setTimeout(fn, 20), clearTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(kod, ctx);
  const gez = (url = 'https://saha.test/') => new Promise((resolve, reject) => {
    dinleyiciler.fetch({ request: { url, mode: 'navigate', method: 'GET' }, respondWith: p => Promise.resolve(p).then(resolve, reject), waitUntil() {} });
  });
  return { gez, kayitli, kur: bekle => dinleyiciler.install({ waitUntil: bekle }) };
}

const AYNI = `<b>${/APP_VERSION = '([^']+)'/.exec(fs.readFileSync(new URL('../app/config.js', import.meta.url), 'utf8'))[1].toUpperCase()}</b>`;
const sureli = (p, ms = 500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('cevap yok (takıldı)')), ms))]);
const senaryolar = [
  ['ağ hiç cevap vermiyor → önbellekten açılır', async () => {
    const s = kur({ ag: () => new Promise(() => {}) });
    assert.equal(await (await sureli(s.gez())).text(), 'ONBELLEK');
  }],
  ['ağ hata veriyor → önbellekten açılır', async () => {
    const s = kur({ ag: async () => { throw new Error('offline'); } });
    assert.equal(await (await sureli(s.gez())).text(), 'ONBELLEK');
  }],
  ['sunucu 503 dönüyor → önbellekten açılır', async () => {
    const s = kur({ ag: async () => new Response('bozuk', { status: 503 }) });
    assert.equal(await (await sureli(s.gez())).text(), 'ONBELLEK');
  }],
  ['ağ hızlı → güncel sayfa gelir ve önbelleğe yazılır', async () => {
    const s = kur({ ag: async () => new Response(AYNI) });
    assert.equal(await (await sureli(s.gez())).text(), AYNI);
    await new Promise(r => setTimeout(r, 10));
    assert.equal(await s.kayitli.get('./index.html').clone().text(), AYNI);
  }],
  ['yeni sürüm sayfası eski dosyalarla karıştırılmaz: güncelleme onaylanana kadar eski sayfa açılır', async () => {
    const s = kur({ ag: async () => new Response('<b>R15D-RC9.9.9</b>') });
    assert.equal(await (await sureli(s.gez())).text(), 'ONBELLEK');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(await s.kayitli.get('./index.html').clone().text(), 'ONBELLEK');
  }],
  ['güncelleme sayfası ana sayfanın kopyasının üzerine yazılmaz', async () => {
    const s = kur({ ag: async () => new Response('KURTARMA') });
    assert.equal(await (await sureli(s.gez('https://saha.test/update.html'))).text(), 'KURTARMA');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(await s.kayitli.get('./index.html').clone().text(), 'ONBELLEK');
  }],
  ['önbellek boşsa yavaş ağ beklenir', async () => {
    const s = kur({ onbellek: false, ag: () => new Promise(r => setTimeout(() => r(new Response('GEC')), 60)) });
    assert.equal(await (await sureli(s.gez())).text(), 'GEC');
  }],
  ['kurulumda yönlendirilmiş sayfa düz kopya olarak saklanır (çevrimdışı açılış)', async () => {
    const s = kur({ onbellek: false, ag: () => new Promise(() => {}) });
    let is;
    s.kur(p => { is = p; });
    await is;
    const sayfa = s.kayitli.get('./index.html');
    assert.ok(sayfa && !sayfa.redirected, 'önbellekteki index.html yönlendirilmiş cevap; tarayıcı gezinmede bunu reddeder');
    assert.equal(await sayfa.clone().text(), 'SAYFA');
  }],
];

let kotu = 0;
for (const [ad, fn] of senaryolar) {
  try { await fn(); console.log('  ✓', ad); } catch (e) { kotu++; console.log('  ✗', ad, '→', e.message); }
}
console.log(`\n${senaryolar.length - kotu}/${senaryolar.length} adım geçti`);
process.exit(kotu ? 1 : 0);
