/* Native offline journal. Web/PWA keeps its IndexedDB path unchanged. */
'use strict';
const AVES_NATIVE_JOURNAL = (() => {
  const name = 'aves_saha_journal';
  let sqlite = null;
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
    return result.values;
  };
  async function open() {
    if (!native()) return false;
    sqlite = window.Capacitor.Plugins?.CapacitorSQLite;
    if (!sqlite) throw new Error('Native SQLite eklentisi bulunamadı');
    let openedExisting = false;
    try {
      await sqlite.createConnection({ database: name, encrypted: false, mode: 'no-encryption', version: 1, readonly: false });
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
    );`, transaction: true });
    if (result?.changes?.changes === -1) throw new Error('Native kayıt tablosu oluşturulamadı');
    ready = true;
    return true;
  }
  function record(payload) {
    if (!native()) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const main = payload.outboxItem;
      const history = payload.historyOutboxItem || null;
      await run('INSERT OR IGNORE INTO pending_operations (id,main_id,history_id,payload,history_ack) VALUES (?,?,?,?,?)',
        [main.operation_id, main.operation_id, history?.operation_id || null, JSON.stringify(payload), history ? 0 : 1]);
    });
  }
  function updateOutbox(item) {
    if (!native() || !item?.operation_id) return Promise.resolve();
    return serial(async () => {
      requireReady();
      const found = await rows('SELECT id,payload FROM pending_operations WHERE main_id=? OR history_id=?', [item.operation_id, item.operation_id]);
      if (!found.length) return;
      const payload = JSON.parse(found[0].payload);
      if (payload.outboxItem?.operation_id === item.operation_id) payload.outboxItem = item;
      if (payload.historyOutboxItem?.operation_id === item.operation_id) payload.historyOutboxItem = item;
      await run('UPDATE pending_operations SET payload=? WHERE id=?', [JSON.stringify(payload), found[0].id]);
    });
  }
  function acknowledge(operationId) {
    if (!native() || !operationId) return Promise.resolve();
    return serial(async () => {
      requireReady();
      await run('UPDATE pending_operations SET main_ack=CASE WHEN main_id=? THEN 1 ELSE main_ack END, history_ack=CASE WHEN history_id=? THEN 1 ELSE history_ack END WHERE main_id=? OR history_id=?',
        [operationId, operationId, operationId, operationId]);
      await run('DELETE FROM pending_operations WHERE main_ack=1 AND history_ack=1');
    });
  }
  function list() {
    if (!native()) return Promise.resolve([]);
    return serial(async () => {
      requireReady();
      const found = await rows('SELECT payload,main_ack,history_ack FROM pending_operations WHERE main_ack=0 OR history_ack=0');
      return found.map(row => ({ payload: JSON.parse(row.payload), mainAck: row.main_ack === 1, historyAck: row.history_ack === 1 }));
    });
  }
  return { native, open, record, updateOutbox, acknowledge, list };
})();
