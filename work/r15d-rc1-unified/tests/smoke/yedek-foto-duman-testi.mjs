// Duman testi: bekleyen fotoğraf kendiliğinden gider; Modül G yedeği fotoğraflarıyla geri yüklenir ve sunucudaki daha yeni cevabı ezmez.
import assert from 'node:assert/strict';
import { startApp, launch, newSession, createReporter } from './harness.mjs';

const persona = { email: 'muhendis@test.local', ad_soyad: 'Test Mühendis', aktif: true, rol: 'muhendis' };
const ID = '11111111-1111-4111-8111-111111111111';

async function until(check, message, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise(r => setTimeout(r, 150)); }
  assert.fail(message);
}

async function login(p) {
  await p.waitForSelector('#lgEmail');
  await p.fill('#lgEmail', persona.email);
  await p.fill('#lgPass', 'yalniz-sahte-sunucu');
  await p.click('#lgBtn');
  await p.waitForSelector('#btnYeni', { timeout: 60000 });
}

const report = createReporter();
const app = await startApp();
const browser = await launch();
try {
  const s = await newSession(browser, app.url, persona);
  const p = s.page;
  p.on('dialog', d => d.accept());
  await login(p);
  const offline = async v => {
    s.fake.state.offline = v;
    await p.evaluate(v => { Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !v }); window.dispatchEvent(new Event(v ? 'offline' : 'online')); }, v);
  };
  const sunucuSatiri = n => s.fake.tables.saha_kontrol.find(r => r.id === `satir-${n}`);
  const fotoEkle = fotoId => p.evaluate(async ({ ID, fotoId, email }) => {
    await DB.put('fotograflar', { id: fotoId, denetim_id: ID, kategori: 'kuyu', object_path: `${ID}/kuyu/${fotoId}.jpg`, mime_type: 'image/jpeg', size_bytes: 3, width: 1, height: 1, created_by: email, created_at: new Date().toISOString(), blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }), sync_status: 'pending' });
  }, { ID, fotoId, email: persona.email });

  await p.evaluate(async ({ ID, email }) => {
    const d = { id: ID, musteri_unvani: 'Yedek A.Ş.', asansor_seri_no: 'S-1', olusturan_email: email, modul: 'Modül G', denetim_turu: 'Modül G - Birim Doğrulaması', kontrol_profili: 'modul_g_tam', ana_standart: '81-20', makine_dairesi_tipi: 'MR', denetim_durumu: 'Devam Ediyor', created_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    await localWrite('denetimler', d, 'denetimler');
    await localWrite('saha_kontrol', [1, 2].map(n => ({ id: `satir-${n}`, denetim_id: ID, madde_id: `M-${n}`, sira_no: n, bolum: 'A', durum: null })), 'saha');
    await Sync.pushOutbox();
  }, { ID, email: persona.email });

  await report.step('çevrimdışı çekilen fotoğraf bağlantı gelince Modül G ekranı açılmadan gönderilir', async () => {
    await offline(true);
    await fotoEkle('foto-oto');
    await offline(false);
    await p.evaluate(() => Sync.full());
    await until(() => p.evaluate(async () => (await DB.get('fotograflar', 'foto-oto')).sync_status === 'synced'), 'fotoğraf gönderilmedi');
    assert.ok(s.fake.tables.denetim_fotograflari.some(r => r.id === 'foto-oto'));
  });

  let paket;
  await report.step('yedek gönderilmemiş fotoğrafı içerir', async () => {
    // 1. madde sunucuya gitti; sonra 2. madde ve bir fotoğraf çevrimdışı kaldı.
    await p.evaluate(async () => { const r = await DB.get('saha', 'satir-1'); r.durum = 'Kontrol tamamlandı'; await localWrite('saha_kontrol', r, 'saha'); await Sync.pushOutbox(); });
    await offline(true);
    await p.evaluate(async () => { const r = await DB.get('saha', 'satir-2'); r.durum = 'Olumsuz bulgu'; await localWrite('saha_kontrol', r, 'saha'); });
    await fotoEkle('foto-yedek');
    paket = await p.evaluate(ID => yedekPaketiOlustur([ID]), ID);
    assert.equal(paket.fotograflar.length, 1);
    assert.equal(paket.fotograflar[0].veri_base64, 'AQID');
  });

  await report.step('cihaz verisi silinince Modül G yedekten döner: cevap, kuyruk, fotoğraf', async () => {
    await p.evaluate(async ID => { await DB.deleteInspectionLocal(ID); await DB.clear('outbox'); await DB.clear('gecmis'); }, ID);
    // Yedekten sonra sunucuda 1. madde daha yeni bir cevap aldı; geri yükleme bunu ezmemeli.
    sunucuSatiri(1).durum = 'Uygulanmaz';
    const eklenen = await p.evaluate(({ paket, ID }) => yedekGeriYukle(paket, [ID]), { paket, ID });
    assert.equal(eklenen, 1);
    const yerel = await p.evaluate(async ID => ({ satir: (await DB.get('saha', 'satir-2')).durum, kuyruk: await DB.outboxCount(), foto: (await DB.get('fotograflar', 'foto-yedek'))?.sync_status }), ID);
    assert.equal(yerel.satir, 'Olumsuz bulgu');
    assert.ok(yerel.kuyruk > 0, 'gönderilmemiş işlemler kuyruğa dönmeli');
    assert.equal(yerel.foto, 'pending');
  });

  await report.step('geri yükleme sonrası yalnız gönderilmemiş cevaplar gider', async () => {
    await offline(false);
    await p.evaluate(() => Sync.full());
    await until(() => p.evaluate(async () => (await DB.outboxCount()) === 0 && (await DB.get('fotograflar', 'foto-yedek')).sync_status === 'synced'), 'kuyruk veya fotoğraf kaldı');
    assert.equal(sunucuSatiri(2).durum, 'Olumsuz bulgu');
    assert.equal(sunucuSatiri(1).durum, 'Uygulanmaz');
  });

  await report.step('sayfa hatası yok', async () => { assert.deepEqual(s.errors.filter(e => !/internetdisconnected|ERR_INTERNET|Failed to load resource/.test(e)), []); });
} finally {
  await browser.close();
  app.close();
}
process.exit(report.summary() ? 1 : 0);
