import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const records = new Map();
const calls = [];
const sqlite = {
  async createConnection(options) { calls.push(['connection', options.database]); },
  async open(options) { calls.push(['open', options.database]); },
  async execute() { return { changes: { changes: 0 } }; },
  async run({ statement, values }) {
    if (statement.startsWith('INSERT OR IGNORE')) {
      if (!records.has(values[0])) records.set(values[0], { id: values[0], main_id: values[1], history_id: values[2], payload: values[3], main_ack: 0, history_ack: values[4] });
    } else if (statement.startsWith('UPDATE pending_operations SET payload')) {
      records.get(values[1]).payload = values[0];
    } else if (statement.startsWith('UPDATE pending_operations SET main_ack')) {
      for (const row of records.values()) {
        if (row.main_id === values[0]) row.main_ack = 1;
        if (row.history_id === values[1]) row.history_ack = 1;
      }
    } else if (statement.startsWith('DELETE FROM pending_operations')) {
      for (const [key, row] of records) if (row.main_ack && row.history_ack) records.delete(key);
    } else throw new Error(`Unexpected SQL: ${statement}`);
    return { changes: { changes: 1 } };
  },
  async query({ statement, values = [] }) {
    let found = [...records.values()];
    if (statement.includes('WHERE main_id=? OR history_id=?')) found = found.filter(row => row.main_id === values[0] || row.history_id === values[1]);
    if (statement.includes('WHERE main_ack=0 OR history_ack=0')) found = found.filter(row => !row.main_ack || !row.history_ack);
    return { values: found.map(row => ({ ...row })) };
  },
};
const source = readFileSync(new URL('../app/native-journal.js', import.meta.url), 'utf8');
const journal = runInNewContext(`${source}
AVES_NATIVE_JOURNAL`, { window: { Capacitor: { isNativePlatform: () => true, Plugins: { CapacitorSQLite: sqlite } } }, Promise, JSON, Error });
await journal.open();
const payload = { store: 'saha', arr: [{ id: 'cevap-1', durum: 'Uygun' }], outboxItem: { operation_id: 'op-1', sync_status: 'pending' }, historyItems: [{ id: 'history-1' }], historyOutboxItem: { operation_id: 'op-history' } };
await journal.record(payload);
await journal.record(payload);
assert.equal(records.size, 1, 'repeated migration must be idempotent');
assert.equal((await journal.list()).length, 1);
await journal.updateOutbox({ operation_id: 'op-1', seq: 7, sync_status: 'conflict' });
assert.equal((await journal.list())[0].payload.outboxItem.sync_status, 'conflict');
await journal.acknowledge('op-1');
assert.equal((await journal.list())[0].mainAck, true);
await journal.acknowledge('op-history');
assert.equal((await journal.list()).length, 0, 'journal only clears after both operations are acknowledged');
assert.equal(calls.length, 2);
const web = runInNewContext(`${source}
AVES_NATIVE_JOURNAL`, { window: {}, Promise, JSON, Error });
assert.equal(await web.open(), false);
await web.record(payload);
assert.equal((await web.list()).length, 0);
console.log('Native journal: 8/8 kontrol geçti.');
