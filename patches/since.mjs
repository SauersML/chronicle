// Since which release? Run where one release of @animalabs/chronicle is installed: node since.mjs VERSION
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const version = process.argv[2];
try {
  const { JsStore } = createRequire(import.meta.url)('@animalabs/chronicle');
  const path = join(mkdtempSync(join(tmpdir(), 'since-')), 'store');
  let seed = 7;
  const random = () => { let r = 0; for (let i = 0; i < 2; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; r = r * 67108864 + (seed >>> 6); } return r / 2 ** 52; };
  const written = Array.from({ length: 10_000 }, random);
  const open = () => (JsStore.openOrCreate ? JsStore.openOrCreate({ path }) : JsStore.create({ path }));
  let store = open();
  store.registerState({ id: 'table', strategy: 'snapshot' });
  store.registerState({ id: 'list', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 });
  store.setStateJson('table', written);
  for (const n of written.slice(0, 2000)) store.appendToStateJson('list', { n });
  store.sync(); store.close?.();
  store = JsStore.open ? JsStore.open({ path }) : open();
  const table = store.getStateJson('table').filter((n, i) => n !== written[i]).length;
  const list = store.getStateJson('list').filter((e, i) => e.n !== written[i]).length;
  const disk = JSON.parse(store.getState('list').toString()).filter((e, i) => e.n !== written[i]).length;
  console.log(`chronicle ${version}: ${table} of 10000 in a table and ${list} of 2000 in a list come back different (list's own bytes: ${disk})`);
} catch (error) { console.log(`chronicle ${version}: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`); }
