import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { JsStore } from '../index.js';

const dir = mkdtempSync(join(tmpdir(), 'chronicle-list-places-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('A list is copied without its items, and a damaged item takes no other with it', (t) => {
  const path = join(dir, 'store');
  const log = join(path, 'records.log');
  let store = JsStore.openOrCreate({ path });
  t.after(() => store.close());
  const grownBy = (write) => {
    const before = statSync(log).size;
    write();
    return statSync(log).size - before;
  };

  store.registerState({ id: 'notes', strategy: 'list' });
  assert.equal(store.listStates().find(({ id }) => id === 'notes').strategy, 'list');
  const notes = Array.from({ length: 300 }, (_, n) => ({ n, text: `${n} `.repeat(3000) }));
  assert.ok(grownBy(() => store.appendManyToStateJson('notes', notes)) > 3_000_000);
  assert.ok(grownBy(() => store.compactState('notes')) < 10_000);
  notes[7] = { n: 7, text: 'edited' };
  assert.ok(grownBy(() => store.setStateJson('notes', notes)) < 10_000);
  assert.deepEqual(store.getStateJson('notes'), notes);

  store.close();
  store = JsStore.open({ path });
  assert.deepEqual(store.getStateJson('notes'), notes);
  assert.deepEqual(store.getStateItemsJson('notes', [299, 0, 999, 7, 0]), [notes[299], notes[0], null, notes[7], notes[0]]);
  assert.deepEqual(JSON.parse(store.getUndamagedItems('notes').items), notes);
  assert.deepEqual(store.getUndamagedItems('notes').damaged, []);
  assert.equal(store.getUndamagedItems('missing'), null);

  store.close();
  const bytes = readFileSync(log);
  bytes[bytes.indexOf('{"n":20,') + 40] ^= 1;
  writeFileSync(log, bytes);
  store = JsStore.open({ path });
  assert.throws(() => store.getStateJson('notes'), { code: 'ChecksumMismatch', message: /^Item 20 of the list is damaged/ });
  assert.deepEqual(store.getStateItemJson('notes', 21), notes[21]);
  const left = store.getUndamagedItems('notes');
  assert.deepEqual(left.damaged, [20]);
  assert.deepEqual(JSON.parse(left.items), notes.filter(({ n }) => n !== 20));

  store.setStateJson('notes', notes);
  assert.deepEqual(store.getStateJson('notes'), notes);
  assert.deepEqual(store.getUndamagedItems('notes').damaged, []);
});
