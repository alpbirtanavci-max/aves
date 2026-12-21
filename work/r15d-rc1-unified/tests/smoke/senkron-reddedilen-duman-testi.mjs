// AVES duman testi: sunucunun kalıcı olarak reddettiği kayıt kuyruğu bloklamaz; cihazda korunur; Senkron Merkezi'nden düzeltilir.
// Gerçek olay: Makine dairesi tipi boş bir denetim, 30 gün boyunca arkasındaki tüm işlemleri engelledi.
import assert from 'node:assert/strict';
import { startApp, launch, newSession, createReporter, isWebkit } from './harness.mjs';

const persona = { email: 'yonetici@test.local', ad_soyad: 'Test Yönetici', aktif: true, rol: 'yonetici' };

async function until(check, message, ms = isWebkit() ? 40000 : 12000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await check(); if (last) return last; } catch (e) { last = e; }
    await new Promise(r => setTimeout(r, 150));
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
  await p.waitForSelector('#lgEmail');
  await p.fill('#lgEmail', persona.email);
  await p.fill('#lgPass', 'yalniz-sahte-sunucu');
  await p.click('#lgBtn');
  await p.waitForSelector('#btnYeni', { timeout: 60000 });

  const bozuk = '11111111-1111-4111-8111-111111111111';
  const saglam = '22222222-2222-4222-8222-222222222222';

  await report.step('kuyruk: önce bozuk (MD boş) denetim + alt işlemi, sonra sağlam denetim', async () => {
    s.fake.state.dogrulaMd = true;
    await p.evaluate(async ({ bozuk, saglam, email }) => {
      const satir = (id, md, ad) => ({ id, musteri_unvani: ad, asansor_seri_no: 'S-' + id.slice(0, 4), olusturan_email: email,
        modul: 'Modül E', ana_standart: 'EN 81-20', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: md });
      const ekle = async (table, rows, denetimId) => DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: denetimId,
        entity_type: table, operation_type: 'upsert', table, rows, created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 0, sync_status: 'pending' });
      const b = satir(bozuk, null, 'Bozuk Kayıt A.Ş.');
      const g = satir(saglam, 'MR', 'Sağlam Kayıt A.Ş.');
      await DB.put('denetimler', b); await DB.put('denetimler', g);
      await ekle('denetimler', [b], bozuk);
      await ekle('saha_kontrol', [{ id: crypto.randomUUID(), denetim_id: bozuk, madde_id: 'm1', sira_no: 1, bolum: 'x', standart_grubu: 'y', kontrol_basligi: 'z' }], bozuk);
      await ekle('denetimler', [g], saglam);
    }, { bozuk, saglam, email: persona.email });
    assert.equal(await p.evaluate(() => DB.outboxCount()), 3);
  });

  await report.step('gönderim: sağlam denetim sunucuya gider; bozuk denetimin iki işlemi "reddedildi" olarak korunur', async () => {
    // Arka planda süren bir gönderim varsa pushOutbox() hemen döner; koşul gerçekleşene kadar yeniden dene.
    await until(async () => {
      await p.evaluate(() => Sync.pushOutbox());
      return sunucu.some(r => r.id === saglam) && (await p.evaluate(() => DB.outboxCount())) === 2 &&
        (await p.evaluate(async () => (await DB.outboxAll()).every(i => i.sync_status === 'rejected')));
    }, 'sağlam denetim sunucuya gitmedi veya bozuk denetim “reddedildi” olmadı (kuyruk bloklandı)');
    assert.ok(sunucu.some(r => r.id === saglam), 'sağlam denetim sunucuya gitmedi (kuyruk bloklandı)');
    assert.ok(!sunucu.some(r => r.id === bozuk), 'bozuk denetim sunucuya girmemeli');
    const kalan = await p.evaluate(async () => (await DB.outboxAll()).map(i => ({ t: i.table, d: i.inspection_id, s: i.sync_status, e: i.last_error_message })));
    assert.equal(kalan.length, 2, JSON.stringify(kalan));
    assert.ok(kalan.every(i => i.d === bozuk && i.s === 'rejected'), JSON.stringify(kalan));
    assert.ok(kalan.some(i => /makine_dairesi/.test(i.e || '')));
    assert.equal(await p.evaluate(async () => (await DB.kvGet('sync_warning'))?.kind), 'rejected');
    // cihazdaki yerel kayıt silinmedi
    assert.equal(await p.evaluate(id => DB.get('denetimler', id).then(r => !!r), bozuk), true);
  });

  await report.step('gösterge "Reddedilen kayıt" der; Senkron Merkezi sebebi ve düzeltme denetimini gösterir', async () => {
    await p.evaluate(() => Sync.updatePill());
    assert.match(await p.locator('#syncLabel').innerText(), /Reddedilen kayıt/);
    await p.evaluate(() => Sync.syncCenter());
    await p.waitForSelector('[data-sync-duzelt]');
    const metin = await p.locator('.sync-review-list').first().innerText();
    assert.match(metin, /Bozuk Kayıt/);
    assert.match(await p.locator('[data-sync-rej]').innerText(), /Makine dairesi tipi \(MR\/MRL\) eksik/);
  });

  await report.step('MD seçmeden "Düzelt ve gönder" gönderim yapmaz; MRL seçince denetim sunucuya girer, uyarı temizlenir', async () => {
    await p.click('[data-sync-duzelt]');
    assert.ok(!sunucu.some(r => r.id === bozuk), 'seçimsiz gönderildi');
    await p.selectOption('[data-sync-md]', 'MRL');
    await p.click('[data-sync-duzelt]');
    await until(() => sunucu.some(r => r.id === bozuk && r.makine_dairesi_tipi === 'MRL'), 'düzeltilen denetim sunucuya girmedi');
    await until(async () => (await p.evaluate(() => DB.outboxCount())) === 0, 'kuyruk boşalmadı');
    assert.equal(await p.evaluate(async () => (await DB.kvGet('sync_warning')) || null), null);
    assert.equal(await p.evaluate(id => DB.get('denetimler', id).then(r => r.makine_dairesi_tipi), bozuk), 'MRL');
  });

  await report.step('başka tür doğrulama reddi: sebep (kısıt adı) gösterilir, MR/MRL seçimi sunulmaz; başarı mesajı yanlış “tamamlandı” demez', async () => {
    const diger = '33333333-3333-4333-8333-333333333333';
    s.fake.state.dogrulaOrnek = true;
    await p.evaluate(async ({ diger, email }) => {
      const satir = { id: diger, musteri_unvani: 'Başka Hata A.Ş.', asansor_seri_no: 'S-3333', olusturan_email: email, modul: 'Modül E',
        ana_standart: 'EN 81-20', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR', ornek_alan: 'gecersiz' };
      await DB.put('denetimler', satir);
      await DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: diger, entity_type: 'denetimler',
        operation_type: 'upsert', table: 'denetimler', rows: [satir], created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 0, sync_status: 'pending' });
      await Sync.pushOutbox();
      await Sync.syncCenter();
    }, { diger, email: persona.email });
    await p.waitForSelector('[data-sync-rej]');
    const kart = p.locator('[data-sync-rej]');
    assert.match(await kart.innerText(), /denetimler_ornek_alan_check/);
    assert.equal(await kart.locator('[data-sync-md]').count(), 0, 'MR/MRL seçimi yalnız Makine dairesi hatasında sunulmalı');
    assert.match(await kart.innerText(), /Yeniden dene/);
    // “Yeniden dene” sunucu aynı sebeple reddettiği için kalıcı hata sürer: mesaj “tamamlandı” OLMAMALI.
    await p.click('[data-sync-duzelt]');
    await until(async () => /hâlâ inceleme gerektiriyor/.test(await p.evaluate(() => document.querySelector('.toast, #toast')?.textContent || '')), 'reddedilen kayıt için “hâlâ inceleme” mesajı yok');
    assert.doesNotMatch(await p.evaluate(() => document.querySelector('.toast, #toast')?.textContent || ''), /Senkron tamamlandı/);
    // kuyrukta geçici hata (retry) kalırsa da “tamamlandı” denmez
    const mesajlar = await p.evaluate(async () => {
      for (const it of await DB.outboxAll()) await DB.outboxDel(it.seq);
      const bos = await Sync.sonucMesaji(true);
      await DB.outboxAdd({ operation_id: crypto.randomUUID(), inspection_id: 'x', table: 'denetimler', rows: [], created_at: new Date().toISOString(), ts: 1, attempt_count: 1, sync_status: 'retry' });
      const retry = await Sync.sonucMesaji(true);
      for (const it of await DB.outboxAll()) await DB.outboxDel(it.seq);
      return { bos, retry };
    });
    assert.equal(mesajlar.bos, 'Senkron tamamlandı');
    assert.match(mesajlar.retry, /1 işlem gönderilemedi; cihazda korunuyor, yeniden denenecek/);
    s.fake.state.dogrulaOrnek = false;
  });

  await report.step('sahte sunucu ÜRETİM kısıtlarını uygular (bayrak gerekmez): geçersiz denetim türü/durum/profil ve boş Makine dairesi reddedilir, geçerli kayıt kabul edilir', async () => {
    const sonuclar = await p.evaluate(async email => {
      const temel = { musteri_unvani: 'Kısıt A.Ş.', asansor_seri_no: 'K-1', olusturan_email: email, modul: 'Modül E', ana_standart: '81-20',
        denetim_turu: 'Modül E - Gözetim Saha Teyidi', kontrol_profili: 'saha_teyidi_e', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR' };
      const dene = async (ek) => {
        const yanit = await fetch('https://jmccmkqyncunpqliqvox.supabase.co/rest/v1/denetimler', { method: 'POST', headers: { 'content-type': 'application/json', apikey: 'x', authorization: 'Bearer x' },
          body: JSON.stringify({ id: crypto.randomUUID(), ...temel, ...ek }) });
        return { durum: yanit.status, metin: (await yanit.text()).slice(0, 400) };
      };
      return {
        gecerli: await dene({}),
        turYanlis: await dene({ denetim_turu: 'Modül X' }),
        durumYanlis: await dene({ denetim_durumu: 'Bitti' }),
        profilYanlis: await dene({ kontrol_profili: 'serbest' }),
        mdBos: await dene({ makine_dairesi_tipi: null }),
        a3Kural: await dene({ ana_standart: '81-1/2+A3' }),
      };
    }, persona.email);
    assert.equal(sonuclar.gecerli.durum, 201, JSON.stringify(sonuclar.gecerli));
    for (const [ad, kisit] of [['turYanlis', 'denetimler_denetim_turu_check'], ['durumYanlis', 'denetimler_denetim_durumu_check'], ['profilYanlis', 'denetimler_kontrol_profili_check'],
      ['mdBos', 'denetimler_makine_dairesi_r15c_check'], ['a3Kural', 'denetimler_a3_only_module_g_check']]) {
      assert.equal(sonuclar[ad].durum, 400, `${ad}: ${JSON.stringify(sonuclar[ad])}`);
      assert.ok(sonuclar[ad].metin.includes('"code":"23514"') && sonuclar[ad].metin.includes(kisit), `${ad}: ${sonuclar[ad].metin}`);
    }
  });

  // Yönetici denetimi sildikten sonra cihazda kalan alt işlemler: sunucu 403 (RLS) ya da 409 (yabancı anahtar) döner.
  for (const [durum, etiket, hane] of [[403, 'forbidden', '4'], [409, 'conflict', '6']]) {
    await report.step(`${durum} alan denetim, aynı turda diğer denetimin gönderimini durdurmaz`, async () => {
      const silinmis = `${hane.repeat(8)}-${hane.repeat(4)}-4${hane.repeat(3)}-8${hane.repeat(3)}-${hane.repeat(12)}`;
      const diger = silinmis.replace(/^.{8}/, '55555555');
      await s.context.route('**/rest/v1/saha_kontrol*', route => route.request().method() === 'POST' && route.request().postData().includes(silinmis)
        ? route.fulfill({ status: durum, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"code":"x","message":"silinmis denetim"}' })
        : route.fallback());
      const sonuc = await p.evaluate(async ({ silinmis, diger, email }) => {
        for (const it of await DB.outboxAll()) await DB.outboxDel(it.seq);
        const ekle = (table, rows, id) => DB.outboxAdd({ operation_id: crypto.randomUUID(), user_id: email, device_id: 'test', inspection_id: id,
          entity_type: table, operation_type: 'upsert', table, rows, created_at: new Date().toISOString(), ts: Date.now(), attempt_count: 0, sync_status: 'pending' });
        const madde = () => ({ id: crypto.randomUUID(), denetim_id: silinmis, madde_id: 'm1', sira_no: 1, bolum: 'x', standart_grubu: 'y', kontrol_basligi: 'z' });
        const g = { id: diger, musteri_unvani: 'Diğer A.Ş.', asansor_seri_no: 'S-5555', olusturan_email: email, modul: 'Modül E',
          ana_standart: 'EN 81-20', denetim_durumu: 'Devam Ediyor', makine_dairesi_tipi: 'MR' };
        await ekle('saha_kontrol', [madde()], silinmis);
        await ekle('saha_kontrol', [madde()], silinmis);
        await ekle('denetimler', [g], diger);
        // Arka planda süren gönderim varsa pushOutbox() hemen döner; ilk gerçek turu bekle.
        for (let i = 0; i < 100; i++) {
          await Sync.pushOutbox();
          const q = await DB.outboxAll();
          if (q.some(x => x.sync_status && x.sync_status !== 'pending' && x.sync_status !== 'sending')) return q.map(x => ({ d: x.inspection_id, s: x.sync_status }));
          await new Promise(r => setTimeout(r, 100));
        }
      }, { silinmis, diger, email: persona.email });
      assert.ok(sunucu.some(r => r.id === diger), 'diğer denetim aynı turda gitmedi: ' + JSON.stringify(sonuc));
      assert.deepEqual(sonuc, [{ d: silinmis, s: etiket }, { d: silinmis, s: 'pending' }]);
    });
  }

  await report.step('sayfa hatası yok', async () => { const hatalar = s.errors.filter(e => !/favicon|manifest|status of (400|403|409)/.test(e)); assert.deepEqual(hatalar, [], hatalar.join(' || ').slice(0, 600)); });
} finally { await browser.close(); app.close(); }
process.exit(report.summary() ? 1 : 0);
