import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../app/native-journal.js', import.meta.url), 'utf8');

function harness({ secureValues = new Map(), seedPending = [], seedStandalone = [], seedSnapshots = [], seedMeta = [], legacyRows = null, sqlSecretStored = false } = {}) {
  const state = {
    pending: new Map(seedPending.map(row => [row.id, { ...row }])),
    standalone: new Map(seedStandalone.map(row => [row.operation_id, { ...row }])), snapshots: new Map(seedSnapshots.map(row => [`${row.store_name}\0${row.record_key}`, { ...row }])),
    meta: new Set(seedMeta), migrations: new Set(),
  };
  const calls = [];
  function apply(statement, values = []) {
    const sql = statement.replace(/\s+/g, ' ').trim();
    if (sql.startsWith('INSERT OR REPLACE INTO local_snapshots')) state.snapshots.set(`${values[0]}\0${values[1]}`, { store_name: values[0], record_key: values[1], payload: values[2] });
    else if (sql.startsWith('INSERT OR REPLACE INTO snapshot_meta')) state.meta.add(values[0]);
    else if (sql.startsWith('INSERT OR REPLACE INTO native_migrations')) state.migrations.add(values[0]);
    else if (sql.startsWith('INSERT OR IGNORE INTO pending_operations')) {
      if (!state.pending.has(values[0])) state.pending.set(values[0], { id: values[0], main_id: values[1], history_id: values[2], payload: values[3], main_ack: values.length > 5 ? values[4] : 0, history_ack: values.length > 5 ? values[5] : values[4] });
    } else if (sql.startsWith('INSERT OR IGNORE INTO standalone_outbox')) {
      if (!state.standalone.has(values[0])) state.standalone.set(values[0], { operation_id: values[0], payload: values[1], acknowledged: 0 });
    } else if (sql.startsWith('DELETE FROM local_snapshots WHERE store_name=? AND record_key=?')) state.snapshots.delete(`${values[0]}\0${values[1]}`);
    else if (sql.startsWith('DELETE FROM local_snapshots WHERE store_name=?')) {
      for (const [key, row] of state.snapshots) if (row.store_name === values[0]) state.snapshots.delete(key);
    } else if (sql.startsWith('UPDATE local_snapshots SET payload=?')) {
      const row = state.snapshots.get(`${values[1]}\0${values[2]}`); if (row) row.payload = values[0];
    } else if (sql.startsWith('UPDATE standalone_outbox SET payload=?')) {
      const row = state.standalone.get(values[1]); if (row) row.payload = values[0];
    } else if (sql.startsWith('UPDATE standalone_outbox SET acknowledged=1')) {
      const row = state.standalone.get(values[0]); if (row) row.acknowledged = 1;
    } else if (sql.startsWith('UPDATE pending_operations SET payload=?')) {
      const row = state.pending.get(values[1]); if (row) row.payload = values[0];
    } else if (sql.startsWith('UPDATE pending_operations SET main_ack=CASE')) {
      for (const row of state.pending.values()) {
        if (row.main_id === values[0]) row.main_ack = 1;
        if (row.history_id === values[1]) row.history_ack = 1;
      }
    } else if (sql.startsWith('DELETE FROM standalone_outbox WHERE acknowledged=1')) {
      for (const [key, row] of state.standalone) if (row.acknowledged) state.standalone.delete(key);
    } else if (sql.startsWith('DELETE FROM pending_operations WHERE main_ack=1')) {
      for (const [key, row] of state.pending) if (row.main_ack && row.history_ack) state.pending.delete(key);
    } else throw new Error(`Unexpected SQL: ${sql}`);
  }
  const sqlite = {
    async createConnection(options) { calls.push(['connection', options]); },
    async open(options) { calls.push(['open', options.database]); },
    async isSecretStored() { return { result: sqlSecretStored }; },
    async isDatabase({ database }) { return { result: database === 'aves_saha_journal' ? legacyRows !== null : sqlSecretStored || state.pending.size > 0 || state.snapshots.size > 0 }; },
    async setEncryptionSecret({ passphrase }) { calls.push(['sql-secret', passphrase]); },
    async isTableExists({ database, table }) { return { result: database === 'aves_saha_journal' && table === 'pending_operations' && legacyRows !== null }; },
    async close({ database }) { calls.push(['close', database]); },
    async closeConnection({ database }) { calls.push(['closeConnection', database]); },
    async execute() { return { changes: { changes: 0 } }; },
    async executeSet({ set }) { for (const item of set) apply(item.statement, item.values || []); return { changes: { changes: set.length } }; },
    async run({ statement, values }) { apply(statement, values); return { changes: { changes: 1 } }; },
    async query({ database, statement, values = [] }) {
      const sql = statement.replace(/\s+/g, ' ').trim();
      if (database === 'aves_saha_journal' && sql.startsWith('SELECT id,main_id,history_id,payload,main_ack,history_ack FROM pending_operations') && legacyRows !== null) return { values: legacyRows };
      if (sql.startsWith('SELECT name,row_count FROM native_migrations')) return { values: state.migrations.has(values[0]) ? [{ name: values[0], row_count: 1 }] : [] };
      if (sql.startsWith('SELECT initialized')) return { values: state.meta.has(values[0]) ? [{ initialized: 1 }] : [] };
      if (sql.startsWith('SELECT record_key,payload FROM local_snapshots')) return { values: [...state.snapshots.values()].filter(row => row.store_name === values[0]).map(row => ({ record_key: row.record_key, payload: row.payload })) };
      if (sql.startsWith('SELECT payload FROM local_snapshots WHERE store_name=?')) return { values: [...state.snapshots.values()].filter(row => row.store_name === values[0]).map(row => ({ payload: row.payload })) };
      if (sql.startsWith('SELECT store_name,record_key,payload FROM local_snapshots')) return { values: [...state.snapshots.values()].map(row => ({ ...row })) };
      if (sql.startsWith('SELECT payload FROM local_snapshots')) return { values: [...state.snapshots.values()].map(row => ({ payload: row.payload })) };
      if (sql.startsWith('SELECT operation_id,payload FROM standalone_outbox WHERE acknowledged=0')) return { values: [...state.standalone.values()].filter(row => !row.acknowledged).map(row => ({ operation_id: row.operation_id, payload: row.payload })) };
      if (sql.startsWith('SELECT payload FROM standalone_outbox WHERE acknowledged=0')) return { values: [...state.standalone.values()].filter(row => !row.acknowledged).map(row => ({ payload: row.payload })) };
      if (sql.startsWith('SELECT operation_id,payload FROM standalone_outbox')) return { values: [...state.standalone.values()].map(row => ({ operation_id: row.operation_id, payload: row.payload })) };
      if (sql.startsWith('SELECT payload FROM standalone_outbox')) return { values: [...state.standalone.values()].map(row => ({ payload: row.payload })) };
      if (sql.startsWith('SELECT id,payload,main_ack,history_ack FROM pending_operations WHERE id=?')) return { values: state.pending.has(values[0]) ? [{ ...state.pending.get(values[0]) }] : [] };
      if (sql.startsWith('SELECT id,payload FROM pending_operations WHERE main_id=? OR history_id=?')) return { values: [...state.pending.values()].filter(row => row.main_id === values[0] || row.history_id === values[1]).map(row => ({ id: row.id, payload: row.payload })) };
      if (sql.startsWith('SELECT id,payload FROM pending_operations')) return { values: [...state.pending.values()].map(row => ({ id: row.id, payload: row.payload })) };
      if (sql.startsWith('SELECT payload,main_ack,history_ack FROM pending_operations')) return { values: [...state.pending.values()].map(row => ({ payload: row.payload, main_ack: row.main_ack, history_ack: row.history_ack })) };
      if (sql.startsWith('SELECT payload FROM pending_operations')) return { values: [...state.pending.values()].map(row => ({ payload: row.payload })) };
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
  const secureStorage = {
    async internalGetItem({ prefixedKey }) { return { data: secureValues.get(prefixedKey) ?? null }; },
    async internalSetItem({ prefixedKey, data }) { secureValues.set(prefixedKey, data); },
  };
  const context = { window: { Capacitor: { isNativePlatform: () => true, Plugins: { CapacitorSQLite: sqlite }, registerPlugin: name => { assert.equal(name, 'SecureStorage'); return secureStorage; } } }, Promise, JSON, Error, Map, Set, TextEncoder, TextDecoder, crypto: webcrypto, btoa, atob, Date };
  const journal = runInNewContext(`${source}\nAVES_NATIVE_JOURNAL`, context);
  return { journal, state, calls, secureValues };
}

const { journal, state, calls, secureValues } = harness();
await journal.open();
assert.equal(secureValues.size, 1, 'a new random key is saved in native secure storage');
assert.equal(calls.find(call => call[0] === 'connection')[1].encrypted, true, 'native SQLite encryption remains enabled');

await journal.replaceSnapshot('denetimler', [{ id: 'den-1', musteri_unvani: 'Örnek firma' }]);
assert.deepEqual(await journal.snapshotAll('denetimler'), [{ id: 'den-1', musteri_unvani: 'Örnek firma' }]);
assert.ok([...state.snapshots.values()].every(row => row.payload.startsWith('aves-json-v1:')), 'snapshot payloads are encrypted');
await journal.replaceSnapshotByField('saha', 'denetim_id', 'den-1', [{ id: 'saha-1', denetim_id: 'den-1' }]);
assert.deepEqual(await journal.snapshotAll('saha'), [{ id: 'saha-1', denetim_id: 'den-1' }]);

const payload = { store: 'saha', arr: [{ id: 'cevap-1', durum: 'Uygun' }], outboxItem: { operation_id: 'op-1', sync_status: 'pending' }, historyItems: [{ id: 'history-1' }], historyOutboxItem: { operation_id: 'op-history' } };
await journal.record(payload);
await journal.record(payload);
assert.equal(state.pending.size, 1, 'repeated journaling is idempotent');
assert.equal((await journal.list()).length, 1);
assert.equal((await journal.listStandalone()).length, 2);
const coldRestart = harness({ secureValues, sqlSecretStored: true, seedPending: [...state.pending.values()], seedStandalone: [...state.standalone.values()], seedSnapshots: [...state.snapshots.values()], seedMeta: [...state.meta] });
await coldRestart.journal.open();
assert.equal((await coldRestart.journal.snapshotAll('saha')).length, 2, 'encrypted snapshots survive a native process restart');
assert.deepEqual((await coldRestart.journal.listStandalone()).map(row => row.operation_id), ['op-1', 'op-history'], 'recovery queue preserves insertion order');
await journal.updateOutbox({ operation_id: 'op-1', seq: 7, sync_status: 'conflict' });
assert.equal((await journal.list())[0].payload.outboxItem.sync_status, 'conflict');
assert.equal((await journal.listStandalone()).find(row => row.operation_id === 'op-1').sync_status, 'conflict');
await journal.acknowledge('op-1');
assert.equal((await journal.listStandalone()).length, 1, 'acked standalone operation is not replayed');
await journal.acknowledge('op-history');
await journal.pruneAcknowledged();
assert.equal((await journal.list()).length, 0, 'journal clears only after both related operations are acknowledged');
assert.equal((await journal.listStandalone()).length, 0);

const legacy = harness({ secureValues, legacyRows: [{ id: 'old-op', main_id: 'old-op', history_id: null, payload: JSON.stringify({ store: 'saha', arr: [{ id: 'old-row', denetim_id: 'den-legacy' }], outboxItem: { operation_id: 'old-op' }, historyItems: [] }), main_ack: 0, history_ack: 1 }] });
await legacy.journal.open();
assert.equal((await legacy.journal.list())[0].payload.outboxItem.operation_id, 'old-op', 'legacy plaintext journal rows migrate without losing pending data');
assert.ok(legacy.state.pending.get('old-op').payload.startsWith('aves-json-v1:'));
assert.ok([...legacy.state.snapshots.values()].some(row => row.record_key === 'old-row'), 'legacy pending row is copied into native snapshot');
assert.ok(legacy.state.migrations.has('legacy-journal-v1'), 'legacy import is marked only after row verification');

const plaintext = harness({ secureValues, sqlSecretStored: true, seedPending: [{ id: 'plain-op', main_id: 'plain-op', history_id: null, payload: JSON.stringify({ store: 'saha', arr: [], outboxItem: { operation_id: 'plain-op' } }), main_ack: 0, history_ack: 1 }] });
await plaintext.journal.open();
assert.ok(plaintext.state.pending.get('plain-op').payload.startsWith('aves-json-v1:'), 'existing plaintext payload is encrypted in place');

const locked = harness({ sqlSecretStored: true, seedPending: [{ id: 'locked-op', main_id: 'locked-op', history_id: null, payload: 'aves-json-v1:existing.ciphertext', main_ack: 0, history_ack: 1 }] });
await assert.rejects(locked.journal.open(), /anahtarı bulunamadı/);
assert.equal(locked.secureValues.size, 0, 'missing key must not be replaced with a new key');

const web = runInNewContext(`${source}\nAVES_NATIVE_JOURNAL`, { window: {}, Promise, JSON, Error });
assert.equal(await web.open(), false);
await web.record(payload);
assert.equal((await web.list()).length, 0, 'PWA path remains unchanged');
console.log('Native recovery journal: 24/24 kontrol geçti.');
