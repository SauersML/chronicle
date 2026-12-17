import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '../index.js';

test('listStates leaves out what has ended, and gives it when asked, each state once', (t) => {
  const path = join(mkdtempSync(join(tmpdir(), 'chronicle-ended-list-')), 'store');
  let store = JsStore.openOrCreate({ path });
  t.after(() => store.close());
  const job = (ended) => store.listStates(ended)
    .filter((state) => state.id.startsWith('job/'))
    .map((state) => [state.id, state.strategy, state.itemCount])
    .sort();
  for (const n of [1, 2]) {
    store.registerState({ id: `job/${n}/log`, strategy: 'append_log' });
    store.appendToStateJson(`job/${n}/log`, { n: 1 });
    store.appendToStateJson(`job/${n}/log`, { n: 2 });
    store.registerState({ id: `job/${n}/note`, strategy: 'snapshot' });
    store.setStateJson(`job/${n}/note`, { n });
    store.registerState({ id: `job/${n}/unwritten`, strategy: 'snapshot' });
  }
  const all = job();
  assert.equal(all.length, 6);
  assert.deepEqual(job(true), all, 'nothing has ended');

  assert.equal(store.endStates('job/1'), 3);
  const second = all.filter(([id]) => id.startsWith('job/2/'));
  assert.deepEqual(job(), second);
  assert.deepEqual(job(false), second);
  assert.deepEqual(job(true), all);
  store.close();
  store = JsStore.open({ path });
  assert.deepEqual(job(), second);
  assert.deepEqual(job(true), all);

  // A program that starts again gives a state its strategy anew.
  store.updateStateStrategy({ id: 'job/1/note', strategy: 'patch' });
  const now = all.map(([id, strategy, items]) => [id, id === 'job/1/note' ? 'patch' : strategy, items]);
  assert.deepEqual(job(true), now, 'the strategy that holds now, not the one at the end');

  // On another branch the states of job 2 go on, so their ids stay registered.
  store.createBranch('side');
  store.endStates('job/2');
  assert.deepEqual(job(true), now);
  store.appendToStateJson('job/1/log', { n: 3 });
  const longer = now.map(([id, strategy, items]) => [id, strategy, id === 'job/1/log' ? 3 : items]);
  assert.deepEqual(job(true), longer, 'one that a write took up again');
});
