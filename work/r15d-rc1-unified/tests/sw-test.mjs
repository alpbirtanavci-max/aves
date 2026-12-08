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
      open: async () => ({ put: async (k, v) => { kayitli.set(k, v); }, addAll: async () => {} }),
      keys: async () => [], delete: async () => true,
    },
    fetch: ag, location: { origin: 'https://saha.test' }, URL, Response, Promise,
    setTimeout: (fn) => setTimeout(fn, 20), clearTimeout,
  };
  vm.createContext(ctx);
  vm.runInContext(kod, ctx);
  const gez = () => new Promise((resolve, reject) => {
    dinleyiciler.fetch({ request: { url: 'https://saha.test/', mode: 'navigate', method: 'GET' }, respondWith: p => Promise.resolve(p).then(resolve, reject), waitUntil() {} });
  });
  return { gez, kayitli };
}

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
    const s = kur({ ag: async () => new Response('YENI') });
    assert.equal(await (await sureli(s.gez())).text(), 'YENI');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(await s.kayitli.get('./index.html').clone().text(), 'YENI');
  }],
  ['önbellek boşsa yavaş ağ beklenir', async () => {
    const s = kur({ onbellek: false, ag: () => new Promise(r => setTimeout(() => r(new Response('GEC')), 60)) });
    assert.equal(await (await sureli(s.gez())).text(), 'GEC');
  }],
];

let kotu = 0;
for (const [ad, fn] of senaryolar) {
  try { await fn(); console.log('  ✓', ad); } catch (e) { kotu++; console.log('  ✗', ad, '→', e.message); }
}
console.log(`\n${senaryolar.length - kotu}/${senaryolar.length} adım geçti`);
process.exit(kotu ? 1 : 0);
