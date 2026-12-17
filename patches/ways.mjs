// Which ways of reading change a fractional number, and does the error stay, grow or reach the store? Made-up data.
// Run where one release of @animalabs/chronicle is installed: node ways.mjs VERSION
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const version = process.argv[2];
const { JsStore } = createRequire(import.meta.url)(process.argv[3] ? resolve(process.argv[3]) : '@animalabs/chronicle');
const say = (line) => console.log(`${version}: ${line}`);
let seed = 7;
const random = () => { let r = 0; for (let i = 0; i < 2; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; r = r * 67108864 + (seed >>> 6); } return r / 2 ** 52; };
const COUNT = 2000;
const numbers = Array.from({ length: COUNT }, random);
const root = mkdtempSync(join(tmpdir(), 'ways-'));
const open = (name) => JsStore.openOrCreate({ path: join(root, name) });
const off = (values) => { let n = 0; values.forEach((v, i) => { if (v !== numbers[i]) n++; }); return `${n} of ${values.length} differ`; };
const way = (what, read) => { try { say(`  ${what}: ${off(read())}`); } catch (error) { say(`  ${what}: ${String(error?.message ?? error).split('\n')[0].slice(0, 120)}`); } };
const json = (bytes) => JSON.parse(bytes.toString());
const list = (store, id, opts = { deltaSnapshotEvery: 50, fullSnapshotEvery: 10 }) => store.registerState({ id, strategy: 'append_log', ...opts });

// 1. Ways of reading, after a reopen.
{
  let store = open('ways');
  store.registerState({ id: 'table', strategy: 'snapshot' });
  store.setStateJson('table', numbers);
  list(store, 'plain', { deltaSnapshotEvery: 1_000_000, fullSnapshotEvery: 10 }); // never copied
  list(store, 'copied'); // copied whole on its way
  for (const n of numbers) { store.appendToStateJson('plain', { n }); store.appendToStateJson('copied', { n }); }
  const then = store.currentSequence(), main = store.currentBranch().name;
  store.setStateJson('table', [1]);
  store.appendToStateJson('plain', { n: 1 }); store.appendToStateJson('copied', { n: 1 });
  store.sync(); store.close();
  store = open('ways');
  say('ways of reading, after a reopen');
  way('table at an earlier moment, as JSON', () => store.getStateJsonAt('table', then));
  way('table at an earlier moment, its bytes', () => json(store.getStateAt('table', then)));
  for (const id of ['plain', 'copied']) {
    way(`list (${id}) as JSON`, () => store.getStateJson(id).slice(0, COUNT).map((e) => e.n));
    way(`list (${id}), its bytes`, () => json(store.getState(id)).slice(0, COUNT).map((e) => e.n));
    way(`list (${id}), entry by entry as JSON`, () => numbers.map((_, i) => store.getStateItemJson(id, i).n));
    way(`list (${id}), entry by entry, bytes`, () => numbers.map((_, i) => json(store.getStateItem(id, i)).n));
    way(`list (${id}) at an earlier moment, its bytes`, () => json(store.getStateAt(id, then)).map((e) => e.n));
  }
  way('a branch from an earlier moment, table as JSON', () => { store.createBranchAt('back', main, then); store.switchBranch('back'); return store.getStateJson('table'); });
  way('a branch from an earlier moment, table, its bytes', () => json(store.getState('table')));
  way('a branch from an earlier moment, list (copied), its bytes', () => json(store.getState('copied')).map((e) => e.n));
  store.close();
}

// 2. Ten rounds: reopen, read, change something else, write the whole table again.
{
  let store = open('table-rounds');
  store.registerState({ id: 'table', strategy: 'snapshot' });
  store.setStateJson('table', { turns: 0, numbers });
  store.sync(); store.close();
  let before = numbers; const moved = [], wrong = [], far = [];
  for (let round = 1; round <= 10; round++) {
    store = open('table-rounds');
    const table = store.getStateJson('table');
    moved.push(table.numbers.filter((n, i) => n !== before[i]).length);
    far.push(Math.max(...table.numbers.map((n, i) => Math.abs(n - numbers[i]) / numbers[i])));
    before = table.numbers;
    table.turns = round;
    store.setStateJson('table', table);
    wrong.push(json(store.getState('table')).numbers.filter((n, i) => n !== numbers[i]).length);
    store.sync(); store.close();
  }
  say(`a table read and written whole in each of ten rounds: numbers that moved in the round ${moved.join(', ')}; wrong in the store's own bytes after it ${wrong.join(', ')}; largest error so far ${far.map((x) => x.toExponential(1)).join(', ')}`);
}

// 3. Ten rounds in which the program only appends to a list: does chronicle write the changed number itself?
{
  let store = open('list-rounds');
  list(store, 'list');
  for (const n of numbers) store.appendToStateJson('list', { n });
  const direct = json(store.getState('list')).filter((e, i) => e.n !== numbers[i]).length;
  store.sync(); store.close();
  let before = numbers; const moved = [], far = [];
  for (let round = 1; round <= 10; round++) {
    store = open('list-rounds');
    const now = json(store.getState('list')).slice(0, COUNT).map((e) => e.n);
    moved.push(now.filter((n, i) => n !== before[i]).length);
    far.push(Math.max(...now.map((n, i) => Math.abs(n - numbers[i]) / numbers[i])));
    before = now;
    try { store.compactState?.('list'); } catch { /* not in this release */ }
    for (let i = 0; i < 600; i++) store.appendToStateJson('list', { n: 0.5 });
    store.sync(); store.close();
  }
  say(`a list that only grows: ${direct} of ${COUNT} wrong in the same process; then in ten rounds with a whole copy each, numbers that moved ${moved.join(', ')}; largest error so far ${far.map((x) => x.toExponential(1)).join(', ')}`);
}
