/* ============================================================
   AVES Saha Denetim — yerel veritabanı (IndexedDB)
   DB katmanı ve ortak yardımcılar (getDeviceId, sha256Hex, stableStringify).
   ============================================================ */
'use strict';

/* ================= IndexedDB ================= */
const DB = (() => {
  let db = null;
  function open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open('aves-saha', DB_VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('kutuphane')) d.createObjectStore('kutuphane', { keyPath: 'madde_id' });
        if (!d.objectStoreNames.contains('denetimler')) d.createObjectStore('denetimler', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('saha')) {
          const s = d.createObjectStore('saha', { keyPath: 'id' });
          s.createIndex('byDenetim', 'denetim_id');
        } else {
          const s = e.target.transaction.objectStore('saha');
          if (!s.indexNames.contains('byDenetim')) s.createIndex('byDenetim', 'denetim_id');
        }
        if (!d.objectStoreNames.contains('outbox')) {
          d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        }
        if (!d.objectStoreNames.contains('gecmis')) {
          const h = d.createObjectStore('gecmis', { keyPath: 'id' });
          h.createIndex('byDenetim', 'denetim_id');
        } else {
          const h = e.target.transaction.objectStore('gecmis');
          if (!h.indexNames.contains('byDenetim')) h.createIndex('byDenetim', 'denetim_id');
        }
        if (!d.objectStoreNames.contains('fotograflar')) {
          const f = d.createObjectStore('fotograflar', { keyPath: 'id' });
          f.createIndex('byDenetim', 'denetim_id');
          f.createIndex('byKategori', 'kategori');
        } else {
          const f = e.target.transaction.objectStore('fotograflar');
          if (!f.indexNames.contains('byKategori')) f.createIndex('byKategori', 'kategori');
          if (f.indexNames.contains('byMadde')) f.deleteIndex('byMadde');
          // rc3.9.14-19 cihaz kuyruğundaki madde bazlı fotoğrafları kaybetmeden
          // rc3.9.20+ kategori sekmesine taşı. Eski sistem yalnız bu dokuz maddeye
          // fotoğraf ekleyebildiği için eşleme kapalı ve belirgindir.
          const cursorReq = f.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) return;
            const foto = cursor.value;
            if (!foto.kategori && LEGACY_FOTOGRAF_KATEGORISI[foto.madde_id]) {
              foto.kategori = LEGACY_FOTOGRAF_KATEGORISI[foto.madde_id];
              cursor.update(foto);
            }
            cursor.continue();
          };
        }
        if (!d.objectStoreNames.contains('teknik_pdf')) d.createObjectStore('teknik_pdf', { keyPath: 'denetim_id' });
      };
      req.onsuccess = () => { db = req.result; res(); };
      req.onerror = () => rej(req.error);
    });
  }
  function tx(store, mode) { return db.transaction(store, mode).objectStore(store); }
  // Teknik PDF: Blob/File yerine bayt dizisi (ArrayBuffer) saklanır. Safari/WebKit seçici dosyasını (ve bazı bağlamlarda
  // Blob'u) IndexedDB'ye yazamayabilir; iOS seçicinin geçici dosyası da kaybolabilir. Okurken Blob'a geri çevrilir.
  const pdfAlanlari = ['blob'];
  async function pdfPaketle(kayit) {
    if (!kayit) return kayit;
    const cikis = { ...kayit };
    for (const alan of pdfAlanlari) {
      if (cikis[alan] instanceof Blob) { cikis[`${alan}_bytes`] = await cikis[alan].arrayBuffer(); cikis[`${alan}_type`] = cikis[alan].type || 'application/pdf'; delete cikis[alan]; }
    }
    if (cikis.conflict_remote) cikis.conflict_remote = await pdfPaketle(cikis.conflict_remote);
    return cikis;
  }
  function pdfAc(kayit) {
    if (!kayit) return kayit;
    const cikis = { ...kayit };
    for (const alan of pdfAlanlari) {
      if (cikis[`${alan}_bytes`]) { cikis[alan] = new Blob([cikis[`${alan}_bytes`]], { type: cikis[`${alan}_type`] || 'application/pdf' }); delete cikis[`${alan}_bytes`]; delete cikis[`${alan}_type`]; }
    }
    if (cikis.conflict_remote) cikis.conflict_remote = pdfAc(cikis.conflict_remote);
    return cikis;
  }
  const p = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  // WebKit, yazma yarıda kesildikten sonra listede boş (undefined) eleman döndürebilir.
  const dolu = async (r) => (await p(r)).filter(Boolean);
  // Yazma ancak işlem (transaction) tamamlanınca "oldu" sayılır: depolama dolunca istek başarılı görünüp işlem iptal edilebilir.
  const yazildi = (istek) => new Promise((res, rej) => {
    const t = istek.transaction;
    t.oncomplete = () => res(istek.result);
    t.onerror = t.onabort = () => rej(t.error || istek.error || new Error('Cihaza yazılamadı; depolama dolmuş olabilir'));
  });
  // Okuma ve yazma tek işlemde: arada kullanıcının kaydettiği hiçbir şey eski bir kopyayla ezilmez.
  // karar(yerelSatirlar, kuyruk) -> saklanacak satırların tamamı (index verilmişse yalnız o denetimin satırları).
  function birlestir(store, indexName, indexValue, karar) {
    return new Promise((res, rej) => {
      const t = db.transaction([store, 'outbox'], 'readwrite');
      const s = t.objectStore(store);
      const oku = indexName ? s.index(indexName).getAll(indexValue) : s.getAll();
      const kuyruk = t.objectStore('outbox').getAll();
      let sonuc = [];
      kuyruk.onsuccess = () => {
        const eski = oku.result.filter(Boolean);
        sonuc = karar(eski, kuyruk.result.filter(Boolean));
        const kalan = new Set(sonuc.map(r => r.id));
        for (const r of eski) if (!kalan.has(r.id)) s.delete(r.id);
        for (const r of sonuc) s.put(r);
      };
      t.oncomplete = () => res(sonuc);
      t.onerror = t.onabort = () => rej(t.error || new Error(`${store} birleştirme işlemi başarısız`));
    });
  }
  const nativeSnapshotStores = ['denetimler', 'saha', 'kutuphane', 'gecmis', 'kv'];
  async function kvEntries() {
    const store = tx('kv', 'readonly');
    const [keys, values] = await Promise.all([p(store.getAllKeys()), p(store.getAll())]);
    return keys.map((key, index) => ({ key, value: values[index] }));
  }
  function replaceLocalStore(store, records) {
    return new Promise((resolve, reject) => {
      const target = tx(store, 'readwrite');
      target.clear();
      for (const row of records || []) store === 'kv' ? target.put(row.value, row.key) : target.put(row);
      const transaction = target.transaction;
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error(`${store} yerel yedeği geri alınamadı`));
      transaction.onabort = () => reject(transaction.error || new Error(`${store} yerel yedeği geri alınamadı`));
    });
  }
  async function ensureNativeSnapshots() {
    for (const store of nativeSnapshotStores) {
      if (await AVES_NATIVE_JOURNAL.initialized(store)) continue;
      const records = store === 'kv' ? await kvEntries() : await p(tx(store, 'readonly').getAll());
      await AVES_NATIVE_JOURNAL.replaceSnapshot(store, records);
    }
  }
  async function restoreNativeSnapshots() {
    for (const store of nativeSnapshotStores) {
      const records = await AVES_NATIVE_JOURNAL.snapshotAll(store);
      if (records !== null) await replaceLocalStore(store, records);
    }
  }
  function writeWithOutbox(store, arr, outboxItem, historyItems = [], historyOutboxItem = null) {
    return new Promise((res, rej) => {
      const stores = historyItems.length ? [store, 'outbox', 'gecmis'] : [store, 'outbox'];
      const t = db.transaction(stores, 'readwrite');
      const localStore = t.objectStore(store);
      const outbox = t.objectStore('outbox');
      arr.forEach(o => localStore.put(o));
      outbox.add(outboxItem);
      if (historyItems.length) {
        const history = t.objectStore('gecmis');
        historyItems.forEach(item => history.put(item));
        if (historyOutboxItem) outbox.add(historyOutboxItem);
      }
      t.oncomplete = () => res(outboxItem.operation_id);
      t.onerror = () => rej(t.error || new Error('Yerel kayıt işlemi başarısız'));
      t.onabort = () => rej(t.error || new Error('Yerel kayıt işlemi iptal edildi'));
    });
  }

  async function recoverNativeJournal() {
    const initialKeys = new Map();
    for (const store of ['denetimler', 'saha', 'gecmis']) initialKeys.set(store, new Set(await p(tx(store, 'readonly').getAllKeys())));
    // Native görüntü (snapshot) yetkili kaynaktır: yerelde silinen kayıt görüntüden de silinir. Günlükte kalan eski bir
    // yazma işlemi, silinmiş bir denetimi yeniden oluşturmasın diye yalnız görüntüsü olan kayıtlar geri konur.
    const snapshotKeys = new Map();
    for (const store of ['denetimler', 'saha', 'gecmis']) snapshotKeys.set(store, new Set((await AVES_NATIVE_JOURNAL.snapshotAll(store) || []).map(row => String(row?.id ?? row?.madde_id))));
    const recovered = new Map();
    const entries = await AVES_NATIVE_JOURNAL.list();
    for (const entry of entries) {
      const { store, arr, outboxItem, historyItems = [], historyOutboxItem } = entry.payload;
      for (const row of arr || []) {
        const id = row?.id || row?.madde_id;
        if (id == null || initialKeys.get(store)?.has(id) || !snapshotKeys.get(store)?.has(String(id))) continue;
        if (!recovered.has(store)) recovered.set(store, new Map());
        recovered.get(store).set(String(id), row);
      }
      for (const row of historyItems) {
        if (row?.id == null || initialKeys.get('gecmis')?.has(row.id) || !snapshotKeys.get('gecmis')?.has(String(row.id))) continue;
        if (!recovered.has('gecmis')) recovered.set('gecmis', new Map());
        recovered.get('gecmis').set(String(row.id), row);
      }
      if (!entry.mainAck) await AVES_NATIVE_JOURNAL.standaloneAdd(outboxItem);
      if (historyOutboxItem && !entry.historyAck) await AVES_NATIVE_JOURNAL.standaloneAdd(historyOutboxItem);
    }
    for (const [store, records] of recovered) {
      const rows = [...records.values()];
      await new Promise((resolve, reject) => {
        const target = tx(store, 'readwrite');
        rows.forEach(row => target.put(row));
        const transaction = target.transaction;
        transaction.oncomplete = resolve;
        transaction.onerror = () => reject(transaction.error || new Error('Native kayıt kurtarılamadı'));
        transaction.onabort = () => reject(transaction.error || new Error('Native kayıt kurtarılamadı'));
      });
      await AVES_NATIVE_JOURNAL.putSnapshots(store, rows);
    }
  }

  async function rebuildNativeOutbox() {
    const queued = await AVES_NATIVE_JOURNAL.listStandalone();
    await new Promise((resolve, reject) => {
      const t = db.transaction('outbox', 'readwrite');
      const outbox = t.objectStore('outbox');
      outbox.clear();
      for (const item of queued) { const row = { ...item }; delete row.seq; outbox.add(row); }
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error || new Error('Native senkron kuyruğu geri alınamadı'));
      t.onabort = () => reject(t.error || new Error('Native senkron kuyruğu geri alınamadı'));
    });
    await AVES_NATIVE_JOURNAL.pruneAcknowledged();
  }

  // Eski (native öncesi) kuyruk yalnızca bir kez günlüğe alınır. Her açılışta yinelenirse eski kuyruk kaydı, aynı kaydın
  // daha yeni native görüntüsünü ezer. Görüntüler zaten ensureNativeSnapshots ile yerel veriden alındığı için satırlar
  // yeniden yazılmaz; yalnız işlem sırası korunur.
  async function migrateOutboxToNativeJournal() {
    if (await p(tx('kv', 'readonly').get('native_outbox_migrated'))) return;
    const bilinen = new Set((await AVES_NATIVE_JOURNAL.listStandalone()).map(item => item.operation_id));
    const oldOutbox = await p(tx('outbox', 'readonly').getAll());
    for (const item of oldOutbox) {
      if (item.operation_id && bilinen.has(item.operation_id)) continue;
      if (['denetimler', 'saha_kontrol', 'denetim_degisim_gecmisi'].includes(item.table) && Array.isArray(item.rows)) {
        const store = item.table === 'saha_kontrol' ? 'saha' : item.table === 'denetim_degisim_gecmisi' ? 'gecmis' : 'denetimler';
        await AVES_NATIVE_JOURNAL.record({ store, arr: [], outboxItem: item, historyItems: [], historyOutboxItem: null });
      } else await AVES_NATIVE_JOURNAL.standaloneAdd(item);
    }
    await AVES_NATIVE_JOURNAL.putSnapshots('kv', [{ key: 'native_outbox_migrated', value: true }]);
    await p(tx('kv', 'readwrite').put(true, 'native_outbox_migrated'));
  }

  return {
    open: async () => {
      await open();
      if (await AVES_NATIVE_JOURNAL.open()) {
        await ensureNativeSnapshots();
        await restoreNativeSnapshots();
        await migrateOutboxToNativeJournal();
        await recoverNativeJournal();
        await rebuildNativeOutbox();
      }
    },
    kvGet: (k) => p(tx('kv','readonly').get(k)),
    kvSet: async (k, v) => { await AVES_NATIVE_JOURNAL.putSnapshots('kv', [{ key: k, value: v }]); return yazildi(tx('kv','readwrite').put(v, k)); },
    kvDel: async (k) => { await AVES_NATIVE_JOURNAL.deleteSnapshot('kv', k); return yazildi(tx('kv','readwrite').delete(k)); },
    put: async (store, obj) => {
      const veri = store === 'teknik_pdf' ? await pdfPaketle(obj) : obj;
      await AVES_NATIVE_JOURNAL.putSnapshots(store, [veri]);
      return yazildi(tx(store,'readwrite').put(veri));
    },
    putAll: async (store, arr) => {
      await AVES_NATIVE_JOURNAL.putSnapshots(store, arr);
      return new Promise((res, rej) => {
      const t = db.transaction(store,'readwrite'); const s = t.objectStore(store);
      arr.forEach(o => s.put(o));
      t.oncomplete = res; t.onerror = () => rej(t.error);
      });
    },
    replaceAll: async (store, arr) => {
      await AVES_NATIVE_JOURNAL.replaceSnapshot(store, arr);
      return new Promise((res, rej) => {
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      s.clear();
      arr.forEach(o => s.put(o));
      t.oncomplete = res;
      t.onerror = () => rej(t.error || new Error(`${store} yenileme işlemi başarısız`));
      t.onabort = () => rej(t.error || new Error(`${store} yenileme işlemi iptal edildi`));
      });
    },
    replaceAllWithMeta: async (store, arr, meta) => {
      await AVES_NATIVE_JOURNAL.replaceSnapshotAndKv(store, arr, meta);
      return new Promise((res, rej) => {
      const t = db.transaction([store, 'kv'], 'readwrite');
      const s = t.objectStore(store);
      const kv = t.objectStore('kv');
      s.clear();
      arr.forEach(o => s.put(o));
      Object.entries(meta).forEach(([key, value]) => kv.put(value, key));
      t.oncomplete = res;
      t.onerror = () => rej(t.error || new Error(`${store} ve manifest yenileme işlemi başarısız`));
      t.onabort = () => rej(t.error || new Error(`${store} ve manifest yenileme işlemi iptal edildi`));
      });
    },
    replaceByIndex: async (store, indexName, indexValue, arr) => {
      await AVES_NATIVE_JOURNAL.replaceSnapshotByField(store, indexName === 'byDenetim' ? 'denetim_id' : indexName, indexValue, arr);
      return new Promise((res, rej) => {
      const t = db.transaction(store, 'readwrite');
      const s = t.objectStore(store);
      const request = s.index(indexName).openKeyCursor(IDBKeyRange.only(indexValue));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          s.delete(cursor.primaryKey);
          cursor.continue();
          return;
        }
        arr.forEach(o => s.put(o));
      };
      request.onerror = () => t.abort();
      t.oncomplete = res;
      t.onerror = () => rej(t.error || new Error(`${store} bölüm yenileme işlemi başarısız`));
      t.onabort = () => rej(t.error || new Error(`${store} bölüm yenileme işlemi iptal edildi`));
      });
    },
    merge: async (store, indexName, indexValue, karar) => {
      const rows = await birlestir(store, indexName, indexValue, karar);
      if (indexName) await AVES_NATIVE_JOURNAL.replaceSnapshotByField(store, 'denetim_id', indexValue, rows);
      else await AVES_NATIVE_JOURNAL.replaceSnapshot(store, rows);
    },
    putAllWithOutbox: async (store, arr, outboxItem, historyItems = [], historyOutboxItem = null) => {
      const journal = await AVES_NATIVE_JOURNAL.record({ store, arr, outboxItem, historyItems, historyOutboxItem });
      return writeWithOutbox(store, arr, journal?.outboxItem || outboxItem, historyItems, journal?.historyOutboxItem ?? historyOutboxItem);
    },
    get: async (store, key) => { const r = await p(tx(store,'readonly').get(key)); return store === 'teknik_pdf' ? pdfAc(r) : r; },
    all: async (store) => { const r = await dolu(tx(store,'readonly').getAll()); return store === 'teknik_pdf' ? r.map(pdfAc) : r; },
    allByIndex: (store, idx, val) => dolu(tx(store,'readonly').index(idx).getAll(val)),
    del: async (store, key) => { await AVES_NATIVE_JOURNAL.deleteSnapshot(store, key); return yazildi(tx(store,'readwrite').delete(key)); },
    deleteInspectionLocal: async (id) => {
      const sahaRows = await p(tx('saha', 'readonly').index('byDenetim').getAll(IDBKeyRange.only(id)));
      const sonDenetim = await p(tx('kv', 'readonly').get('last_inspection'));
      await AVES_NATIVE_JOURNAL.deleteSnapshot('denetimler', id);
      for (const key of [`offline_ready_${id}`, `last_position_${id}`, ...(sonDenetim?.id === id ? ['last_inspection'] : [])]) await AVES_NATIVE_JOURNAL.deleteSnapshot('kv', key);
      await AVES_NATIVE_JOURNAL.deleteSnapshots('saha', sahaRows.map(row => row.id));
      return new Promise((resolve, reject) => {
      const t = db.transaction(['denetimler', 'saha', 'fotograflar', 'teknik_pdf', 'kv'], 'readwrite');
      t.objectStore('denetimler').delete(id);
      t.objectStore('teknik_pdf').delete(id);
      const removeIndexedRows = storeName => {
        const store = t.objectStore(storeName);
        const request = store.index('byDenetim').openKeyCursor(IDBKeyRange.only(id));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) return;
          store.delete(cursor.primaryKey);
          cursor.continue();
        };
        request.onerror = () => t.abort();
      };
      removeIndexedRows('saha');
      removeIndexedRows('fotograflar');
      const kv = t.objectStore('kv');
      kv.delete(`offline_ready_${id}`);
      kv.delete(`last_position_${id}`);
      const lastInspection = kv.get('last_inspection');
      lastInspection.onsuccess = () => {
        if (lastInspection.result?.id === id) kv.delete('last_inspection');
      };
      t.oncomplete = resolve;
      t.onerror = () => reject(t.error || new Error('Cihazdaki denetim verileri temizlenemedi'));
      t.onabort = () => reject(t.error || new Error('Cihazdaki denetim verileri temizlenemedi'));
      });
    },
    clear: async (store) => { await AVES_NATIVE_JOURNAL.clearSnapshot(store); return yazildi(tx(store,'readwrite').clear()); },
    outboxAdd: async (item) => { const queued = await AVES_NATIVE_JOURNAL.standaloneAdd(item); return yazildi(tx('outbox','readwrite').add(queued)); },
    outboxGet: (seq) => p(tx('outbox','readonly').get(seq)),
    outboxPut: async (item) => { await AVES_NATIVE_JOURNAL.updateOutbox(item); return yazildi(tx('outbox','readwrite').put(item)); },
    outboxAll: () => dolu(tx('outbox','readonly').getAll()),
    outboxDel: async (seq) => {
      const item = await p(tx('outbox','readonly').get(seq));
      if (item?.operation_id) await AVES_NATIVE_JOURNAL.acknowledge(item.operation_id);
      await yazildi(tx('outbox','readwrite').delete(seq));
      await AVES_NATIVE_JOURNAL.pruneAcknowledged();
    },
    outboxCount: () => p(tx('outbox','readonly').count()),
  };
})();

let cachedDeviceId = null;
async function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;
  cachedDeviceId = await DB.kvGet('device_id');
  if (!cachedDeviceId) {
    cachedDeviceId = crypto.randomUUID();
    await DB.kvSet('device_id', cachedDeviceId);
  }
  return cachedDeviceId;
}

async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256HexBytes(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

