// How much the log grows with the days, with and without the parent's name on each source. Made-up data, round numbers.
// node days.mjs NAME DIR   (DIR: a built context-manager)
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [name, dir] = process.argv.slice(2);
const cm = await import(pathToFileURL(join(resolve(dir), 'dist/src/index.js')).href);
const [START, DAYS, NEW, WIDE, BYTES] = [20_000, 60, 300, 6, 4000];
const path = join(mkdtempSync(join(tmpdir(), 'days-')), 'store');
const strategy = new cm.AutobiographicalStrategy({ autoTickOnNewMessage: false, speculativeProduction: false });
const manager = await cm.ContextManager.open({ path, strategy });
const store = manager.getStore();
const SLOT = 'default/autobio:summaries';
const size = () => { store.sync(); return statSync(join(path, 'records.log')).size; };
const ids = Array.from({ length: START }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
let n = 0;
const push = (level, sourceIds, first, last) => {
  const id = `L${level}-${n++}`;
  strategy.pushSummary({ id, level, content: `memory ${id} `.padEnd(BYTES, 'lorem ipsum '), tokens: BYTES >> 2, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: 0 });
  return id;
};
const waiting = [];
for (let i = 0; i < START; i++) waiting.push(push(1, [ids[i]], ids[i], ids[i]));
const begun = size();
let [ms, merges] = [0, 0];
const marks = [];
for (let day = 1; day <= DAYS; day++) {
  for (let i = 0; i < NEW; i++) {
    const id = manager.addMessage('user', [{ type: 'text', text: `day ${day}, message ${i}` }]);
    waiting.push(push(1, [id], id, id));
  }
  for (let i = 0; i < NEW / WIDE; i++) {
    const wanted = new Set(waiting.splice(0, WIDE));
    const sources = strategy.summaries.filter((s) => wanted.has(s.id));
    const started = performance.now();
    const parent = push(2, sources.map((s) => s.id), sources[0].sourceRange.first, sources.at(-1).sourceRange.last);
    for (const source of sources) strategy.setMergedInto(source, parent);
    ms += performance.now() - started; merges++;
  }
  if (day % 10 === 0) marks.push(`${day} days ${((size() - begun) / 1e6).toFixed(1)} MB`);
}
const chain = store.getChainStats?.(SLOT) ?? null;
console.log(`${name}: ${START} summaries of ${BYTES / 1000} kB, then each day ${NEW} new ones and ${NEW} merged by sixes: log grew by ${marks.join(', ')}; ${(ms / merges).toFixed(2)} ms a merge`);
console.log(`${name}: per merged summary and day ${((size() - begun) / DAYS / NEW / 1000).toFixed(2)} kB${chain ? `; ${JSON.stringify(chain)}` : ''}`);
const parents = strategy.summaries.filter((s) => s.level === 1 && s.mergedInto).length;
await manager.close();
const again = new cm.AutobiographicalStrategy({ autoTickOnNewMessage: false, speculativeProduction: false });
const started = performance.now();
const reopened = await cm.ContextManager.open({ path, strategy: again });
console.log(`${name}: reopened in ${((performance.now() - started) / 1000).toFixed(1)} s; ${again.summaries.filter((s) => s.level === 1 && s.mergedInto).length} of ${parents} parents are there`);
await reopened.close();
