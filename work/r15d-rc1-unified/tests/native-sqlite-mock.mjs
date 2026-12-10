// Native SQLite eklentisinin bellekteki sahtesi (native-journal-test.mjs ve native-yeniden-aciliş testi paylaşır).
import { webcrypto } from 'node:crypto';

export function createSqliteMock({ secureValues = new Map(), seedPending = [], seedStandalone = [], seedSnapshots = [], seedMeta = [], legacyRows = null, sqlSecretStored = false } = {}) {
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
  return { state, calls, sqlite, secureStorage, secureValues };
}
