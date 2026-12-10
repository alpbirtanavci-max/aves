// Native günlük + gerçek IndexedDB: uygulamayı kapatıp açma senaryoları (db.js kurtarma/geçiş akışları).
import assert from 'node:assert/strict';
import { startApp, launch } from './smoke/harness.mjs';
import { createSqliteMock } from './native-sqlite-mock.mjs';

const mock = createSqliteMock();
let gizliSaklandi = false; // gerçek eklenti gibi: parola bir kez kaydedilince kalıcıdır
mock.sqlite.isSecretStored = async () => ({ result: gizliSaklandi });
const eskiSecret = mock.sqlite.setEncryptionSecret;
mock.sqlite.setEncryptionSecret = async (a) => { gizliSaklandi = true; return eskiSecret(a); };
const app = await startApp();
const browser = await launch();
const context = await browser.newContext();
const page = await context.newPage();
page.on('console', m => process.env.DEBUG_TEST && console.log('[sayfa]', m.text().slice(0, 200)));
page.on('pageerror', e => console.log('[sayfa hata]', e.message.slice(0, 200)));
await context.route('**/__bos', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>t</title>' }));
await page.exposeFunction('__sql', async (method, args) => {
  const r = await mock.sqlite[method](args);
  return r === undefined ? null : r;
});
await page.exposeFunction('__secure', async (method, args) => (await mock.secureStorage[method](args)) ?? null);
await page.addInitScript(() => {
  const proxy = new Proxy({}, { get: (_, method) => method === 'then' ? undefined : (args) => window.__sql(method, args) });
  window.Capacitor = { isNativePlatform: () => true, Plugins: { CapacitorSQLite: proxy }, registerPlugin: () => new Proxy({}, { get: (_, method) => method === 'then' ? undefined : (args) => window.__secure(method, args) }) };
});

async function ac() { // uygulamayı kapatıp yeniden açmak = sayfayı yeniden yüklemek (IndexedDB ve native günlük kalır)
  await page.goto(`${app.url}/__bos`);
  await page.addScriptTag({ url: `${app.url}/section-mapping.js` });
  await page.addScriptTag({ url: `${app.url}/config.js` });
  await page.addScriptTag({ url: `${app.url}/native-journal.js` });
  await page.addScriptTag({ url: `${app.url}/db.js` });
  await page.evaluate(() => DB.open());
}
const upsert = (id, v, op) => ({ op: 'upsert', table: 'denetimler', rows: [{ id, musteri_unvani: v }], operation_id: op, sync_status: 'pending' });
let gecen = 0;
async function adim(ad, fn) { await fn(); gecen++; console.log(`  ✓ ${ad}`); }

try {
await ac();

await adim('silinmiş denetim, kuyrukta bekleyen eski yazmadan yeniden oluşmaz', async () => {
  await page.evaluate(async (item) => {
    await DB.putAllWithOutbox('denetimler', item.rows, item);
    await DB.outboxAdd({ op: 'delete', table: 'denetimler', filter: 'id=eq.sil-1', operation_id: 'op-sil' });
    await DB.deleteInspectionLocal('sil-1');
  }, upsert('sil-1', 'Silinecek', 'op-yaz'));
  for (let i = 0; i < 2; i++) {
    await ac();
    assert.equal(await page.evaluate(() => DB.get('denetimler', 'sil-1')), undefined, `açılış ${i + 1}: silinen denetim geri gelmemeli`);
    assert.equal(await page.evaluate(() => AVES_NATIVE_JOURNAL.snapshotAll('denetimler').then(r => r.length)), 0);
  }
  const kuyruk = await page.evaluate(() => DB.outboxAll().then(r => r.map(i => i.operation_id).sort()));
  assert.deepEqual(kuyruk, ['op-sil', 'op-yaz'], 'bekleyen işlemler kaybolmamalı');
});

await adim('art arda iki açılışta daha yeni yerel değer eski kuyruk kaydıyla ezilmez', async () => {
  await page.evaluate(async (items) => {
    await DB.putAllWithOutbox('denetimler', items[0].rows, items[0]);
    await DB.putAllWithOutbox('denetimler', items[1].rows, items[1]);
    const gonderilen = (await DB.outboxAll()).find(i => i.operation_id === 'op-v2');
    await DB.outboxDel(gonderilen.seq); // v2 sunucuya gitti; v1 (eski) hâlâ kuyrukta
  }, [upsert('den-2', 'v1 eski', 'op-v1'), upsert('den-2', 'v2 yeni', 'op-v2')]);
  for (let i = 0; i < 3; i++) {
    await ac();
    assert.equal((await page.evaluate(() => DB.get('denetimler', 'den-2'))).musteri_unvani, 'v2 yeni', `açılış ${i + 1}: yerel değer`);
    assert.equal((await page.evaluate(() => AVES_NATIVE_JOURNAL.snapshotAll('denetimler').then(r => r.find(x => x.id === 'den-2'))))?.musteri_unvani, 'v2 yeni', `açılış ${i + 1}: native görüntü`);
  }
});

await adim('yeniden açılışta kuyruk kayıtları çoğalmaz', async () => {
  const sayi = await page.evaluate(() => DB.outboxCount());
  await ac(); await ac();
  assert.equal(await page.evaluate(() => DB.outboxCount()), sayi);
});

await adim('IndexedDB silinse bile gönderilmemiş yazma native günlükten kurtarılır', async () => {
  await page.evaluate(async (item) => { await DB.putAllWithOutbox('denetimler', item.rows, item); }, upsert('kurtar-3', 'Kurtarılacak', 'op-kurtar'));
  await page.evaluate(() => new Promise((res, rej) => { // işletim sistemi WebView verisini sildi: yalnız IndexedDB boşalır
    const r = indexedDB.open('aves-saha');
    r.onsuccess = () => { const t = r.result.transaction('denetimler', 'readwrite'); t.objectStore('denetimler').clear(); t.oncomplete = () => { r.result.close(); res(); }; t.onerror = () => rej(t.error); };
  }));
  await ac();
  assert.equal((await page.evaluate(() => DB.get('denetimler', 'kurtar-3'))).musteri_unvani, 'Kurtarılacak');
  assert.ok((await page.evaluate(() => DB.outboxAll())).some(i => i.operation_id === 'op-kurtar'));
});

await adim('native öncesi kuyruk kaydı bir kez günlüğe alınır ve her açılışta çoğalmaz', async () => {
  await page.evaluate(() => AVES_NATIVE_JOURNAL.deleteSnapshot('kv', 'native_outbox_migrated'));
  await page.evaluate(() => new Promise((res, rej) => { // eski sürümden kalan, operation_id'siz kuyruk kaydı; geçiş işareti yok
    const r = indexedDB.open('aves-saha');
    r.onsuccess = () => { const t = r.result.transaction(['outbox', 'kv'], 'readwrite'); t.objectStore('outbox').add({ op: 'upsert', table: 'denetimler', rows: [{ id: 'eski-5', musteri_unvani: 'Eski kuyruk' }], sync_status: 'pending' }); t.objectStore('kv').delete('native_outbox_migrated'); t.oncomplete = () => { r.result.close(); res(); }; t.onerror = () => rej(t.error); };
  }));
  for (let i = 0; i < 3; i++) await ac();
  const tum = await page.evaluate(() => DB.outboxAll());
  const eski = tum.filter(i => i.rows?.[0]?.id === 'eski-5');
  assert.equal(eski.length, 1);
  assert.ok(eski[0].operation_id, 'günlük işlem kimliği vermeli');
});

await adim('silinen denetimin kv anahtarları yeniden açılışta geri gelmez', async () => {
  await page.evaluate(async () => { await DB.kvSet('offline_ready_kv-7', true); await DB.kvSet('last_position_kv-7', 3); await DB.kvSet('last_inspection', { id: 'kv-7' }); await DB.deleteInspectionLocal('kv-7'); });
  for (let i = 0; i < 2; i++) {
    await ac();
    const kalan = await page.evaluate(async () => [await DB.kvGet('offline_ready_kv-7'), await DB.kvGet('last_position_kv-7'), await DB.kvGet('last_inspection')]);
    assert.deepEqual(kalan, [undefined, undefined, undefined], `açılış ${i + 1}`);
  }
});

console.log(`Native yeniden açılış: ${gecen}/6 adım geçti.`);
} catch (hata) { console.error(hata.message.split('\n').slice(0, 6).join('\n')); process.exitCode = 1; }
finally { await browser.close(); app.close(); }
if (gecen !== 6) process.exitCode = 1;
