/* Encrypted native recovery store. Web/PWA keeps its IndexedDB path unchanged. */
'use strict';
const AVES_NATIVE_JOURNAL = (() => {
  const name = 'aves_saha_journal_v2';
  const legacyName = 'aves_saha_journal';
  const snapshotStores = new Set(['denetimler', 'saha', 'kutuphane', 'gecmis', 'kv']);
  const secureKeyName = 'aves_saha_recovery_key_v1';
  const payloadPrefix = 'aves-json-v1:';
  let sqlite = null;
  let secure = null;
  let payloadKey = null;
  let ready = false;
  let pending = Promise.resolve();
  const native = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const serial = task => {
    const result = pending.then(task);
    pending = result.catch(() => {});
    return result;
  };
  const requireReady = () => {
    if (!ready) throw new Error('Native kayıt günlüğü hazır değil');
  };
  const run = async (statement, values = []) => {
    const result = await sqlite.run({ database: name, statement, values, transaction: true });
    if (result?.changes?.changes === -1) throw new Error('Native kayıt işlemi başarısız');
    return result;
  };
  const rows = async (statement, values = []) => {
    const result = await sqlite.query({ database: name, statement, values });
    if (!Array.isArray(result?.values)) throw new Error('Native kayıtlar okunamadı');
    // iOS'ta ham eklenti, sonuç dizisinin başına sütun bilgisi satırı ({ios_columns}) ekler; gerçek satır sayılmaz.
    return result.values.filter(row => !(row && typeof row === 'object' && 'ios_columns' in row));
  };
  const executeSet = async set => {
    if (!set.length) return;
    const result = await sqlite.executeSet({ database: name, set, transaction: true });
    if (result?.changes?.changes === -1) throw new Error('Native kurtarma işlemi başarısız');
  };
  const randomSecret = () => `${crypto.randomUUID()}${crypto.randomUUID()}${crypto.randomUUID()}`;
  const keyFor = (store, row) => store === 'kv' ? row?.key : store === 'kutuphane' ? row?.madde_id : row?.id;
  function bytesToBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
    }
    return btoa(binary);
  }
  const base64ToBytes = value => Uint8Array.from(atob(value), character => character.charCodeAt(0));
  async function secureStore() {
    const cap = window.Capacitor;
    if (cap?.registerPlugin) return cap.registerPlugin('SecureStorage');
    // Android/iOS WebView'ında yerel köprü nesnesinde registerPlugin yoktur; eklenti Plugins altında hazır gelir.
    if (cap?.Plugins?.SecureStorage) return cap.Plugins.SecureStorage;
    throw new Error('Güvenli yerel anahtar deposu bulunamadı');
  }
  async function loadPayloadKey() {
    secure = await secureStore();
    const stored = await secure.internalGetItem({ prefixedKey: secureKeyName, sync: false });
    if (!stored?.data) return false;
    return importPayloadKey(base64ToBytes(stored.data));
  }
  async function importPayloadKey(raw) {
    if (raw.length !== 32) throw new Error('Güvenli yerel anahtar geçersiz; mevcut kayıtlar korunuyor');
    payloadKey = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
    return true;
  }
  async function createPayloadKey() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    await secure.internalSetItem({ prefixedKey: secureKeyName, data: bytesToBase64(raw), sync: false, access: 0 });
    await importPayloadKey(raw);
  }
  async function seal(value) {
    if (!payloadKey) throw new Error('Güvenli yerel anahtar hazır değil');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const clear = new TextEncoder().encode(JSON.stringify(value));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, payloadKey, clear));
    return `${payloadPrefix}${bytesToBase64(iv)}.${bytesToBase64(encrypted)}`;
  }
  async function unseal(value) {
    if (typeof value !== 'string' || !value.startsWith(payloadPrefix)) return JSON.parse(value);
    if (!payloadKey) throw new Error('Güvenli yerel anahtar hazır değil');
    const [ivText, encryptedText] = value.slice(payloadPrefix.length).split('.');
    if (!ivText || !encryptedText) throw new Error('Şifreli yerel kayıt biçimi geçersiz');
    const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(ivText) }, payloadKey, base64ToBytes(encryptedText));
    return JSON.parse(new TextDecoder().decode(clear));
  }
  const insertSnapshot = (store, key, encryptedPayload) => ({
    statement: 'INSERT OR REPLACE INTO local_snapshots (store_name,record_key,payload) VALUES (?,?,?)',
    values: [store, String(key), encryptedPayload],
  });
  const insertStandalone = (item, encryptedPayload) => ({
    statement: 'INSERT OR IGNORE INTO standalone_outbox (operation_id,payload,acknowledged) VALUES (?,?,0)',
    values: [item.operation_id, encryptedPayload],
  });
  function normalizeOutbox(item) {
    if (!item || typeof item !== 'object') throw new Error('Kuyruk işlemi geçersiz');
    return { ...item, operation_id: item.operation_id || crypto.randomUUID() };
  }

  async function open() {
    if (!native()) return false;
    sqlite = window.Capacitor.Plugins?.CapacitorSQLite;
    if (!sqlite) throw new Error('Native SQLite eklentisi bulunamadı');
    const sqlSecret = await sqlite.isSecretStored();
    if (!sqlSecret?.result) {
      const exists = await sqlite.isDatabase({ database: name });
      if (exists?.result) throw new Error('Şifreli yerel günlük anahtarı bulunamadı; mevcut kayıtlar korunuyor');
      await sqlite.setEncryptionSecret({ passphrase: randomSecret() });
    }
    const hasPayloadKey = await loadPayloadKey();
    let openedExisting = false;
    try {
      await sqlite.createConnection({ database: name, encrypted: true, mode: 'secret', version: 1, readonly: false });
    } catch (createError) {
      // A WebView reload can retain the native connection. Reopen it if possible;
      // any unrelated connection failure still stops the app before new writes.
      try { await sqlite.open({ database: name }); openedExisting = true; }
      catch { throw createError; }
    }
    if (!openedExisting) await sqlite.open({ database: name });
    const result = await sqlite.execute({ database: name, statements: `CREATE TABLE IF NOT EXISTS pending_operations (
      id TEXT PRIMARY KEY NOT NULL, main_id TEXT UNIQUE NOT NULL, history_id TEXT UNIQUE,
      payload TEXT NOT NULL, main_ack INTEGER NOT NULL DEFAULT 0, history_ack INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS standalone_outbox (
      operation_id TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL, acknowledged INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS local_snapshots (
      store_name TEXT NOT NULL, record_key TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY (store_name,record_key)
    );
    CREATE TABLE IF NOT EXISTS snapshot_meta (
      store_name TEXT PRIMARY KEY NOT NULL, initialized INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS native_migrations (
      name TEXT PRIMARY KEY NOT NULL, row_count INTEGER NOT NULL, migrated_at TEXT NOT NULL
    );`, transaction: true });
    if (result?.changes?.changes === -1) throw new Error('Native kayıt tablosu oluşturulamadı');
    if (!hasPayloadKey) {
      const existingPayloads = [
        ...(await rows('SELECT payload FROM pending_operations')),
        ...(await rows('SELECT payload FROM standalone_outbox')),
        ...(await rows('SELECT payload FROM local_snapshots')),
      ];
      if (existingPayloads.some(row => typeof row.payload === 'string' && row.payload.startsWith(payloadPrefix))) {
        throw new Error('Şifreli yerel kayıt anahtarı bulunamadı; mevcut kayıtlar korunuyor');
      }
      await createPayloadKey();
    }
    ready = true;
    await migratePlaintextPayloads();
    await migrateLegacyJournal();
    return true;
  }

  async function migratePlaintextPayloads() {
    const set = [];
    const pendingRows = await rows('SELECT id,payload FROM pending_operations');
    for (const row of pendingRows) if (!row.payload.startsWith(payloadPrefix)) {
      set.push({ statement: 'UPDATE pending_operations SET payload=? WHERE id=?', values: [await seal(JSON.parse(row.payload)), row.id] });
    }
    const standaloneRows = await rows('SELECT operation_id,payload FROM standalone_outbox');
    for (const row of standaloneRows) if (!row.payload.startsWith(payloadPrefix)) {
      set.push({ statement: 'UPDATE standalone_outbox SET payload=? WHERE operation_id=?', values: [await seal(JSON.parse(row.payload)), row.operation_id] });
    }
    const snapshotRows = await rows('SELECT store_name,record_key,payload FROM local_snapshots');
    for (const row of snapshotRows) if (!row.payload.startsWith(payloadPrefix)) {
      set.push({ statement: 'UPDATE local_snapshots SET payload=? WHERE store_name=? AND record_key=?', values: [await seal(JSON.parse(row.payload)), row.store_name, row.record_key] });
    }
    await executeSet(set);
  }

  async function migrateLegacyJournal() {
    const marked = await rows('SELECT name,row_count FROM native_migrations WHERE name=?', ['legacy-journal-v1']);
    if (marked.length) return;
    const exists = await sqlite.isDatabase({ database: legacyName });
    if (!exists?.result) return;
    let legacyOpened = false;
    try {
      try {
        await sqlite.createConnection({ database: legacyName, encrypted: false, mode: 'no-encryption', version: 1, readonly: false });
      } catch {
        // An earlier app session may have left the connection registered.
      }
      await sqlite.open({ database: legacyName });
      legacyOpened = true;
      const table = await sqlite.isTableExists({ database: legacyName, table: 'pending_operations' });
      const result = table?.result
        ? await sqlite.query({ database: legacyName, statement: 'SELECT id,main_id,history_id,payload,main_ack,history_ack FROM pending_operations ORDER BY rowid' })
        : { values: [] };
      const oldRows = result.values || [];
      const set = [];
      const expectedPayloads = new Map();
      const expectedSnapshots = new Map();
      const expectedAcks = new Map();
      for (const old of oldRows) {
        const payload = JSON.parse(old.payload);
        const main = normalizeOutbox(payload.outboxItem);
        const history = payload.historyOutboxItem ? normalizeOutbox(payload.historyOutboxItem) : null;
        const normalized = { ...payload, outboxItem: main, historyOutboxItem: history };
        for (const row of payload.arr || []) {
          const key = keyFor(payload.store, row);
          if (key != null && snapshotStores.has(payload.store)) {
            set.push(insertSnapshot(payload.store, key, await seal(row)));
            expectedSnapshots.set(`${payload.store}\u0000${String(key)}`, row);
          }
        }
        for (const row of payload.historyItems || []) {
          const key = keyFor('gecmis', row);
          if (key != null) {
            set.push(insertSnapshot('gecmis', key, await seal(row)));
            expectedSnapshots.set(`gecmis\u0000${String(key)}`, row);
          }
        }
        const id = old.id || main.operation_id;
        expectedPayloads.set(id, normalized);
        expectedAcks.set(id, old.history_ack ? 1 : history ? 0 : 1); // eklemede yazılan değer (geçmiş işlemi yoksa 1)
        set.push({
          statement: 'INSERT OR IGNORE INTO pending_operations (id,main_id,history_id,payload,main_ack,history_ack) VALUES (?,?,?,?,?,?)',
          values: [id, old.main_id || main.operation_id, old.history_id || history?.operation_id || null, await seal(normalized), old.main_ack ? 1 : 0, old.history_ack ? 1 : history ? 0 : 1],
        });
        if (!old.main_ack) set.push(insertStandalone(main, await seal(main)));
        if (history && !old.history_ack) set.push(insertStandalone(history, await seal(history)));
      }
      await executeSet(set);
      for (const old of oldRows) {
        const id = old.id || old.main_id;
        const copied = await rows('SELECT id,payload,main_ack,history_ack FROM pending_operations WHERE id=?', [id]);
        if (!copied.length || copied[0].main_ack !== (old.main_ack ? 1 : 0) || copied[0].history_ack !== expectedAcks.get(id)) {
          throw new Error('Eski yerel günlük doğrulanamadı; eski kopya korundu');
        }
        const actualPayload = await unseal(copied[0].payload);
        if (JSON.stringify(actualPayload) !== JSON.stringify(expectedPayloads.get(id))) {
          throw new Error('Eski yerel günlük verisi doğrulanamadı; eski kopya korundu');
        }
      }
      for (const [snapshotKey, expected] of expectedSnapshots) {
        const [store, key] = snapshotKey.split('\u0000');
        const copied = await rows('SELECT payload FROM local_snapshots WHERE store_name=? AND record_key=?', [store, key]);
        if (!copied.length || JSON.stringify(await unseal(copied[0].payload)) !== JSON.stringify(expected)) {
          throw new Error('Eski yerel snapshot doğrulanamadı; eski kopya korundu');
        }
      }
      await run('INSERT OR REPLACE INTO native_migrations (name,row_count,migrated_at) VALUES (?,?,?)', ['legacy-journal-v1', oldRows.length, new Date().toISOString()]);
    } finally {
      if (legacyOpened) {
        await sqlite.close({ database: legacyName });
        await sqlite.closeConnection({ database: legacyName });
      }
    }
  }

  function initialized(store) {
    if (!native()) return Promise.resolve(false);
    return serial(async () => {
      requireReady();
      return (await rows('SELECT initialized FROM snapshot_meta WHERE store_name=?', [store])).length > 0;
    });
  }
  function replaceSnapshot(store, records) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const set = [{ statement: 'DELETE FROM local_snapshots WHERE store_name=?', values: [store] }];
      for (const row of records || []) {
        const key = keyFor(store, row);
        if (key == null) throw new Error(`${store} yerel yedeğinde kayıt anahtarı yok`);
        set.push(insertSnapshot(store, key, await seal(row)));
      }
      set.push({ statement: 'INSERT OR REPLACE INTO snapshot_meta (store_name,initialized) VALUES (?,1)', values: [store] });
      await executeSet(set);
    });
  }
  function putSnapshots(store, records) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const set = [];
      for (const row of records || []) {
        const key = keyFor(store, row);
        if (key == null) throw new Error(`${store} yerel yedeğinde kayıt anahtarı yok`);
        set.push(insertSnapshot(store, key, await seal(row)));
      }
      await executeSet(set);
    });
  }
  function deleteSnapshot(store, key) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await run('DELETE FROM local_snapshots WHERE store_name=? AND record_key=?', [store, String(key)]);
    });
  }
  function deleteSnapshots(store, keys) {
    if (!native() || !snapshotStores.has(store) || !keys?.length) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await executeSet(keys.map(key => ({
        statement: 'DELETE FROM local_snapshots WHERE store_name=? AND record_key=?',
        values: [store, String(key)],
      })));
    });
  }
  function clearSnapshot(store) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await run('DELETE FROM local_snapshots WHERE store_name=?', [store]);
      await run('INSERT OR REPLACE INTO snapshot_meta (store_name,initialized) VALUES (?,1)', [store]);
    });
  }
  function replaceSnapshotByField(store, field, value, records) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const current = await rows('SELECT record_key,payload FROM local_snapshots WHERE store_name=?', [store]);
      const decoded = await Promise.all(current.map(async row => ({ ...row, value: await unseal(row.payload) })));
      const set = decoded.filter(row => row.value?.[field] === value).map(row => ({
        statement: 'DELETE FROM local_snapshots WHERE store_name=? AND record_key=?', values: [store, row.record_key],
      }));
      for (const row of records || []) {
        const key = keyFor(store, row);
        if (key == null) throw new Error(`${store} yerel yedeğinde kayıt anahtarı yok`);
        set.push(insertSnapshot(store, key, await seal(row)));
      }
      set.push({ statement: 'INSERT OR REPLACE INTO snapshot_meta (store_name,initialized) VALUES (?,1)', values: [store] });
      await executeSet(set);
    });
  }
  function replaceSnapshotAndKv(store, records, meta) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const set = [{ statement: 'DELETE FROM local_snapshots WHERE store_name=?', values: [store] }];
      for (const row of records || []) {
        const key = keyFor(store, row);
        if (key == null) throw new Error(`${store} yerel yedeğinde kayıt anahtarı yok`);
        set.push(insertSnapshot(store, key, await seal(row)));
      }
      set.push({ statement: 'INSERT OR REPLACE INTO snapshot_meta (store_name,initialized) VALUES (?,1)', values: [store] });
      for (const [key, value] of Object.entries(meta || {})) set.push(insertSnapshot('kv', key, await seal({ key, value })));
      await executeSet(set);
    });
  }
  function snapshotAll(store) {
    if (!native() || !snapshotStores.has(store)) return Promise.resolve(null);
    return serial(async () => {
      requireReady();
      const isInitialized = (await rows('SELECT initialized FROM snapshot_meta WHERE store_name=?', [store])).length > 0;
      if (!isInitialized) return null;
      return Promise.all((await rows('SELECT payload FROM local_snapshots WHERE store_name=?', [store])).map(row => unseal(row.payload)));
    });
  }

  function record(payload) {
    if (!native()) return Promise.resolve(payload);
    return serial(async () => {
      requireReady();
      const main = normalizeOutbox(payload.outboxItem);
      const history = payload.historyOutboxItem ? normalizeOutbox(payload.historyOutboxItem) : null;
      const normalized = { ...payload, outboxItem: main, historyOutboxItem: history };
      const set = [];
      for (const row of snapshotStores.has(normalized.store) ? normalized.arr || [] : []) {
        const key = keyFor(normalized.store, row);
        if (key != null) set.push(insertSnapshot(normalized.store, key, await seal(row)));
      }
      for (const row of normalized.historyItems || []) {
        const key = keyFor('gecmis', row);
        if (key != null) set.push(insertSnapshot('gecmis', key, await seal(row)));
      }
      set.push({
        statement: 'INSERT OR IGNORE INTO pending_operations (id,main_id,history_id,payload,history_ack) VALUES (?,?,?,?,?)',
        values: [main.operation_id, main.operation_id, history?.operation_id || null, await seal(normalized), history ? 0 : 1],
      });
      set.push(insertStandalone(main, await seal(main)));
      if (history) set.push(insertStandalone(history, await seal(history)));
      await executeSet(set);
      return normalized;
    });
  }
  function updateOutbox(item) {
    if (!native() || !item?.operation_id) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const found = await rows('SELECT id,payload FROM pending_operations WHERE main_id=? OR history_id=?', [item.operation_id, item.operation_id]);
      const set = [{ statement: 'UPDATE standalone_outbox SET payload=? WHERE operation_id=?', values: [await seal(item), item.operation_id] }];
      if (found.length) {
        const payload = await unseal(found[0].payload);
        if (payload.outboxItem?.operation_id === item.operation_id) payload.outboxItem = item;
        if (payload.historyOutboxItem?.operation_id === item.operation_id) payload.historyOutboxItem = item;
        set.push({ statement: 'UPDATE pending_operations SET payload=? WHERE id=?', values: [await seal(payload), found[0].id] });
      }
      await executeSet(set);
    });
  }
  function standaloneAdd(item) {
    if (!native()) return Promise.resolve(normalizeOutbox(item));
    return serial(async () => {
      requireReady();
      const normalized = normalizeOutbox(item);
      await executeSet([insertStandalone(normalized, await seal(normalized))]);
      return normalized;
    });
  }
  function acknowledge(operationId) {
    if (!native() || !operationId) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await executeSet([
        { statement: 'UPDATE pending_operations SET main_ack=CASE WHEN main_id=? THEN 1 ELSE main_ack END, history_ack=CASE WHEN history_id=? THEN 1 ELSE history_ack END WHERE main_id=? OR history_id=?', values: [operationId, operationId, operationId, operationId] },
        { statement: 'UPDATE standalone_outbox SET acknowledged=1 WHERE operation_id=?', values: [operationId] },
      ]);
    });
  }
  function pruneAcknowledged() {
    if (!native()) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await executeSet([
        { statement: 'DELETE FROM standalone_outbox WHERE acknowledged=1', values: [] },
        { statement: 'DELETE FROM pending_operations WHERE main_ack=1 AND history_ack=1', values: [] },
      ]);
    });
  }
  function list() {
    if (!native()) return Promise.resolve([]);
    return serial(async () => {
      requireReady();
      const found = await rows('SELECT payload,main_ack,history_ack FROM pending_operations ORDER BY rowid');
      return Promise.all(found.map(async row => ({ payload: await unseal(row.payload), mainAck: row.main_ack === 1, historyAck: row.history_ack === 1 })));
    });
  }
  function listStandalone() {
    if (!native()) return Promise.resolve([]);
    return serial(async () => {
      requireReady();
      return Promise.all((await rows('SELECT payload FROM standalone_outbox WHERE acknowledged=0 ORDER BY rowid')).map(row => unseal(row.payload)));
    });
  }
  return {
    native, open, initialized, replaceSnapshot, putSnapshots, deleteSnapshot, deleteSnapshots, clearSnapshot,
    replaceSnapshotByField, replaceSnapshotAndKv, snapshotAll, record, updateOutbox,
    standaloneAdd, acknowledge, pruneAcknowledged, list, listStandalone,
  };
})();
