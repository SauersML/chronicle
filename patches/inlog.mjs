// Do changed numbers stand in the store's own files, and after which operation? And how far off is a changed number? Made-up data.
// Run where one release of @animalabs/chronicle is installed: node inlog.mjs VERSION
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const version = process.argv[2];
const { JsStore } = createRequire(import.meta.url)(process.argv[3] ? resolve(process.argv[3]) : '@animalabs/chronicle');
const say = (line) => console.log(`${version}: ${line}`);
let seed = 11;
const random = () => { let r = 0; for (let i = 0; i < 2; i++) { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; r = r * 67108864 + (seed >>> 6); } return r / 2 ** 52; };
const root = mkdtempSync(join(tmpdir(), 'inlog-'));
const view = new DataView(new ArrayBuffer(16));
const steps = (a, b) => { view.setFloat64(0, Math.abs(a)); view.setFloat64(8, Math.abs(b)); const d = view.getBigInt64(0) - view.getBigInt64(8); return Number(d < 0n ? -d : d); };

// How a number reads once: from a table.
const readOnce = (numbers, name) => { const s = JsStore.openOrCreate({ path: join(root, name) }); s.registerState({ id: 't', strategy: 'snapshot' }); s.setStateJson('t', numbers); const read = s.getStateJson('t').map(Number); s.close(); return read; };

const kinds = {
  'between 0 and 1': random, 'seconds since 1970 with decimals': () => 1.7e9 + random() * 1e8, 'sum of nine prices': () => { let s = 0; for (let i = 0; i < 9; i++) s += Math.floor(random() * 1000) / 10000; return s; },
  'whole number / whole number': () => (1 + Math.floor(random() * 2000)) / (1 + Math.floor(random() * 2000)),
  'any size': () => { for (;;) { view.setUint32(0, Math.floor(random() * 2 ** 32)); view.setUint32(4, Math.floor(random() * 2 ** 32)); const x = view.getFloat64(0); if (Number.isFinite(x) && (Math.abs(x) < 2 ** 53 || Math.abs(x) > 1e21)) return x; } },
};
for (const [kind, make] of Object.entries(kinds)) {
  const numbers = Array.from({ length: 10_000 }, make), count = {};
  readOnce(numbers, `far-${kind.replace(/\W/g, '')}`).forEach((n, i) => { const d = steps(n, numbers[i]); if (d) count[d] = (count[d] ?? 0) + 1; });
  say(`how far off, ${kind}: of 10000, by so many neighbours: ${JSON.stringify(count)}`);
}

const numbers = Array.from({ length: 3000 }, random);
const once = readOnce(numbers, 'once');
// With a build that reads right, none is affected: then every number is looked for, and a wrong text can't be.
const off = numbers.map((_, i) => i).filter((i) => once[i] !== numbers[i]);
const affected = off.length ? off : numbers.map((_, i) => i).slice(0, 300);
const files = (dir) => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((f) => f.isFile()).map((f) => [f.name, readFileSync(join(f.parentPath ?? f.path, f.name), 'latin1')]);
const look = (name, id, what) => {
  const s = files(join(root, name));
  const holds = (value) => s.filter(([, text]) => text.includes(`"${id}":${value}}`)).map(([file]) => file);
  const wrong = off.filter((i) => holds(once[i]).length > 0), right = affected.filter((i) => holds(numbers[i]).length > 0);
  say(`in the files, ${what}: of ${affected.length} numbers${off.length ? ' that read wrong' : ' (none reads wrong)'}, the changed one stands there for ${wrong.length}, the right one for ${right.length}${wrong.length ? `; in ${[...new Set(wrong.flatMap((i) => holds(once[i])))].slice(0, 3).join(', ')}; for example ${numbers[wrong[0]]} also as ${once[wrong[0]]}` : ''}`);
};
const HUGE = 1_000_000;
for (const [id, every, after] of [
  ['a', { deltaSnapshotEvery: HUGE, fullSnapshotEvery: 10 }, 'after appends alone'],
  ['p', { deltaSnapshotEvery: 50, fullSnapshotEvery: HUGE }, 'after appends and partial copies'],
  ['f', { deltaSnapshotEvery: HUGE, fullSnapshotEvery: 10 }, 'after appends and one full copy asked for'],
  ['b', { deltaSnapshotEvery: 50, fullSnapshotEvery: 10 }, 'after appends with the copies a program gets by default (50 and 10)'],
]) {
  const s = JsStore.openOrCreate({ path: join(root, `list-${id}`) });
  s.registerState({ id: 'list', strategy: 'append_log', ...every });
  for (const n of numbers) s.appendToStateJson('list', { [id]: n });
  if (id === 'f') s.compactState('list');
  s.sync(); s.close();
  look(`list-${id}`, id, after);
}
// An edit: does it change its neighbours? Only the copy after it can.
const s = JsStore.openOrCreate({ path: join(root, 'list-e') });
s.registerState({ id: 'list', strategy: 'append_log', deltaSnapshotEvery: HUGE, fullSnapshotEvery: 10 });
for (const n of numbers) s.appendToStateJson('list', { e: n });
for (let i = 0; i < 300; i++) s.editStateItem('list', i * 7, Buffer.from(JSON.stringify({ e: numbers[i * 7] })));
s.getStateJson('list'); s.sync(); s.close();
look('list-e', 'e', 'after appends, edits and a read');
