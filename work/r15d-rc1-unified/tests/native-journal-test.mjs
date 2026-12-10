import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';

import { createSqliteMock } from './native-sqlite-mock.mjs';
const source = readFileSync(new URL('../app/native-journal.js', import.meta.url), 'utf8');

function harness({ secureValues = new Map(), seedPending = [], seedStandalone = [], seedSnapshots = [], seedMeta = [], legacyRows = null, sqlSecretStored = false } = {}) {
  const { state, calls, sqlite, secureStorage } = createSqliteMock({ secureValues, seedPending, seedStandalone, seedSnapshots, seedMeta, legacyRows, sqlSecretStored });
  const context = { window: { Capacitor: { isNativePlatform: () => true, Plugins: { CapacitorSQLite: sqlite }, registerPlugin: name => { assert.equal(name, 'SecureStorage'); return secureStorage; } } }, Promise, JSON, Error, Map, Set, TextEncoder, TextDecoder, crypto: webcrypto, btoa, atob, Date };
  const journal = runInNewContext(`${source}\nAVES_NATIVE_JOURNAL`, context);
  return { journal, state, calls, secureValues, secureStorage, context };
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

const koprü = harness({ secureValues });
koprü.context.window.Capacitor.registerPlugin = undefined; // gerçek WebView köprüsü: registerPlugin yok, eklenti Plugins içinde
koprü.context.window.Capacitor.Plugins.SecureStorage = koprü.secureStorage;
await koprü.journal.open();
assert.equal(koprü.secureValues.size, 1, 'anahtar, Plugins.SecureStorage üzerinden de saklanır');

const ios = harness({ secureValues: new Map() });
const iosQuery = ios.context.window.Capacitor.Plugins.CapacitorSQLite.query;
ios.context.window.Capacitor.Plugins.CapacitorSQLite.query = async arg => { const r = await iosQuery(arg); return { values: [{ ios_columns: ['payload'] }, ...r.values] }; };
await ios.journal.open();
assert.equal(await ios.journal.initialized('denetimler'), false, 'iOS sütun bilgisi satırı gerçek kayıt sayılmaz');
await ios.journal.replaceSnapshot('denetimler', [{ id: 'ios-1' }]);
assert.deepEqual(await ios.journal.snapshotAll('denetimler'), [{ id: 'ios-1' }]);

const eskiAck = harness({ secureValues: new Map(), legacyRows: [{ id: 'ack-op', main_id: 'ack-op', history_id: null, payload: JSON.stringify({ store: 'saha', arr: [{ id: 'ack-row', denetim_id: 'd' }], outboxItem: { operation_id: 'ack-op' }, historyItems: [] }), main_ack: 0, history_ack: 0 }] });
await eskiAck.journal.open();
assert.ok(eskiAck.state.migrations.has('legacy-journal-v1'), 'geçmiş işlemi olmayan, history_ack=0 eski satır doğrulamada takılmaz');

const web = runInNewContext(`${source}\nAVES_NATIVE_JOURNAL`, { window: {}, Promise, JSON, Error });
assert.equal(await web.open(), false);
await web.record(payload);
assert.equal((await web.list()).length, 0, 'PWA path remains unchanged');
console.log('Native recovery journal: 24/24 kontrol geçti.');
