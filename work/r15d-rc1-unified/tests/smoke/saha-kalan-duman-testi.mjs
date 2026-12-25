// AVES duman testi: veri kaybı riskleri (sunucudan çekme, depolama, silme, yedek, çakışma, telefon devralma).
// Hazırlayan: Alpbirtan Avcı
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { startApp, launch, newSession, createReporter, isWebkit, SUPABASE_ORIGIN } from './harness.mjs';

const persona = { email: 'yonetici@test.local', ad_soyad: 'Test Yönetici', aktif: true, rol: 'yonetici' };
const bekle = ms => new Promise(r => setTimeout(r, ms));

async function until(check, message, ms = isWebkit() ? 40000 : 12000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const v = await check(); if (v) return v; } catch { /* yeniden dene */ }
    await bekle(150);
  }
  assert.fail(message);
}

const report = createReporter();
const app = await startApp();
const browser = await launch();
try {
  const s = await newSession(browser, app.url, persona);
  const p = s.page;
  const sunucu = s.fake.tables.denetimler;
  p.on('dialog', d => d.accept().catch(() => {}));
  await p.waitForSelector('#lgEmail');
  await p.fill('#lgEmail', persona.email);
  await p.fill('#lgPass', 'yalniz-sahte-sunucu');
  await p.click('#lgBtn');
  await p.waitForSelector('#btnYeni', { timeout: 60000 });

  await p.click('#btnYeni');
  await p.fill('#fMusteri', 'Kalan A.Ş.');
  await p.fill('#fFirmaAdres', 'Adres 1');
  await p.click('#sModul [data-v="E"]');
  await p.click('#sCaptureTahrik [data-v="Elektrikli"]');
  await p.click('#sCaptureMD [data-v="MR"]');
  for (const [id, v] of [['#fCaptureYuk', '630'], ['#fCaptureKapasite', '8'], ['#fCaptureHiz', '1'], ['#fCaptureDurak', '6']]) await p.fill(id, v);
  await p.click('#fKaydet');
  await p.click('#fr65Start', { timeout: 15000 });
  await p.waitForSelector('#fr65Back');
  const id = await p.evaluate(() => currentDenetimId);
  // Çevrimdışı taklidi: sahte sunucu bağlantıyı keser + navigator.onLine yanlışlanır.
  // (context.setOffline WebKit'te Blob/IndexedDB okumalarını da bozuyor; bkz. teknik-pdf duman testi.)
  const offline = async v => {
    s.fake.state.offline = v;
    await p.evaluate(v => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !v }); window.dispatchEvent(new Event(v ? 'offline' : 'online')); }, v);
  };
  const temizle = () => p.evaluate(() => document.querySelectorAll('.overlay').forEach(o => o.remove()));
  const bosalt = () => until(async () => { await p.evaluate(() => Sync.full()); return (await p.evaluate(() => DB.outboxCount())) === 0; }, 'kuyruk boşalmadı', 30000);
  await bosalt();
  const alanlar = await p.evaluate(() => [...document.querySelectorAll('[data-fr65-capture-key]')]
    .filter(a => !a.closest('[hidden]') && a.querySelector('input[type="number"][data-fr65-capture-prop="field_value"]'))
    .slice(0, 3).map(a => a.dataset.fr65CaptureKey));
  const yaz = (key, deger) => p.evaluate(({ key, deger }) => {
    const input = document.querySelector(`[data-fr65-capture-key="${key}"] input[data-fr65-capture-prop="field_value"]`);
    input.value = deger;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, { key, deger });
  const yerelDegerler = () => p.evaluate(async id => (await DB.get('denetimler', id)).denetim_form_kayitlari?.forms?.FR65?.values || {}, id);
  const sunucuDegerleri = () => sunucu.find(r => r.id === id).denetim_form_kayitlari?.forms?.FR65?.values || {};
  const kaydet = async (key, deger) => {
    await yaz(key, deger);
    await until(async () => (await yerelDegerler())[key]?.field_value === deger, `${deger} cihaza kaydedilmedi`);
  };
  // Başka cihazın aynı kayda yazması.
  const baskaCihazYazsin = (key, deger) => {
    const row = sunucu.find(r => r.id === id);
    const kayit = JSON.parse(JSON.stringify(row.denetim_form_kayitlari));
    kayit.forms.FR65.values[key] = { field_value: deger };
    Object.assign(row, { denetim_form_kayitlari: kayit, updated_at: new Date(Date.now() + 1000).toISOString() });
  };
  const cakismaOlustur = async (benim, onun) => {
    await temizle();
    await offline(true);
    await kaydet(alanlar[0], benim);
    baskaCihazYazsin(alanlar[1], onun);
    await offline(false);
    await until(async () => { await p.evaluate(() => Sync.pushOutbox()); return p.evaluate(async () => (await DB.outboxAll()).some(i => i.sync_status === 'conflict')); }, 'çakışma oluşmadı');
  };

  await report.step('sunucudan çekme, çekme sürerken cihazda değişip gönderilen kaydın üstüne eski halini yazmaz', async () => {
    const desen = SUPABASE_ORIGIN + '/rest/v1/denetimler*';
    let tutuldu = false;
    await s.context.route(desen, async route => {
      const r = route.request();
      if (!tutuldu && r.method() === 'GET' && r.url().includes('order=created_at')) {
        tutuldu = true;
        const eski = JSON.stringify(sunucu);
        await bekle(2500);
        return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: eski });
      }
      return route.fallback();
    });
    const cekme = p.evaluate(() => Sync.full());
    await until(() => tutuldu, 'çekme isteği gelmedi');
    await p.fill('#fr65Adres', 'Çekme sırasında yazılan adres');
    await p.locator('#fr65Adres').blur();
    await until(() => sunucu.find(r => r.id === id).denetim_adresi === 'Çekme sırasında yazılan adres', 'adres gönderilmedi');
    await cekme;
    await s.context.unroute(desen);
    assert.equal(await p.evaluate(async id => (await DB.get('denetimler', id)).denetim_adresi, id), 'Çekme sırasında yazılan adres');
    await bosalt();
  });

  await report.step('telefonda yer yoksa kayıt "kaydedildi" sayılmaz', async () => {
    const sonuc = await p.evaluate(async id => {
      const asil = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...a) {
        const istek = asil.apply(this, a);
        if (this.name === 'fotograflar') istek.addEventListener('success', () => this.transaction.abort());
        return istek;
      };
      try { await DB.put('fotograflar', { id: 'dolu-1', denetim_id: id, sync_status: 'pending' }); return 'kaydedildi'; }
      catch { return 'hata'; }
      finally { IDBObjectStore.prototype.put = asil; }
    }, id);
    assert.equal(sonuc, 'hata');
  });

  await report.step('telefon devralınıp "bu cihazdakini gönder" denince iki telefonun girişleri de sunucuda kalır', async () => {
    await kaydet(alanlar[0], '10');
    await bosalt();
    await cakismaOlustur('11', '22');
    await p.evaluate(() => Sync.syncCenter());
    await p.click('[data-cakisma-cihaz]');
    await until(() => sunucuDegerleri()[alanlar[0]]?.field_value === '11' && sunucuDegerleri()[alanlar[1]]?.field_value === '22',
      'birleştirme sunucuya gitmedi: ' + JSON.stringify(sunucuDegerleri()));
    await bosalt();
    assert.equal((await yerelDegerler())[alanlar[1]]?.field_value, '22', 'diğer telefonun girişi cihaza gelmedi');
  });

  await report.step('hiçbir şey yazılmadıysa ekran yenilemesi kayıt üretmez ve formu kilitlemez', async () => {
    await temizle();
    await bosalt();
    baskaCihazYazsin(alanlar[1], '3'); // yalnız field_value: ekrandaki biçimden farklı
    await p.evaluate(() => Sync.full());
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await bekle(800);
    baskaCihazYazsin(alanlar[1], '4'); // form açıkken diğer cihazdan yeni veri
    // Arka planda eşitleme sürüyorsa full() hemen döner; yeni veri cihaza inene kadar beklenir.
    await until(async () => { await p.evaluate(() => Sync.full()); return (await yerelDegerler())[alanlar[1]]?.field_value === '4'; }, 'yeni veri cihaza gelmedi');
    await p.evaluate(() => { document.activeElement?.blur(); UI.refresh(); });
    await bekle(2000);
    assert.equal(await p.evaluate(() => DB.outboxCount()), 0, 'yazılmadan kayıt kuyruğa girdi');
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    assert.equal(await p.locator('.screen.fr65-capture').innerText().then(t => t.includes('Çakışan FR.65 taslağı')), false, 'form kilitlendi');
    assert.equal((await yerelDegerler())[alanlar[1]]?.field_value, '4');
  });

  await report.step('boş alanları farklı yazılmış aynı değer "bu cihazda değişti" sayılmaz', async () => {
    await temizle();
    baskaCihazYazsin(alanlar[1], '5'); // yalnız field_value; ekran kaydedince boş alanlar eklenir
    await p.evaluate(() => Sync.full());
    await until(async () => (await yerelDegerler())[alanlar[1]]?.field_value === '5', 'değer cihaza gelmedi');
    await p.reload();
    await p.waitForSelector('#btnYeni', { timeout: 60000 });
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await cakismaOlustur('12', '9');
    await p.evaluate(() => Sync.syncCenter());
    await p.click('[data-cakisma-cihaz]');
    await until(() => sunucuDegerleri()[alanlar[0]]?.field_value === '12', 'cihazdaki değer gitmedi');
    assert.equal(sunucuDegerleri()[alanlar[1]]?.field_value, '9', 'diğer telefonun değeri eski değerle ezildi');
    await bosalt();
  });

  await report.step('"sunucudakini kullan" denince önce yedek iner, sonra cihaz sunucuyla aynı olur', async () => {
    await p.reload();
    await p.waitForSelector('#btnYeni', { timeout: 60000 });
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await cakismaOlustur('33', '44');
    await p.evaluate(() => Sync.syncCenter());
    const [indirme] = await Promise.all([p.waitForEvent('download'), p.click('[data-cakisma-sunucu]')]);
    assert.match(indirme.suggestedFilename(), /yedek\.json$/);
    await bosalt();
    const yerel = await yerelDegerler();
    assert.equal(yerel[alanlar[1]]?.field_value, '44');
    assert.equal(yerel[alanlar[0]]?.field_value, sunucuDegerleri()[alanlar[0]]?.field_value);
    assert.equal(await p.evaluate(async () => (await DB.kvGet('sync_warning')) || null), null, 'uyarı temizlenmedi');
  });

  await report.step('yedek indirilemezse (paylaşım iptali) "sunucudakini kullan" cihazdaki değişikliği bırakmaz', async () => {
    await cakismaOlustur('55', '66');
    await p.evaluate(() => { window.__indir = dosyaIndir; dosyaIndir = async () => { throw new DOMException('vazgeçildi', 'AbortError'); }; });
    await p.evaluate(() => Sync.syncCenter());
    await p.click('[data-cakisma-sunucu]');
    await bekle(1500);
    await p.evaluate(() => { dosyaIndir = window.__indir; });
    assert.equal((await yerelDegerler())[alanlar[0]]?.field_value, '55', 'yedek inmeden cihazdaki değer bırakıldı');
    assert.ok(await p.evaluate(async () => (await DB.outboxAll()).some(i => i.sync_status === 'conflict')), 'bekleyen değişiklik kuyruktan silindi');
    await temizle();
  });

  await report.step('"bu cihazdakini gönder" yazılamazsa bekleyen değişiklik kaybolmaz', async () => {
    await p.evaluate(() => Sync.syncCenter());
    await p.evaluate(() => { window.__yaz = DB.putAllWithOutbox; DB.putAllWithOutbox = async () => { throw new Error('depolama dolu'); }; });
    await p.click('[data-cakisma-cihaz]');
    await bekle(1500);
    await p.evaluate(() => { DB.putAllWithOutbox = window.__yaz; });
    assert.equal((await yerelDegerler())[alanlar[0]]?.field_value, '55', 'cihazdaki değer kayboldu');
    assert.ok(await p.evaluate(async () => (await DB.outboxAll()).some(i => i.sync_status === 'conflict')), 'bekleyen değişiklik kuyruktan silindi');
    await temizle();
    await p.evaluate(() => Sync.syncCenter());
    await p.click('[data-cakisma-cihaz]');
    await until(async () => {
      await p.evaluate(() => Sync.full()); // o an süren bir gönderim varsa sonraki eşitleme alır
      return sunucuDegerleri()[alanlar[0]]?.field_value === '55' && sunucuDegerleri()[alanlar[1]]?.field_value === '66';
    }, 'ikinci denemede gitmedi', 30000).catch(async e => {
      e.message += ' ' + JSON.stringify([sunucuDegerleri()[alanlar[0]], sunucuDegerleri()[alanlar[1]], await p.evaluate(async () => (await DB.outboxAll()).map(i => [i.table, i.sync_status, i.attempt_count, i.last_error_message, !!i.conditional_update]))]);
      throw e;
    });
    await bosalt();
  });

  // Playwright WebKit geçici profilde IndexedDB'den Blob okuyamaz; yedek adımı yalnız Chromium'da koşar.
  if (!isWebkit()) await report.step('yedek, gönderilmemiş teknik PDF dosyasını da içerir ve geri yükler', async () => {
    const sonuc = await p.evaluate(async id => {
      await DB.put('teknik_pdf', { denetim_id: id, file_name: 'dosya.pdf', sync_status: 'pending', blob: new Blob(['%PDF-1.4 deneme'], { type: 'application/pdf' }) });
      const paket = await yedekPaketiOlustur([id]);
      const d = await DB.get('denetimler', id);
      await DB.deleteInspectionLocal(id);
      await yedekGeriYukle(paket, [id]);
      const geri = await DB.get('teknik_pdf', id);
      const metin = geri?.blob ? await geri.blob.text() : null;
      await DB.del('teknik_pdf', id);
      await DB.put('denetimler', d);
      for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq);
      return metin;
    }, id);
    assert.equal(sonuc, '%PDF-1.4 deneme');
  });

  await report.step('Modül G denetimi gönderilmemiş kayıt varken listeden silinmez', async () => {
    const g = '66666666-6666-4666-8666-666666666666';
    await p.evaluate(async ({ g, email }) => {
      const row = { id: g, musteri_unvani: 'G A.Ş.', asansor_seri_no: 'G1', olusturan_email: email, modul: 'Modül G', ana_standart: '81-20',
        denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR', tahrik_tipi: 'Elektrikli' };
      await DB.put('denetimler', row);
      await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: g, entity_type: 'denetimler',
        operation_type: 'upsert', table: 'denetimler', rows: [row], created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 1, sync_status: 'rejected' });
      await showDenetim(g);
    }, { g, email: persona.email });
    await temizle();
    await p.click('#btnSil');
    await bekle(800);
    assert.equal(await p.evaluate(g => DB.get('denetimler', g).then(Boolean), g), true, 'gönderilmemiş kayıtlı denetim silindi');
    await p.evaluate(async g => { await DB.del('denetimler', g); for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq); await showList(); }, g);
  });

  // Playwright WebKit geçici profilde IndexedDB'ye Blob yazamadığı için galeri adımı yalnız Chromium'da koşar.
  if (!isWebkit()) await report.step('galeriden seçilen dosyalardan biri bozuksa diğerleri yine kaydedilir', async () => {
    const g = '77777777-7777-4777-8777-777777777777';
    await p.evaluate(async ({ g, email }) => {
      await DB.put('denetimler', { id: g, musteri_unvani: 'Foto A.Ş.', asansor_seri_no: 'F1', olusturan_email: email, modul: 'Modül G', ana_standart: '81-20',
        denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR', tahrik_tipi: 'Elektrikli' });
      await showDenetim(g);
    }, { g, email: persona.email });
    await temizle();
    await p.click('#btnFotograflar');
    const png = Buffer.from(await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 8; c.height = 8; c.getContext('2d').fillRect(0, 0, 8, 8); return c.toDataURL('image/png').split(',')[1]; }), 'base64');
    await p.locator('.photo-add input[type=file]').first().setInputFiles([
      { name: 'bozuk.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('resim degil') },
      { name: 'saglam.png', mimeType: 'image/png', buffer: png },
    ]);
    await until(async () => (await p.evaluate(async g => (await DB.allByIndex('fotograflar', 'byDenetim', g)).length, g)) === 1, 'sağlam fotoğraf kaydedilmedi');
    await until(async () => /1 fotoğraf kaydedilemedi/.test(await p.evaluate(() => document.getElementById('toast').textContent)), 'kullanıcıya söylenmedi');
    await p.evaluate(async g => { document.querySelector('.overlay')?.remove(); await DB.deleteInspectionLocal(g); for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq); await showList(); }, g);
  });

  await report.step('telefon devralınırken diğer telefonda sonradan verilen Modül G cevabının üzerine yazılmaz', async () => {
    const g = '88888888-8888-4888-8888-888888888888', m = '99999999-9999-4999-8999-999999999999';
    sunucu.push({ id: g, musteri_unvani: 'Devir A.Ş.', olusturan_email: persona.email, modul: 'Modül G', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR', updated_at: new Date().toISOString() });
    s.fake.tables.saha_kontrol.push({ id: m, denetim_id: g, madde_id: 'M1', durum: 'Olumsuz bulgu', updated_at: new Date(Date.now() + 60000).toISOString() });
    await p.evaluate(async ({ g, m, email }) => {
      await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: g, entity_type: 'saha_kontrol',
        operation_type: 'upsert', table: 'saha_kontrol', rows: [{ id: m, denetim_id: g, madde_id: 'M1', durum: 'Kontrol tamamlandı' }],
        created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 0, sync_status: 'pending' });
    }, { g, m, email: persona.email });
    s.fake.tables.aktif_cihaz.splice(0, s.fake.tables.aktif_cihaz.length, { email: persona.email, cihaz_id: 'baska-telefon' });
    await p.evaluate(() => cihazKontrol());
    await temizle();
    await p.click('#cihazDevam');
    await until(() => p.evaluate(async () => (await DB.outboxAll()).some(i => i.sync_status === 'conflict')), 'eski cevap çakışma olarak ayrılmadı');
    await bekle(800);
    assert.equal(s.fake.tables.saha_kontrol.find(r => r.id === m).durum, 'Olumsuz bulgu', 'diğer telefonun cevabının üzerine yazıldı');
    await p.evaluate(async () => { for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq); await DB.kvDel('sync_warning'); });
  });

  // Modül G: sunucuda iki maddeli kayıt + bu cihazda bekleyen cevaplar.
  const gKur = async (g, maddeler) => {
    sunucu.push({ id: g, musteri_unvani: 'G Devir A.Ş.', olusturan_email: persona.email, modul: 'Modül G', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR', updated_at: new Date().toISOString() });
    for (const m of maddeler) s.fake.tables.saha_kontrol.push({ denetim_id: g, durum: 'Olumsuz bulgu', ...m });
  };
  const kuyrugaYaz = (g, m, durum, createdAt, syncStatus = 'pending') => p.evaluate(async ({ g, m, durum, createdAt, syncStatus, email }) => {
    await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: g, entity_type: 'saha_kontrol',
      operation_type: 'upsert', table: 'saha_kontrol', rows: [{ id: m, denetim_id: g, madde_id: m, durum }],
      created_at: createdAt, ts: Date.now(), attempt_count: 0, sync_status: syncStatus });
  }, { g, m, durum, createdAt, syncStatus, email: persona.email });
  const sunucuMadde = m => s.fake.tables.saha_kontrol.find(r => r.id === m).durum;
  const kuyruguSil = () => p.evaluate(async () => { for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq); await DB.kvDel('sync_warning'); });
  const baskaTelefonAktif = () => s.fake.tables.aktif_cihaz.splice(0, s.fake.tables.aktif_cihaz.length, { email: persona.email, cihaz_id: 'baska-telefon' });
  const cihaziGeriAl = async () => { await temizle(); await p.evaluate(async () => { await cihaziSahiplen(); }); };

  await report.step('"sunucudakini kullan" çakışmayan bekleyen cevapları silmez', async () => {
    const g = 'aaaaaaaa-0000-4000-8000-000000000001', m1 = 'aaaaaaaa-0000-4000-8000-000000000011', m2 = 'aaaaaaaa-0000-4000-8000-000000000012';
    await cihaziGeriAl();
    await gKur(g, [{ id: m1 }, { id: m2 }]);
    await kuyruguSil();
    await p.evaluate(async ({ g, m1, m2, email }) => {
      await DB.put('denetimler', { id: g, musteri_unvani: 'G Devir A.Ş.', olusturan_email: email, modul: 'Modül G', denetim_durumu: 'Devam Ediyor' });
      await DB.putAll('saha', [{ id: m1, denetim_id: g, madde_id: m1, durum: 'Kontrol tamamlandı' }, { id: m2, denetim_id: g, madde_id: m2, durum: 'Uygulanmaz' }]);
    }, { g, m1, m2, email: persona.email });
    // Çözümden önce hiçbir madde gönderilemesin: bekleyen cevap seçim anında hâlâ kuyrukta olmalı.
    const desen = SUPABASE_ORIGIN + '/rest/v1/saha_kontrol*';
    await s.context.route(desen, route => route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.fallback());
    await kuyrugaYaz(g, m1, 'Kontrol tamamlandı', new Date().toISOString(), 'conflict');
    await kuyrugaYaz(g, m2, 'Uygulanmaz', new Date().toISOString());
    await p.evaluate(() => Sync.syncCenter());
    const [indirme] = await Promise.all([p.waitForEvent('download'), p.click('[data-cakisma-sunucu]')]);
    assert.ok(indirme);
    await bekle(1000);
    await s.context.unroute(desen);
    await until(async () => { await p.evaluate(() => Sync.full()); return sunucuMadde(m2) === 'Uygulanmaz'; }, 'çakışmayan cevap gönderilmedi');
    assert.equal(sunucuMadde(m1), 'Olumsuz bulgu', 'bırakılan cevap yine de gönderildi');
    await kuyruguSil();
    await temizle();
  });

  await report.step('"bu cihazdakini gönder" devir notu gibi diğer bekleyen değişiklikleri de gönderir', async () => {
    await cihaziGeriAl();
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await kuyruguSil();
    await bosalt();
    await offline(true);
    await kaydet(alanlar[0], '77');
    await p.evaluate(async id => {
      const d = await DB.get('denetimler', id);
      d.devir_notu = 'Kuyu dibi yarın';
      await localWrite('denetimler', d, 'denetimler');
    }, id);
    baskaCihazYazsin(alanlar[1], '88');
    await offline(false);
    await until(async () => { await p.evaluate(() => Sync.pushOutbox()); return p.evaluate(async () => (await DB.outboxAll()).some(i => i.sync_status === 'conflict')); }, 'çakışma oluşmadı');
    await temizle();
    await p.evaluate(() => Sync.syncCenter());
    await p.click('[data-cakisma-cihaz]');
    await until(async () => {
      await p.evaluate(() => Sync.full());
      const r = sunucu.find(x => x.id === id);
      return r.devir_notu === 'Kuyu dibi yarın' && sunucuDegerleri()[alanlar[0]]?.field_value === '77' && sunucuDegerleri()[alanlar[1]]?.field_value === '88';
    }, 'devir notu ya da cevaplar gitmedi', 30000).catch(async e => {
      const r = sunucu.find(x => x.id === id);
      e.message += ' ' + JSON.stringify([r.devir_notu, sunucuDegerleri()[alanlar[0]], sunucuDegerleri()[alanlar[1]], await p.evaluate(async () => (await DB.outboxAll()).map(i => [i.table, i.sync_status, i.last_error_message, !!i.conditional_update, i.rows?.[0]?.devir_notu]))]);
      throw e;
    });
    await bosalt();
  });

  await report.step('girişte telefon devralınırken karşılaştırma yapılamazsa eski cevap gönderilmez', async () => {
    const g = 'aaaaaaaa-0000-4000-8000-000000000002', m = 'aaaaaaaa-0000-4000-8000-000000000021';
    await temizle();
    await gKur(g, [{ id: m, updated_at: new Date(Date.now() + 60000).toISOString() }]);
    await kuyrugaYaz(g, m, 'Kontrol tamamlandı', new Date().toISOString());
    baskaTelefonAktif();
    const desen = SUPABASE_ORIGIN + '/rest/v1/saha_kontrol*';
    await s.context.route(desen, route => route.request().method() === 'GET' ? route.abort('internetdisconnected') : route.fallback());
    await p.evaluate(() => girisCihaziSahiplen());
    await p.evaluate(() => Sync.pushOutbox());
    await bekle(800);
    await s.context.unroute(desen);
    assert.equal(sunucuMadde(m), 'Olumsuz bulgu', 'diğer telefonun cevabının üzerine yazıldı');
    assert.equal(s.fake.tables.aktif_cihaz[0].cihaz_id, 'baska-telefon', 'karşılaştırmadan devralındı');
    await kuyruguSil();
  });

  await report.step('aynı maddenin eski cevabı sonradan verilenin üzerine yazılmaz', async () => {
    const g = 'aaaaaaaa-0000-4000-8000-000000000003', m = 'aaaaaaaa-0000-4000-8000-000000000031';
    await temizle();
    await gKur(g, [{ id: m, updated_at: new Date(Date.now() - 3600000).toISOString() }]);
    await kuyrugaYaz(g, m, 'Kontrol tamamlandı', new Date(Date.now() - 7200000).toISOString());
    await kuyrugaYaz(g, m, 'Uygulanmaz', new Date().toISOString());
    baskaTelefonAktif();
    await p.evaluate(() => Sync.devralmaCakismalariniAyir());
    const kalan = await p.evaluate(async () => (await DB.outboxAll()).filter(i => i.table === 'saha_kontrol').map(i => [i.sync_status, i.rows[0].durum]));
    assert.deepEqual(kalan, [['pending', 'Uygulanmaz']]);
    await kuyruguSil();
    await cihaziGeriAl();
  });

  await report.step('oturum başka sekmede yenilenmişse eski yenileme anahtarı kullanılmaz', async () => {
    const onceki = s.fake.log.filter(e => e.path === '/auth/v1/token').length;
    s.fake.state.jeton = 'yeni-erisim';
    const sonuc = await p.evaluate(async email => {
      await DB.kvSet('session', { access_token: 'yeni-erisim', refresh_token: 'yeni-yenileme', email });
      await API.select('kullanici_profilleri', 'select=email&limit=1');
      return 'tamam';
    }, persona.email);
    s.fake.state.jeton = null;
    assert.equal(sonuc, 'tamam');
    assert.equal(s.fake.log.filter(e => e.path === '/auth/v1/token').length, onceki, 'saklı yeni oturum yerine yeniden yenileme istendi');
  });

  await report.step('başka sekme gönderirken aynı kuyruk ikinci kez gönderilmez', async () => {
    const sonuc = await p.evaluate(async () => {
      let birak;
      const tutuldu = new Promise(r => { navigator.locks.request('aves-gonderim', () => { r(); return new Promise(x => { birak = x; }); }); });
      await tutuldu;
      await DB.outboxAdd({ operation_id: crypto.randomUUID(), inspection_id: 'x', table: 'denetimler', rows: [], created_at: new Date().toISOString(), ts: 1, attempt_count: 0, sync_status: 'pending' });
      await Sync.pushOutbox();
      const deneme = (await DB.outboxAll()).map(i => i.attempt_count);
      for (const i of await DB.outboxAll()) await DB.outboxDel(i.seq);
      birak();
      return deneme;
    });
    assert.deepEqual(sonuc, [0]);
  });

  await report.step('sunucuda hiç olmayan takılı kayıt, yedeği indirildikten sonra cihazdan silinebilir', async () => {
    const yok = 'bbbbbbbb-0000-4000-8000-000000000001', var_ = 'bbbbbbbb-0000-4000-8000-000000000002', gizli = 'bbbbbbbb-0000-4000-8000-000000000003';
    await cihaziGeriAl();
    await kuyruguSil();
    await gKur(var_, []);
    // Yöneticiye kapalı (başkasının bitmemiş) kayıt: sunucuda var ama satır olarak okunamaz, yalnız listede görünür.
    await s.context.route(SUPABASE_ORIGIN + '/rest/v1/rpc/aves_devam_eden_denetimler', route => route.fulfill({
      status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify([{ id: gizli }]) }));
    await p.evaluate(async ({ yok, var_, gizli, email }) => {
      for (const [id, ad] of [[yok, 'Yok A.Ş.'], [var_, 'Var A.Ş.'], [gizli, 'Gizli A.Ş.']]) {
        const row = { id, musteri_unvani: ad, asansor_seri_no: 'S', olusturan_email: email, modul: 'Modül G', denetim_durumu: 'Devam Ediyor' };
        await DB.put('denetimler', row);
        await DB.put('saha', { id: id.replace(/^bbbbbbbb/, 'cccccccc'), denetim_id: id, madde_id: 'M1', durum: 'Uygulanmaz' });
        await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: id, entity_type: 'denetimler',
          operation_type: 'upsert', table: 'denetimler', rows: [row], created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 1, sync_status: 'conflict' });
      }
    }, { yok, var_, gizli, email: persona.email });
    // Bekleyen (henüz denenmemiş) işlemi olan ve takip denetimine bağlı kayıtlar da silinmemeli.
    const bekleyen = 'bbbbbbbb-0000-4000-8000-000000000004', ana = 'bbbbbbbb-0000-4000-8000-000000000005', takip = 'bbbbbbbb-0000-4000-8000-000000000006';
    await p.evaluate(async ({ bekleyen, ana, takip, email }) => {
      const kuyruk = (id, table, sync_status) => DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: id, entity_type: table,
        operation_type: 'upsert', table, rows: [{ id: crypto.randomUUID(), denetim_id: id }], created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 1, sync_status });
      for (const [id, ad] of [[bekleyen, 'Bekleyen A.Ş.'], [ana, 'Ana A.Ş.']]) await DB.put('denetimler', { id, musteri_unvani: ad, olusturan_email: email, modul: 'Modül G', denetim_durumu: 'Devam Ediyor' });
      await DB.put('denetimler', { id: takip, musteri_unvani: 'Takip A.Ş.', olusturan_email: email, modul: 'Modül G', takip_onceki_denetim_id: ana });
      await kuyruk(bekleyen, 'denetim_degisim_gecmisi', 'forbidden');
      await kuyruk(bekleyen, 'saha_kontrol', 'pending');
      await kuyruk(ana, 'saha_kontrol', 'conflict');
    }, { bekleyen, ana, takip, email: persona.email });
    if (!isWebkit()) await p.evaluate(yok => DB.put('fotograflar', { id: 'gonderilmis-1', denetim_id: yok, sync_status: 'synced', blob: new Blob(['resim'], { type: 'image/jpeg' }) }), yok);
    await p.route(SUPABASE_ORIGIN + '/rest/v1/saha_kontrol*', route => route.request().method() === 'POST' ? route.abort('internetdisconnected') : route.fallback());
    await temizle();
    await p.evaluate(() => Sync.syncCenter());
    await p.waitForSelector(`[data-yerel-sil="${yok}"]`);
    assert.deepEqual(await p.$$eval('[data-yerel-sil]', b => b.map(x => x.dataset.yerelSil)), [yok], 'sunucuda olan kayıt için de silme düğmesi çıktı');
    // Yedek inmezse hiçbir şey silinmez.
    await p.evaluate(() => { window.__indir = dosyaIndir; dosyaIndir = async () => { throw new DOMException('vazgeçildi', 'AbortError'); }; });
    await p.click(`[data-yerel-sil="${yok}"]`);
    await bekle(1500);
    await p.evaluate(() => { dosyaIndir = window.__indir; });
    assert.ok(await p.evaluate(id => DB.get('denetimler', id).then(Boolean), yok), 'yedek inmeden silindi');
    // Dosyanın kaydedildiği onaylanmazsa da silinmez.
    await p.evaluate(() => { window.__onay = window.confirm; window.confirm = m => !/kaydettiniz/.test(m); });
    await Promise.all([p.waitForEvent('download'), p.click(`[data-yerel-sil="${yok}"]`)]);
    await bekle(1000);
    await p.evaluate(() => { window.confirm = window.__onay; });
    assert.ok(await p.evaluate(id => DB.get('denetimler', id).then(Boolean), yok), 'dosya kaydedildi denmeden silindi');
    const [indirme] = await Promise.all([p.waitForEvent('download'), p.click(`[data-yerel-sil="${yok}"]`)]);
    assert.match(indirme.suggestedFilename(), /yedek\.json$/);
    const paket = JSON.parse(await readFile(await indirme.path(), 'utf8'));
    if (!isWebkit()) assert.equal(paket.fotograflar.filter(f => f.veri_base64).length, 1, 'gönderilmiş görünen fotoğraf yedekte yok');
    await until(() => p.evaluate(async id => !(await DB.get('denetimler', id)), yok), 'kayıt silinmedi');
    const kalan = await p.evaluate(async id => [(await DB.allByIndex('saha', 'byDenetim', id)).length, (await DB.outboxAll()).filter(i => i.inspection_id === id).length], yok);
    assert.deepEqual(kalan, [0, 0], 'madde ya da kuyruk kaydı kaldı');
    for (const id of [var_, gizli]) assert.ok(await p.evaluate(id => DB.get('denetimler', id).then(Boolean), id), 'başka kayıt silindi');
    await s.context.unroute(SUPABASE_ORIGIN + '/rest/v1/rpc/aves_devam_eden_denetimler');
    await p.unroute(SUPABASE_ORIGIN + '/rest/v1/saha_kontrol*');
    await p.evaluate(async ids => { for (const id of ids) await DB.deleteInspectionLocal(id); }, [var_, gizli, bekleyen, ana, takip]);
    await kuyruguSil();
    await temizle();
  });

  // Playwright WebKit geçici profilde IndexedDB'ye Blob yazamadığı için fotoğraf adımı yalnız Chromium'da koşar.
  if (!isWebkit()) await report.step('B/E/H1 ekranında fotoğraf eklenir; yazılan değer korunur; arşivleme kaydın tamamını ezmez', async () => {
    await temizle();
    await cihaziGeriAl();
    await kuyruguSil();
    await p.evaluate(() => Sync.full());
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await yaz(alanlar[2], '7'); // hemen ardından fotoğraf ekranı: otomatik kayıt henüz tetiklenmemiş olabilir
    await p.click('#fr65Foto');
    await p.waitForSelector('.photo-modal');
    const png = Buffer.from(await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 8; c.height = 8; c.getContext('2d').fillRect(0, 0, 8, 8); return c.toDataURL('image/png').split(',')[1]; }), 'base64');
    await p.locator('.photo-add input[type=file]').first().setInputFiles([{ name: 'a.png', mimeType: 'image/png', buffer: png }]);
    await until(() => s.fake.tables.denetim_fotograflari.some(f => f.denetim_id === id), 'fotoğraf sunucuya gitmedi');
    await p.click('.photo-modal .close');
    await p.waitForSelector('#fr65Back');
    await until(async () => /1/.test(await p.locator('#fr65Foto').innerText()), 'düğmede fotoğraf sayısı yok');
    await bosalt();
    assert.equal(sunucuDegerleri()[alanlar[2]]?.field_value, '7', 'yazılan değer kayboldu');
    const tamSatir = [];
    const izle = r => { if (r.method() === 'POST' && r.url().includes('/rest/v1/denetimler')) tamSatir.push(r.url()); };
    p.on('request', izle);
    await p.click('#fr65Foto');
    await Promise.all([p.waitForEvent('download'), p.click('.photo-download-all')]);
    await until(() => sunucu.find(r => r.id === id).fotograf_arsiv_son_indirme_at, 'indirme işareti gitmedi');
    p.off('request', izle);
    assert.deepEqual(tamSatir, [], 'indirme işareti kaydın tamamını gönderdi');
    await p.click('.photo-modal .close');
    await bosalt();
  });

  if (!isWebkit()) await report.step('takip mühendisi indirme işareti yazmaz (sunucu reddedip kuyruğu tıkar)', async () => {
    await bosalt();
    const adet = await p.evaluate(async id => {
      const kayit = await DB.get('denetimler', id);
      const sahip = kayit.olusturan_email;
      await DB.put('denetimler', { ...kayit, olusturan_email: 'baskasi@test.local' });
      Object.defineProperty(Profile, 'canSeeAllInspections', { configurable: true, get: () => false });
      currentDenetimId = id;
      await fotografArsivIsaretle({ fotograf_arsiv_son_indirme_at: new Date().toISOString() });
      const adet = await DB.outboxCount();
      delete Profile.canSeeAllInspections;
      await DB.put('denetimler', { ...(await DB.get('denetimler', id)), olusturan_email: sahip });
      return adet;
    }, id);
    assert.equal(adet, 0, 'işaret kuyruğa girdi');
  });

  if (!isWebkit()) await report.step('çevrimdışı fotoğraf şeritte görünür; tamamlama fotoğraflardan önce sunucuya gitmez', async () => {
    await p.reload();
    await p.waitForSelector('#btnYeni', { timeout: 60000 });
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Foto');
    await bosalt();
    await offline(true);
    await p.click('#fr65Foto');
    await p.waitForSelector('.photo-modal');
    assert.equal(await p.locator('.photo-video-plan').count(), 0, 'B/E/H1 ekranında Modül G video planı görünüyor');
    const png = Buffer.from(await p.evaluate(() => { const c = document.createElement('canvas'); c.width = 8; c.height = 8; c.getContext('2d').fillRect(0, 0, 8, 8); return c.toDataURL('image/png').split(',')[1]; }), 'base64');
    await p.locator('.photo-add input[type=file]').first().setInputFiles([{ name: 'b.png', mimeType: 'image/png', buffer: png }]);
    await until(async () => (await p.locator('.photo-pending').count()) === 1, 'bekleyen fotoğraf yok');
    await p.click('.photo-modal .close');
    await p.waitForSelector('.overlay', { state: 'detached' });
    await until(async () => /1 fotoğraf/.test(await p.locator('#localSyncState').innerText()), 'şerit bekleyen fotoğrafı göstermiyor');
    const sira = [];
    const izle = r => {
      if (r.method() === 'POST' && r.url().includes('/storage/v1/object/denetim-fotograflari/')) sira.push('foto');
      if (r.url().includes('/rest/v1/denetimler') && r.method() !== 'GET' && /Tamamland/.test(r.postData() || '')) sira.push('tamamlama');
    };
    await p.click('#fr65Complete');
    await until(() => p.evaluate(async id => (await DB.get('denetimler', id)).denetim_durumu === 'Çalışma Tamamlandı', id), 'tamamlanmadı', 30000);
    p.on('request', izle);
    await offline(false);
    await bosalt();
    await until(() => sira.length >= 2, `istekler: ${sira.join(',')}`);
    p.off('request', izle);
    assert.equal(sira[0], 'foto', `tamamlama fotoğraftan önce gitti: ${sira.join(',')}`);
    await temizle();
  });

  await report.step('yönetici silmiş denetim, bekleyen değişikliği olsa da telefondan kendiliğinden kalkar', async () => {
    await temizle();
    const sil = 'dddddddd-0000-4000-8000-000000000001', kalir = 'dddddddd-0000-4000-8000-000000000002';
    await offline(true);
    await p.evaluate(async ([asil, ids]) => {
      const ornek = await DB.get('denetimler', asil);
      for (const yeni of ids) await DB.put('denetimler', { ...ornek, id: yeni, musteri_unvani: 'Silinen ' + yeni.slice(-1) });
      await DB.outboxAdd({ op: 'upsert', table: 'denetimler', rows: [{ ...ornek, id: ids[0] }], inspection_id: ids[0], ts: Date.now() });
    }, [id, [sil, kalir]]);
    s.fake.state.silinen = [sil];
    await offline(false);
    await until(async () => {
      await p.evaluate(() => Sync.full());
      return p.evaluate(async sil => !(await DB.get('denetimler', sil)) && !(await DB.outboxAll()).some(i => i.inspection_id === sil), sil);
    }, 'silinen denetim telefonda kaldı', 30000);
    assert.ok(!sunucu.some(r => r.id === sil), 'silinen denetim sunucuya geri yazıldı');
    assert.ok(await p.evaluate(k => DB.get('denetimler', k), kalir), 'silinmemiş (henüz yedeklenmemiş) kayıt da kaldırıldı');
    await p.evaluate(k => DB.deleteInspectionLocal(k), kalir);
  });

  await report.step('yedekten bilerek geri yüklenen kayıt, sunucuda "silinmiş" görünse de kaldırılmaz', async () => {
    const geri = 'dddddddd-0000-4000-8000-000000000003';
    await offline(true);
    await p.evaluate(async ([asil, geri]) => {
      const ornek = await DB.get('denetimler', asil);
      await DB.put('denetimler', { ...ornek, id: geri, musteri_unvani: 'Geri yüklenen' });
      await DB.kvSet('geri_yuklenen_ids', [geri]);
    }, [id, geri]);
    s.fake.state.silinen = [geri];
    await offline(false);
    await p.evaluate(() => Sync.full());
    await bosalt();
    assert.ok(await p.evaluate(k => DB.get('denetimler', k), geri), 'geri yüklenen kayıt kaldırıldı');
    await p.evaluate(k => DB.deleteInspectionLocal(k), geri);
    s.fake.state.silinen = [];
  });

  // Silinme senaryoları için: mevcut FR.65 kaydının yeni kimlikli bir kopyasını telefona koyar.
  const kopyaKoy = (yeni, ad) => p.evaluate(async ([asil, yeni, ad]) => {
    const ornek = await DB.get('denetimler', asil);
    await DB.put('denetimler', { ...ornek, id: yeni, musteri_unvani: ad, denetim_durumu: 'Devam Ediyor', arsive_aktarildi_at: null, updated_at: new Date().toISOString() });
  }, [id, yeni, ad]);
  const telefondaVar = k => p.evaluate(async k => !!(await DB.get('denetimler', k)), k);

  await report.step('açık ekrandaki denetim silinirse kullanıcı listeye döner, ekranda takılmaz', async () => {
    await temizle();
    const acik = 'dddddddd-0000-4000-8000-000000000004';
    await kopyaKoy(acik, 'Açıkken silinen');
    await p.evaluate(k => showDenetim(k), acik);
    await p.waitForSelector('#fr65Back');
    // Yazı, sunucu "silindi" dedikten hemen sonra girilir: otomatik kayıt henüz tetiklenmemiştir.
    await p.evaluate(key => {
      const asil = API.rpc;
      API.rpc = async (ad, arg) => {
        const sonuc = await asil(ad, arg);
        if (ad === 'aves_silinmis_mi' && sonuc === true) {
          const input = document.querySelector(`[data-fr65-capture-key="${key}"] input[data-fr65-capture-prop="field_value"]`);
          input.value = '41';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          API.rpc = asil;
        }
        return sonuc;
      };
    }, alanlar[0]);
    assert.ok(await p.evaluate(k => !document.querySelector(`[data-fr65-capture-key="${k}"] input[data-fr65-capture-prop="field_value"]`).disabled, alanlar[0]), 'sınama kaydı yazılabilir değil');
    s.fake.state.silinen = [acik];
    await until(async () => { await p.evaluate(() => Sync.full()); return !(await telefondaVar(acik)); }, 'açık silinen denetim telefonda kaldı', 30000);
    await until(() => p.evaluate(() => currentView === 'list' && !currentDenetimId), 'silinen denetimin ekranında takılı kaldı');
    s.fake.state.silinen = [];
  });

  await report.step('geri yüklenen kayıt yedeklendikten sonra yine silinirse telefondan kalkar', async () => {
    const geri = 'dddddddd-0000-4000-8000-000000000005';
    await kopyaKoy(geri, 'Geri yüklenip yedeklenen');
    await p.evaluate(k => DB.kvSet('geri_yuklenen_ids', [k]), geri);
    sunucu.push({ ...sunucu.find(r => r.id === id), id: geri });
    await until(async () => { await p.evaluate(() => Sync.full()); return p.evaluate(async k => !((await DB.kvGet('geri_yuklenen_ids')) || []).includes(k), geri); }, 'muafiyet listeden çıkmadı', 30000);
    sunucu.splice(sunucu.findIndex(r => r.id === geri), 1);
    s.fake.state.silinen = [geri];
    await until(async () => { await p.evaluate(() => Sync.full()); return !(await telefondaVar(geri)); }, 'yeniden silinen kayıt telefonda kaldı', 30000);
    s.fake.state.silinen = [];
  });

  await report.step('mühendiste geri yükleme muafiyeti yoktur: silinen kayıt takılı kalmaz', async () => {
    const geri = 'dddddddd-0000-4000-8000-000000000006';
    await p.evaluate(() => Object.defineProperty(Profile, 'canSeeAllInspections', { configurable: true, get: () => false }));
    try {
      await kopyaKoy(geri, 'Mühendisin geri yüklediği');
      await p.evaluate(k => DB.kvSet('geri_yuklenen_ids', [k]), geri);
      s.fake.state.silinen = [geri];
      await until(async () => { await p.evaluate(() => Sync.full()); return !(await telefondaVar(geri)); }, 'silinen kayıt mühendiste takılı kaldı', 30000);
    } finally {
      await p.evaluate(() => Object.defineProperty(Profile, 'canSeeAllInspections', { configurable: true, get: () => true }));
      s.fake.state.silinen = [];
    }
  });

  await report.step('silinen kayıt kaldırılırken başka kaydın "reddedildi" uyarısı durur', async () => {
    const sil = 'dddddddd-0000-4000-8000-000000000007', diger = 'dddddddd-0000-4000-8000-000000000008';
    await kopyaKoy(sil, 'Silinecek');
    await kopyaKoy(diger, 'Reddedilen');
    await p.evaluate(async k => {
      await DB.outboxAdd({ op: 'upsert', table: 'denetimler', rows: [{ id: k }], inspection_id: k, sync_status: 'rejected', ts: Date.now() });
      await DB.kvSet('sync_warning', { kind: 'rejected', message: 'x', ts: Date.now() });
    }, diger);
    s.fake.state.silinen = [sil];
    await until(async () => { await p.evaluate(() => Sync.full()); return !(await telefondaVar(sil)); }, 'silinen kayıt kalkmadı', 30000);
    assert.ok(await p.evaluate(() => DB.kvGet('sync_warning')), 'başka kaydın uyarısı silindi');
    s.fake.state.silinen = [];
    await kuyruguSil();
    await p.evaluate(async k => { await DB.kvDel('sync_warning'); await DB.deleteInspectionLocal(k); }, diger);
  });

  await report.step('yedeklenmemiş fotoğraf varken özet "Yedeklendi" demez', async () => {
    await temizle();
    await p.evaluate(k => showDenetim(k), id); // özet, açık FR.65 ekranının raporunu kullanır
    await p.waitForSelector('#fr65Back');
    await offline(true);
    await p.evaluate(async k => {
      await DB.put('fotograflar', { id: 'dddddddd-0000-4000-8000-0000000000f1', denetim_id: k, sync_status: 'pending', mime_type: 'image/png', blob: new Blob(['x']) });
      await fr65OzetiniGoster(k);
    }, id);
    await until(async () => /Yedeklenmedi.*fotoğraf/.test(await p.locator('#fr65OzetDurum').textContent()), 'özet bekleyen fotoğrafı göstermiyor');
    await p.evaluate(() => DB.del('fotograflar', 'dddddddd-0000-4000-8000-0000000000f1'));
    await temizle();
    await offline(false);
  });

  await report.step('sayfa hatası yok', async () => {
    // WebKit, sayfa değişirken yarıda kalan isteği kodda yakalansa da hata olarak bildirir (arka plan fotoğraf listesi).
    const hatalar = s.errors.filter(e => !/favicon|manifest|status of (400|401|403|404|409|500)|ERR_INTERNET|Failed to load resource|rest\/v1\/denetim_fotograflari\?.*access control checks/.test(e));
    assert.deepEqual(hatalar, [], hatalar.join(' || ').slice(0, 600));
  });
} finally { await browser.close(); app.close(); }
process.exit(report.summary() ? 1 : 0);
