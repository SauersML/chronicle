import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCode, JsStore } from '../index.js';

test('getStateAtRecord reads the value that a change left, on the branches that see it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'chronicle-state-at-record-'));
  const store = JsStore.openOrCreate({ path: join(dir, 'store') });
  try {
    for (const id of ['body', 'other']) store.registerState({ id, strategy: 'snapshot' });
    const first = store.setState('body', Buffer.from('first'));
    store.createBranch('side');
    const side = store.view('side');
    const second = store.setState('body', Buffer.from('second'));

    assert.deepEqual(store.getStateAtRecord('body', first.id), Buffer.from('first'));
    assert.deepEqual(store.getStateAtRecord('body', second.id), Buffer.from('second'));
    assert.deepEqual(side.getStateAtRecord('body', first.id), Buffer.from('first'));

    const missing = String(BigInt(second.id) + 1n);
    for (const [read, code, message] of [
      [() => side.getStateAtRecord('body', second.id), ErrorCode.InvalidOperation, /'side' doesn't see record/],
      [() => store.getStateAtRecord('other', first.id), ErrorCode.InvalidOperation, /'body', not of 'other'/],
      [() => store.getStateAtRecord('body', missing), ErrorCode.RecordNotFound, new RegExp(`: ${missing}$`)],
      [() => store.getStateAtRecord('body', 'first'), ErrorCode.InvalidOperation, /^Invalid record ID$/],
    ]) assert.throws(read, { code, message });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
