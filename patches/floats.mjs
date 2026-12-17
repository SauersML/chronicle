// Do fractional numbers come back from the store as they were written, and what does reading them right cost?
// node floats.mjs NAME [DIR of a chronicle build]   (without DIR: the installed @animalabs/chronicle)
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const require = createRequire(import.meta.url);
const [name, dir] = process.argv.slice(2);
const { JsStore } = require(dir ? resolve(dir) : '@animalabs/chronicle');
let seed = 12345;
const random = () => { let r = 0; for (let i = 0; i < 2; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; r = r * 67108864 + (seed >>> 6); } return r / 2 ** 52; };
const kinds = {
  'between 0 and 1': () => random(),
  'time in ms with a fraction': () => 1.7e12 + random() * 1e11,
  'sum of nine prices': () => { let s = 0; for (let i = 0; i < 9; i++) s += Math.floor(random() * 1000) / 10000; return s; },
  'very small or large': () => (random() - 0.5) * 10 ** Math.floor(random() * 500 - 250),
};
const COUNT = 10_000;
const written = Array.from({ length: COUNT }, (_, i) => ({ kind: Object.keys(kinds)[i % 4], n: Object.values(kinds)[i % 4]() }));
const path = join(mkdtempSync(join(tmpdir(), 'floats-')), 'store');
let store = JsStore.openOrCreate({ path });
store.registerState({ id: 'table', strategy: 'snapshot' });
store.registerState({ id: 'list', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 });
store.setStateJson('table', written);
for (const entry of written) store.appendToStateJson('list', { kind: entry.kind, n: 0 });
written.forEach((entry, i) => store.editStateItem('list', i, Buffer.from(JSON.stringify(entry))));
store.sync(); store.close();
const compare = (read, what) => {
  const off = {};
  let [far, big] = [0, 0];
  read.forEach((entry, i) => { const n = written[i].n; if (typeof entry.n === 'bigint') { big++; entry = { ...entry, n: Number(entry.n) }; } if (!Object.is(entry.n, n)) { off[entry.kind] = (off[entry.kind] ?? 0) + 1; far = Math.max(far, Math.abs(entry.n - n) / Math.abs(n)); } });
  const total = Object.values(off).reduce((a, b) => a + b, 0);
  console.log(`${name}: ${what}: ${total} of ${read.length} differ${total ? `, at most by ${far.toExponential(1)} of the number; ${JSON.stringify(off)}` : ''}${big ? `; ${big} whole numbers came as BigInt` : ''}`);
};
store = JsStore.openOrCreate({ path });
compare(store.getStateJson('table'), 'table after a reopen');
compare(JSON.parse(store.getState('table').toString()), 'table, its bytes read by JavaScript');
compare(store.getStateJson('list'), 'list after a reopen');
compare(JSON.parse(store.getState('list').toString()), 'list, its bytes read by JavaScript');
// One appended entry more makes no new copy; a few hundred do.
for (let i = 0; i < 1200; i++) store.appendToStateJson('list', { kind: 'more', n: 1 });
store.sync(); store.close();
store = JsStore.openOrCreate({ path });
compare(JSON.parse(store.getState('list').toString()).slice(0, COUNT), 'list after new full copies, its bytes read by JavaScript');
const whole = [2 ** 53, 2 ** 60, 2 ** 63, 1e19, 1e21, 1e300, -1e300];
store.setStateJson('table', whole);
console.log(`${name}: whole numbers ${JSON.stringify(whole)} come back as ${store.getStateJson('table').map(String).join(', ')}`);
// Reading time: a list of texts as a conversation has them, and one of numbers alone.
const time = (id, value) => {
  store.registerState({ id, strategy: 'snapshot' });
  store.setStateJson(id, value);
  const bytes = store.getState(id).length;
  const ms = [];
  for (let i = 0; i < 15; i++) { const t = performance.now(); store.getStateJson(id); ms.push(performance.now() - t); }
  ms.sort((a, b) => a - b);
  console.log(`${name}: reading ${id} (${(bytes / 1e6).toFixed(1)} MB): median ${ms[7].toFixed(1)} ms, fastest ${ms[0].toFixed(1)} ms`);
};
time('texts', Array.from({ length: 5000 }, (_, i) => ({ id: `${i}`, role: 'user', tokens: i, at: 1.7e12 + i, cost: random() / 10, text: `entry ${i} `.padEnd(2000, 'lorem ipsum dolor ') })));
time('fractions', Array.from({ length: 200_000 }, () => random()));
time('whole numbers', Array.from({ length: 200_000 }, (_, i) => 1_700_000_000_000 + i));
store.close();
