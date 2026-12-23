// Duman testi: yönetici bitmemişi açamaz (liste bilgisi + silme), 24 saat kuralı, takip isteme/onaylama.
import assert from 'node:assert/strict';
import { startApp, launch, newSession, createReporter } from './harness.mjs';

const muhendis = { email: 'muhendis@test.local', ad_soyad: 'Test Mühendis', aktif: true, rol: 'muhendis' };
const yonetici = { email: 'yonetici@test.local', ad_soyad: 'Test Yönetici', aktif: true, rol: 'yonetici' };
const saatOnce = n => new Date(Date.now() - n * 3600e3).toISOString();
const kayit = (id, ek) => ({ id, musteri_unvani: 'Firma ' + id, asansor_seri_no: 'S-' + id, olusturan_email: muhendis.email, olusturan_ad: muhendis.ad_soyad, modul: 'Modül G', denetim_turu: 'Modül G - Birim Doğrulaması', kontrol_profili: 'modul_g_tam', ana_standart: '81-20', makine_dairesi_tipi: 'MR', denetim_durumu: 'Devam Ediyor', denetim_tarihi: '2026-12-01', created_at: saatOnce(30), updated_at: saatOnce(2), ...ek });

async function until(check, message, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise(r => setTimeout(r, 150)); }
  assert.fail(message);
}
async function oturum(browser, url, persona, hazirla) {
  const s = await newSession(browser, url, persona);
  s.page.on('dialog', d => d.accept());
  hazirla(s.fake.tables);
  await s.page.waitForSelector('#lgEmail');
  await s.page.fill('#lgEmail', persona.email);
  await s.page.fill('#lgPass', 'yalniz-sahte-sunucu');
  await s.page.click('#lgBtn');
  await s.page.waitForSelector('#dlist', { timeout: 60000 });
  return s;
}

const report = createReporter();
const app = await startApp();
const browser = await launch();
try {
  const m = await oturum(browser, app.url, muhendis, t => t.denetimler.push(
    kayit('yeni-biten', { denetim_durumu: 'Çalışma Tamamlandı', ilk_tamamlanma_at: saatOnce(1) }),
    kayit('eski-biten', { denetim_durumu: 'Çalışma Tamamlandı', ilk_tamamlanma_at: saatOnce(25) })));

  await report.step('24 saat: süresi dolmayan düzeltmeye açılabilir, dolan açılamaz ve yazılamaz', async () => {
    await until(() => m.page.evaluate(async () => !!(await DB.get('denetimler', 'eski-biten'))), 'kayıtlar inmedi');
    const r = await m.page.evaluate(async () => {
      await erisimBilgisiniYenile();
      const yeni = await DB.get('denetimler', 'yeni-biten'), eski = await DB.get('denetimler', 'eski-biten');
      return [canReopenDenetim(yeni), canReopenDenetim(eski), canEditDenetim({ ...eski, denetim_durumu: 'Gözden Geçirme' })];
    });
    assert.deepEqual(r, [true, false, false]);
  });

  await report.step('sunucu kuralı kurulu değilken eski davranış sürer; başkasına atanan takibi ilk denetçi açamaz', async () => {
    const r = await m.page.evaluate(async () => {
      const eski = await DB.get('denetimler', 'eski-biten'), yeni = await DB.get('denetimler', 'yeni-biten');
      const atanmis = { ...yeni, takip_atanan_email: 'baska@test.local' };
      const asil = erisimDurumu;
      erisimDurumu = { etkin: false, devamEden: [], talepler: [] };
      const kuralYok = canReopenDenetim(eski);
      erisimDurumu = asil;
      return [kuralYok, canReopenDenetim(atanmis)];
    });
    assert.deepEqual(r, [true, false]);
  });

  await report.step('takip: onay yokken yalnız istenir; onaydan sonra oluşturulabilir', async () => {
    const durum = () => m.page.evaluate(async () => canStartFollowup(await DB.get('denetimler', 'yeni-biten')));
    assert.equal(await durum(), false);
    await m.page.evaluate(async () => takipTalebiGonder(await DB.get('denetimler', 'yeni-biten')));
    assert.equal(m.fake.tables.takip_talepleri.length, 1);
    Object.assign(m.fake.tables.takip_talepleri[0], { durum: 'onaylandi' });
    await m.page.evaluate(() => erisimBilgisiniYenile());
    assert.equal(await durum(), true);
  });

  await report.step('tek cihaz: başka cihaz devralınca gönderilmez, kayıt kuyrukta bekler', async () => {
    const t = m.fake.tables;
    m.fake.state.tekCihaz = true;
    assert.equal(t.aktif_cihaz.length, 1, 'giriş yapan cihaz aktif olmalı');
    t.denetimler.push(kayit('calisan', {}));
    await m.page.evaluate(() => Sync.full());
    t.aktif_cihaz[0].cihaz_id = 'baska-cihaz';
    await m.page.evaluate(async () => {
      const d = await DB.get('denetimler', 'calisan'); d.dosya_no = 'X1';
      await localWrite('denetimler', d, 'denetimler'); await Sync.full();
    });
    await m.page.waitForSelector('#cihazBandi');
    assert.notEqual(t.denetimler.find(d => d.id === 'calisan').dosya_no, 'X1');
    // Kontrol ile gönderim arasında devralınırsa sunucu reddeder; kalem yine bekler.
    const durumlar = await m.page.evaluate(async () => {
      const asil = window.cihazKontrol; window.cihazKontrol = async () => false;
      try { await Sync.full(); } finally { window.cihazKontrol = asil; }
      return (await DB.outboxAll()).map(i => i.sync_status || 'pending');
    });
    assert.deepEqual(durumlar, ['pending']);
  });

  await report.step('tek cihaz: pasif cihaz sunucuyu sürekli yoklamaz', async () => {
    await m.page.evaluate(() => Sync.schedulePush(50));
    await m.page.waitForTimeout(500);
    const say = () => m.fake.log.filter(e => e.path === '/rest/v1/aktif_cihaz').length;
    const once = say();
    await m.page.waitForTimeout(12000);
    assert.ok(say() - once <= 1, `12 sn içinde ${say() - once} yoklama`);
  });

  await report.step('tek cihaz: "Bu cihazda devam et" ile bekleyen kayıt gönderilir', async () => {
    await m.page.click('#cihazDevam');
    await until(async () => m.fake.tables.denetimler.find(d => d.id === 'calisan').dosya_no === 'X1', 'gönderilmedi');
    await m.page.waitForSelector('#cihazBandi', { state: 'detached' });
    assert.equal(await m.page.evaluate(() => DB.outboxCount()), 0);
  });

  await report.step('liste hâlâ yüklenirken "+ Yeni denetim" dokunuşu kaybolmaz', async () => {
    await m.page.evaluate(() => {
      const asil = DB.kvGet;
      DB.kvGet = async k => { if (k === 'last_inspection') await new Promise(r => setTimeout(r, 2000)); return asil(k); };
      window.__geriAl = () => { DB.kvGet = asil; };
      showList();
    });
    await m.page.waitForSelector('#btnYeni');
    await m.page.click('#btnYeni');
    await m.page.waitForSelector('#fMusteri', { timeout: 5000 });
    await m.page.evaluate(() => window.__geriAl());
  });

  await report.step('geç biten denetim çizimi, açılmış yeni denetim formunun üstüne yazmaz', async () => {
    const formDuruyor = await m.page.evaluate(async () => {
      await showList(); await showDenetim('calisan');
      const asil = Sync.denetimSyncOzeti;
      Sync.denetimSyncOzeti = async id => { await new Promise(r => setTimeout(r, 1500)); return asil(id); };
      try {
        const gecikenCizim = renderDenetim();
        await showList(); await showYeniForm(); await gecikenCizim;
      } finally { Sync.denetimSyncOzeti = asil; }
      return !!document.querySelector('#fMusteri');
    });
    assert.ok(formDuruyor, 'yeni denetim formu eski denetim ekranıyla ezildi');
  });

  await report.step('geç biten eski "listeye dön", sonradan açılan formu ezmez', async () => {
    const formDuruyor = await m.page.evaluate(async () => {
      await showList(); await showDenetim('calisan');
      const asil = DB.kvGet; let ilk = true;
      DB.kvGet = async k => { if (k === 'erisim_durumu' && ilk) { ilk = false; await new Promise(r => setTimeout(r, 1500)); } return asil(k); };
      try {
        const gecikenListe = showList();
        await showList(); await showYeniForm(); await gecikenListe;
      } finally { DB.kvGet = asil; }
      return !!document.querySelector('#fMusteri');
    });
    assert.ok(formDuruyor, 'yeni denetim formu geç kalan listeyle ezildi');
  });

  const y = await oturum(browser, app.url, yonetici, t => t.denetimler.push(
    kayit('devam', {}), kayit('biten', { denetim_durumu: 'Çalışma Tamamlandı', ilk_tamamlanma_at: saatOnce(1) })));

  await report.step('yönetici: bitmemiş kayıt listede açılamaz, yalnız bilgi satırı görünür', async () => {
    await y.page.evaluate(async () => { await Sync.full(); await showList(); });
    await y.page.waitForSelector('[data-devam="devam"]');
    await until(() => y.page.evaluate(() => document.getElementById('dlist').innerText.includes('Firma biten')), 'biten kayıt listeye gelmedi');
    const r = await y.page.evaluate(() => ({ kartlar: document.getElementById('dlist').innerText, bilgi: document.querySelector('[data-devam="devam"]').innerText }));
    assert.ok(!r.kartlar.includes('Firma devam'), 'bitmemiş kayıt açılabilir kart olarak görünüyor');
    assert.ok(r.kartlar.includes('Firma biten'));
    assert.match(r.bilgi, /Firma devam[\s\S]*0 cevap/);
  });

  await report.step('yönetici boş denetimi siler', async () => {
    await y.page.click('[data-devam-sil="devam"]');
    await until(async () => !y.fake.tables.denetimler.some(d => d.id === 'devam'), 'sunucudan silinmedi');
    await y.page.waitForSelector('[data-devam="devam"]', { state: 'detached' });
  });

  await report.step('yönetici takip talebini mühendis seçerek onaylar', async () => {
    y.fake.tables.takip_talepleri.push({ id: 't1', kaynak_denetim_id: 'biten', kaynak_etiketi: 'Firma biten', isteyen_email: muhendis.email, isteyen_ad: muhendis.ad_soyad, durum: 'bekliyor' });
    await y.page.evaluate(async () => { await Sync.full(); await showList(); });
    await y.page.waitForSelector('[data-talep="t1"] select');
    await y.page.evaluate(async () => {
      const sec = document.querySelector('[data-talep="t1"] select');
      sec.add(new Option('İkinci Mühendis', 'ikinci@test.local')); sec.value = 'ikinci@test.local';
      erisimDurumu.talepler.length; await erisimPaneliCiz();
    });
    assert.equal(await y.page.evaluate(() => document.querySelector('[data-talep="t1"] select').value), 'ikinci@test.local', 'yeniden çizim seçimi sıfırladı');
    await y.page.evaluate(() => { const s = document.querySelector('[data-talep="t1"] select'); s.value = 'muhendis@test.local'; });
    await y.page.click('[data-talep-onay="t1"]');
    await until(async () => y.fake.tables.takip_talepleri[0].durum === 'onaylandi', 'onaylanmadı');
    assert.equal(y.fake.tables.takip_talepleri[0].atanan_email, muhendis.email);
  });

  // Oturum senaryoları ayrı tarayıcıda: buradaki 401/400 konsol hataları beklenir.
  const o = await oturum(browser, app.url, muhendis, t => t.denetimler.push(kayit('saha', {})));
  await until(() => o.page.evaluate(async () => !!(await DB.get('denetimler', 'saha'))), 'kayıt inmedi');
  const yenilemeSayisi = () => o.fake.log.filter(e => e.path === '/auth/v1/token' && e.query.includes('refresh_token')).length;

  await report.step('oturum: aynı anda süresi dolan istekler tek yenileme yapar', async () => {
    await o.page.waitForTimeout(1500);
    o.fake.state.jeton = 'fake-access-2';
    o.fake.state.yenilemeGecikmesi = 300;
    const once = yenilemeSayisi();
    const sonuc = await o.page.evaluate(() => Promise.all([1, 2, 3, 4].map(() => API.select('denetimler', 'select=id').then(r => r.length))));
    assert.deepEqual(sonuc, [1, 1, 1, 1]);
    assert.equal(yenilemeSayisi() - once, 1, 'yenileme isteği sayısı');
    o.fake.state.yenilemeGecikmesi = 0;
  });

  await report.step('oturum: geçici yenileme hatasında "oturum düştü" uyarısı çıkmaz', async () => {
    o.fake.state.jeton = 'fake-access-3';
    o.fake.state.yenilemeHatasi = 503;
    await o.page.evaluate(() => API.select('denetimler', 'select=id').catch(() => {}));
    assert.equal(await o.page.locator('#oturumBandi').count(), 0);
    o.fake.state.yenilemeHatasi = null;
  });

  await report.step('oturum düştü: uyarı çıkar, kayıt cihazda bekler; yeniden girişte gönderilir ve cihaz durumu bildirilir', async () => {
    o.fake.state.oturumDustu = true;
    await o.page.evaluate(async () => {
      const d = await DB.get('denetimler', 'saha'); d.dosya_no = 'Y1';
      await localWrite('denetimler', d, 'denetimler'); await Sync.full(); await Sync.durumBildir({ zorla: true });
    });
    await o.page.waitForSelector('#oturumBandi', { timeout: 5000 });
    assert.match(await o.page.locator('#oturumBandi').innerText(), /Oturumunuz düştü/);
    assert.equal(await o.page.evaluate(() => DB.outboxCount()), 1, 'gönderilmemiş kayıt kayboldu');
    // Çekmeyen telefonda düğme uygulamayı kilitlemez: giriş ekranı açılmaz, oturum ve yerel çalışma korunur.
    await o.context.setOffline(true);
    await o.page.click('#oturumGiris');
    await o.page.waitForTimeout(500);
    assert.equal(await o.page.locator('#lgEmail').count(), 0, 'çevrimdışıyken giriş ekranı açıldı');
    await o.context.setOffline(false);
    // Bağlantı zayıfken giriş ekranı açılsa da oturum silinmez: yeniden açılışta liste gelir.
    await o.page.click('#oturumGiris');
    await o.page.waitForSelector('#lgEmail');
    await o.page.reload();
    await o.page.waitForSelector('#dlist', { timeout: 60000 });
    await o.page.waitForSelector('#oturumBandi', { timeout: 15000 });
    await o.page.click('#oturumGiris');
    await o.page.waitForSelector('#lgEmail');
    await o.page.fill('#lgEmail', muhendis.email);
    await o.page.fill('#lgPass', 'yalniz-sahte-sunucu');
    await o.page.click('#lgBtn');
    await o.page.waitForSelector('#dlist', { timeout: 60000 });
    await until(async () => o.fake.tables.denetimler.find(d => d.id === 'saha').dosya_no === 'Y1', 'bekleyen kayıt gönderilmedi');
    assert.equal(await o.page.locator('#oturumBandi').count(), 0);
    const say = () => o.fake.log.filter(e => e.method === 'POST' && e.path === '/rest/v1/cihaz_senkron_durumu').length;
    const once = say();
    await o.page.evaluate(() => Sync.durumBildir({ zorla: true }));
    assert.ok(say() > once, 'cihaz durumu bildirimi kapalı kaldı');
  });

  await report.step('sayfa hatası yok (eski cihaza verilen tek 403 dışında)', async () => {
    const hatalar = [...m.errors, ...y.errors];
    const beklenmeyen = hatalar.filter(h => !h.includes('status of 403'));
    assert.deepEqual(beklenmeyen, [], JSON.stringify(beklenmeyen));
    assert.equal(hatalar.length - beklenmeyen.length, 1, JSON.stringify(hatalar));
    assert.deepEqual(o.errors.filter(h => h.startsWith('pageerror')), [], JSON.stringify(o.errors));
  });
} finally {
  await browser.close();
  app.close();
}
process.exit(report.summary() ? 1 : 0);
