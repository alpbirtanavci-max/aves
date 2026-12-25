// AVES duman testi: saha koşulları (yavaş / kopan internet). Yazılan değer kaybolmaz, bir hata kuyruğu durdurmaz.
// Hazırlayan: Alpbirtan Avcı
import assert from 'node:assert/strict';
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
  await p.fill('#fMusteri', 'Dayanıklılık A.Ş.');
  await p.fill('#fFirmaAdres', 'Adres 1');
  await p.click('#sModul [data-v="E"]');
  await p.click('#sCaptureTahrik [data-v="Elektrikli"]');
  await p.click('#sCaptureMD [data-v="MR"]');
  for (const [id, v] of [['#fCaptureYuk', '630'], ['#fCaptureKapasite', '8'], ['#fCaptureHiz', '1'], ['#fCaptureDurak', '6']]) await p.fill(id, v);
  await p.click('#fKaydet');
  await p.click('#fr65Start', { timeout: 15000 });
  await p.waitForSelector('#fr65Back');
  const id = await p.evaluate(() => currentDenetimId);
  const bosalt = () => until(async () => { await p.evaluate(() => Sync.full()); return (await p.evaluate(() => DB.outboxCount())) === 0; }, 'kuyruk boşalmadı', 30000);
  await bosalt();

  await report.step('ekran arka planda yenilenirken yazılan değer ve önceki değer kaybolmaz', async () => {
    const alanlar = await p.evaluate(() => [...document.querySelectorAll('[data-fr65-capture-key]')]
      .filter(a => !a.closest('[hidden]') && a.querySelector('input[type="number"][data-fr65-capture-prop="field_value"]'))
      .slice(0, 2).map(a => a.dataset.fr65CaptureKey));
    assert.equal(alanlar.length, 2, 'iki sayısal alan bulunamadı');
    const yaz = (key, deger) => p.evaluate(({ key, deger }) => {
      const input = document.querySelector(`[data-fr65-capture-key="${key}"] input[data-fr65-capture-prop="field_value"]`);
      input.value = deger;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, { key, deger });
    const yerel = () => p.evaluate(async id => (await DB.get('denetimler', id)).denetim_form_kayitlari?.forms?.FR65?.values || {}, id);
    await yaz(alanlar[0], '111');
    await until(async () => (await yerel())[alanlar[0]]?.field_value === '111', 'ilk değer kaydedilmedi');
    // Yenileme sürerken (yavaş okuma) ikinci alan yazılır.
    await p.evaluate(() => {
      const asil = Sync.denetimSyncOzeti;
      Sync.denetimSyncOzeti = async (...a) => { await new Promise(r => setTimeout(r, 1500)); Sync.denetimSyncOzeti = asil; return asil(...a); };
      window.__cizim = renderDenetim();
    });
    await bekle(1200);
    await yaz(alanlar[1], '222');
    await p.evaluate(() => window.__cizim);
    await bekle(2000);
    const degerler = await yerel();
    assert.equal(degerler[alanlar[0]]?.field_value, '111', 'önceki değer silindi');
    assert.equal(degerler[alanlar[1]]?.field_value, '222', 'yenileme sırasında yazılan değer kayboldu');
    const ekranda = await p.evaluate(keys => keys.map(k => document.querySelector(`[data-fr65-capture-key="${k}"] input[data-fr65-capture-prop="field_value"]`)?.value), alanlar);
    assert.deepEqual(ekranda, ['111', '222'], 'ekrandaki değerler kayıtla uyuşmuyor');
    await bosalt();
  });

  await report.step('gönderim sırasında bağlantı koparsa kayıt kalıcı çakışmaya düşmez, sonra gider', async () => {
    let kopuk = true;
    const desen = SUPABASE_ORIGIN + '/rest/v1/denetimler*';
    await s.context.route(desen, route => {
      const m = route.request().method();
      if (kopuk && (m === 'PATCH' || (m === 'GET' && route.request().url().includes('limit=1')))) return route.abort('internetdisconnected');
      return route.fallback();
    });
    await p.fill('#fr65Adres', 'Kopan bağlantı adresi');
    await p.locator('#fr65Adres').blur();
    await until(async () => { await p.evaluate(() => Sync.pushOutbox()); return p.evaluate(async () => (await DB.outboxAll()).some(i => i.attempt_count > 0)); }, 'gönderim denenmedi');
    const durum = await p.evaluate(async () => (await DB.outboxAll()).map(i => i.sync_status));
    assert.ok(!durum.includes('conflict'), 'bağlantı kopması çakışma sayıldı: ' + durum.join(','));
    kopuk = false;
    await bosalt();
    assert.equal(sunucu.find(r => r.id === id).denetim_adresi, 'Kopan bağlantı adresi');
    await s.context.unroute(desen);
  });

  await report.step('sunucu uygulamış ama cevap gelmemişse tarih biçimi farkı çakışma sayılmaz', async () => {
    sunucu.push({ id: '33333333-3333-4333-8333-333333333333', denetim_durumu: 'Çalışma Tamamlandı', calisma_tamamlandi_at: '2026-01-02T03:04:05.678+00:00', updated_at: '2026-01-02T03:04:06+00:00' });
    const sonuc = await p.evaluate(async () => {
      try {
        await API.conditionalUpdate('denetimler', '33333333-3333-4333-8333-333333333333', '2026-01-01T00:00:00.000Z',
          { denetim_durumu: 'Çalışma Tamamlandı', calisma_tamamlandi_at: '2026-01-02T03:04:05.678Z' });
        return 'onaylandı';
      } catch (e) { return e.message; }
    });
    assert.equal(sonuc, 'onaylandı');
  });

  await report.step('bir denetimin sunucu hatası diğer denetimlerin gönderimini durdurmaz', async () => {
    const bozuk = '44444444-4444-4444-8444-444444444444';
    const saglam = '55555555-5555-4555-8555-555555555555';
    const desen = SUPABASE_ORIGIN + '/rest/v1/denetimler*';
    await s.context.route(desen, route => {
      const r = route.request();
      if (r.method() === 'POST' && (r.postData() || '').includes(bozuk)) {
        return route.fulfill({ status: 400, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"code":"P0001","message":"AVES_ORNEK_KURAL"}' });
      }
      return route.fallback();
    });
    await p.evaluate(async ({ bozuk, saglam, email }) => {
      for (const d of [bozuk, saglam]) {
        const row = { id: d, musteri_unvani: d.slice(0, 2), olusturan_email: email, modul: 'Modül E', ana_standart: 'EN 81-20', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR' };
        await DB.put('denetimler', row);
        await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: d, entity_type: 'denetimler',
          operation_type: 'upsert', table: 'denetimler', rows: [row], created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 0, sync_status: 'pending' });
      }
    }, { bozuk, saglam, email: persona.email });
    await until(async () => { await p.evaluate(() => Sync.pushOutbox()); return sunucu.some(r => r.id === saglam); }, 'sağlam denetim gitmedi (kuyruk durdu)');
    assert.equal(await p.evaluate(() => DB.outboxCount()), 1, 'hatalı kayıt cihazda korunmadı');
    await s.context.unroute(desen);
    await bosalt();
  });

  await report.step('cevap vermeyen sunucu isteği süre sınırında kesilir', async () => {
    const desen = SUPABASE_ORIGIN + '/rest/v1/kullanici_profilleri*';
    await s.context.route(desen, () => { /* hiç cevap yok */ });
    const sonuc = await p.evaluate(async () => {
      const eski = CONFIG.istekSureSiniriMs;
      CONFIG.istekSureSiniriMs = 500;
      try {
        return await Promise.race([
          API.select('kullanici_profilleri', 'select=email&limit=1').then(() => 'cevap', () => 'kesildi'),
          new Promise(r => setTimeout(() => r('asılı'), 4000)),
        ]);
      } finally { CONFIG.istekSureSiniriMs = eski; }
    });
    assert.equal(sonuc, 'kesildi');
    await s.context.unroute(desen);
  });

  await report.step('başlığı gelen ama gövdesi yavaş inen cevap süre sınırında kesilmez', async () => {
    const sonuc = await p.evaluate(async () => {
      const asil = window.fetch, eski = CONFIG.istekSureSiniriMs;
      CONFIG.istekSureSiniriMs = 500;
      window.fetch = async (url, opts) => new Response(new ReadableStream({ start(c) {
        const t = setTimeout(() => { c.enqueue(new TextEncoder().encode('[]')); c.close(); }, 1500);
        opts.signal?.addEventListener('abort', () => { clearTimeout(t); c.error(new DOMException('iptal', 'AbortError')); });
      } }), { status: 200 });
      try { await API.select('kullanici_profilleri', 'select=email'); return 'indi'; }
      catch (e) { return 'kesildi'; }
      finally { window.fetch = asil; CONFIG.istekSureSiniriMs = eski; }
    });
    assert.equal(sonuc, 'indi');
  });

  await report.step('vazgeçilen yeniden çizim sırasında gelen sunucu sürümü açık forma ulaşır', async () => {
    // Temiz sayfa: önceki adımlardan kalan dinleyici sonucu etkilemesin.
    await bosalt();
    await p.reload();
    await p.waitForSelector('#btnYeni', { timeout: 60000 });
    await p.evaluate(id => showDenetim(id), id);
    await p.waitForSelector('#fr65Back');
    await bekle(1000);
    await s.context.setOffline(true);
    const surum = '2030-01-01T00:00:00.000Z';
    await p.evaluate(async ({ id, surum }) => {
      const asil = window.AVES_TEKNIK_PDF;
      let gecikti = false;
      window.AVES_TEKNIK_PDF = { ...asil, load: async (...a) => { gecikti = true; await new Promise(r => setTimeout(r, 800)); window.AVES_TEKNIK_PDF = asil; return asil.load(...a); } };
      const cizim = renderDenetim();
      await new Promise(r => setTimeout(r, 300));
      const kayit = await DB.get('denetimler', id);
      const onceki = kayit.updated_at;
      kayit.updated_at = surum;
      await DB.put('denetimler', kayit);
      window.dispatchEvent(new CustomEvent('aves:fr65-server-version', { detail: { inspectionId: id, clientVersion: onceki, serverVersion: surum } }));
      const input = [...document.querySelectorAll('[data-fr65-capture-key] input[type="number"][data-fr65-capture-prop="field_value"]')].find(i => !i.closest('[hidden]'));
      input.value = '333';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await cizim;
      if (!gecikti) throw new Error('çizim geciktirilemedi');
    }, { id, surum });
    await bekle(1500);
    const beklenen = await p.evaluate(async () => (await DB.outboxAll()).filter(i => i.conditional_update).map(i => i.conditional_update.expected_updated_at));
    assert.deepEqual(beklenen, [surum], 'form eski sürümle kaydetti');
    await p.evaluate(() => DB.outboxAll().then(async items => { for (const i of items) await DB.outboxDel(i.seq); }));
    await s.context.setOffline(false);
  });

  await report.step('doğrulama isteği de düşerse kayıt çakışma sayılmaz', async () => {
    const desen = SUPABASE_ORIGIN + '/rest/v1/denetimler*';
    await s.context.route(desen, route => {
      const r = route.request();
      if (r.method() === 'PATCH') return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '[]' });
      return route.abort('internetdisconnected');
    });
    const sonuc = await p.evaluate(async () => {
      try { await API.conditionalUpdate('denetimler', '33333333-3333-4333-8333-333333333333', '2026-01-01T00:00:00.000Z', { denetim_durumu: 'Devam Ediyor' }); return 'onay'; }
      catch (e) { return e.status || 'yeniden denenecek'; }
    });
    await s.context.unroute(desen);
    assert.equal(sonuc, 'yeniden denenecek');
  });

  await report.step('internet yokken Çıkış oturumu silmez (yeniden giriş yapılamazdı)', async () => {
    await s.context.setOffline(true);
    await p.click('#btnLogout');
    await bekle(500);
    assert.equal(await p.evaluate(() => API.loggedIn), true, 'çevrimdışı çıkış yapıldı');
    await s.context.setOffline(false);
  });

  await report.step('internet yokken çekilen fotoğraf "gönderildi" sayılmaz', async () => {
    await bosalt();
    await s.context.setOffline(true);
    await p.evaluate(async id => {
      await DB.put('fotograflar', { id: crypto.randomUUID(), denetim_id: id, sync_status: 'pending', blob: 'x', object_path: 'x.jpg' });
      await Sync.updatePill();
    }, id);
    await until(async () => (await p.locator('#veriGuvenceBar').innerText()).includes('1 fotoğraf'), 'güven çubuğu bekleyen fotoğrafı göstermiyor', 5000);
    assert.match(await p.locator('#syncLabel').innerText(), /1 yedeklenmedi/, 'senkron düğmesi bekleyen fotoğrafı saymıyor');
    await s.context.setOffline(false);
  });
} finally {
  await browser.close();
  app.close();
}
process.exit(report.summary() ? 1 : 0);
