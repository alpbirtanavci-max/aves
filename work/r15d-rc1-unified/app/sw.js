// AVES Saha — uygulama kabuğunu çevrimdışı kullanım için önbelleğe alır
const CACHE = 'aves-saha-r15d-rc32211';
const SURUM = 'R15D-RC3.22.11'; // index.html başlığındaki sürümle aynı olmalı
const ASSETS = [
  './', './index.html', './section-mapping.js', './kapanis-guven-ozeti.js', './veri-guvence.js', './demo.js', './teknik-dosya-formlari.js', './denetim-form-setleri.js', './form-draft-journal.js', './fr65-saha-tools.js', './yedek-geri-yukle.js', './tanilama.js', './deger-kontrol.js', './fr65-docx.js', './cihaz-durumu.js', './fr65-cikti.js', './fr65-sema.js', './config.js', './native-journal.js', './db.js', './api.js', './profil.js', './senkron.js', './yerel-yazma.js', './teknik-pdf.js', './ui-durum.js', './ui-foto.js', './ui-yonetim.js', './ui-kayit.js', './ui-liste.js', './ui-yeni.js', './ui-fr65.js', './ui-denetim.js', './ui-taslak.js', './ui-form.js', './ui-madde.js', './ui-kapanis.js', './ui-erisim.js', './ui-son.js', './baslat.js', './manifest.json', './logo.png', './aves-logo-white.png',
  './fonts/Inter-latin-ext.woff2', './fonts/Inter-latin.woff2',
  './fonts/Montserrat-latin-ext.woff2', './fonts/Montserrat-latin.woff2',
  './form-output.js', './vendor/jszip.min.js', './vendor/pdf-lib.min.js', './vendor/fontkit.umd.min.js',
  './form-assets/form-output-manifest.json', './form-assets/DejaVuSans.ttf', './form-assets/UB_FR_65.docx',
  './form-assets/UB_FR_38_R04.docx', './form-assets/UB_FR_38_R04.pdf',
  './form-assets/UB_FR_39_R02.docx', './form-assets/UB_FR_39_R02.pdf',
  './update.html', './update.js',
  './icon-192.png', './icon-512.png',
  './referans-gorseller/G-PIT-LADDER-TYPE3-4-TR.svg',
  './referans-gorseller/G-8120-C3-S4.png',
  './referans-gorseller/G-8120-S6-S7-TR.svg',
  './referans-gorseller/G-ISO13857-C4-TR.svg',
  './referans-gorseller/G-8120-C4.png',
  './referans-gorseller/G-8120-C6.png',
  './referans-gorseller/G-8120-C7.png',
  './referans-gorseller/G-8120-S6.png',
  './referans-gorseller/G-8120-S7.png',
  './referans-gorseller/G-ISO13857-C4.png',
  './referans-gorseller/G-8170-KABIN-TIPLERI-TR.svg',
  './referans-gorseller/G-8171-KATEGORI-TR.svg'
];

self.addEventListener('install', (e) => {
  // İlk kurulum kendiliğinden etkinleşir. Mevcut bir worker güncellenirken ise
  // yenisi beklemede kalır; denetçi "Şimdi güncelle" dediğinde aşağıdaki mesaj
  // işleyicisi skipWaiting() çağırır. Böylece güncelleme seçimi gerçekten çalışır.
  e.waitUntil(caches.open(CACHE).then(async c => {
    await c.addAll(ASSETS);
    // Sunucu /index.html isteğini / adresine yönlendirir. Tarayıcı yönlendirilmiş cevabı sayfa açılışında
    // kabul etmez: internet yokken uygulama açılmaz. Düz kopya olarak yeniden yazılır.
    for (const yol of ['./index.html', './update.html']) {
      const r = await c.match(yol);
      if (r && r.redirected) await c.put(yol, new Response(await r.blob(), { status: r.status, headers: r.headers }));
    }
  }));
});

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE && !k.startsWith('aves-pdfjs-')).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const GEZINME_SURE_SINIRI_MS = 3000;

async function sayfayiGetir(request) {
  const yol = new URL(request.url).pathname;
  // Kurtarma sayfası gibi diğer belgeler ana sayfanın kopyasına dokunmaz.
  if (yol !== '/' && yol !== '/index.html') return fetch(request).catch(async () => (await caches.match(request)) || caches.match('./index.html'));
  const yerel = await caches.match('./index.html');
  const agdan = fetch(request).then(async resp => {
    if (!resp.ok) return resp;
    // Yeni yayının sayfası eski betiklerle açılmaz: yeni sürüm "Şimdi güncelle" ile bütün olarak gelir.
    if (yerel && !(await resp.clone().text()).includes(`${SURUM}</b>`)) return yerel.clone();
    const kopya = resp.clone();
    caches.open(CACHE).then(c => c.put('./index.html', kopya));
    return resp;
  });
  if (!yerel) return agdan;
  let sayac;
  const sure = new Promise(resolve => { sayac = setTimeout(() => resolve(yerel), GEZINME_SURE_SINIRI_MS); });
  return Promise.race([agdan.then(resp => (resp.status >= 500 ? yerel : resp), () => yerel), sure])
    .finally(() => clearTimeout(sayac));
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // API istekleri asla önbellekten dönmez — veri katmanı IndexedDB'de
  if (url.origin !== location.origin) return;
  // Ana belge çevrimiçiyken ağdan doğrulanır. Zayıf sinyalde istek ne cevap ne hata
  // döndürebildiği için süre sınırı vardır; dolunca cihazdaki kopya açılır.
  if (e.request.mode === 'navigate') {
    e.respondWith(sayfayiGetir(e.request));
    return;
  }
  e.respondWith(
    caches.match(e.request).then(hit => hit || fetch(e.request).then(resp => {
      if (e.request.method === 'GET' && resp.ok) {
        const clone = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return resp;
    }).catch(() => caches.match('./index.html')))
  );
});
