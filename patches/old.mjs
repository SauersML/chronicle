// A list whose copies the released chronicle has already changed, then opened by another build. Made-up data.
// node old.mjs write NAME STORE [DIR]   |   node old.mjs more NAME STORE [DIR]
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const [what, name, path, dir] = process.argv.slice(2);
const { JsStore } = createRequire(import.meta.url)(dir ? resolve(dir) : '@animalabs/chronicle');
let seed = 23;
const random = () => { let r = 0; for (let i = 0; i < 2; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; r = r * 67108864 + (seed >>> 6); } return r / 2 ** 52; };
const COUNT = 10_000, numbers = Array.from({ length: COUNT }, random), later = Array.from({ length: 12_000 }, random);
const wrong = (bytes, expected, from = 0) => { const list = JSON.parse(bytes.toString()); return `${expected.filter((n, i) => list[from + i].n !== n).length} of ${expected.length}`; };
const store = JsStore.openOrCreate({ path });
if (what === 'write') {
  store.registerState({ id: 'list', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 });
  const seqs = [];
  for (const n of numbers) { store.appendToStateJson('list', { n }); if (seqs.length < 40) seqs.push(store.currentSequence()); }
  console.log(`${name} wrote the list: ${wrong(store.getState('list'), numbers)} wrong`);
} else {
  console.log(`${name} opens it: ${wrong(store.getState('list'), numbers)} of the old ones wrong`);
  const stats = () => store.getStateLen('list');
  for (const n of later) store.appendToStateJson('list', { n }); // more than the list holds, so a full copy falls due
  store.compactState('list');
  store.sync();
  console.log(`${name} after ${later.length} more and new full copies (${stats()} entries): old ones ${wrong(store.getState('list'), numbers)} wrong, new ones ${wrong(store.getState('list'), later, COUNT)} wrong`);
}
store.sync(); store.close();
