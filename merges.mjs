// node|bun merges.mjs <context-manager dir> <store dir> <MiB>
// Synthetic data only, and a mock model that answers at once, so a tick's time is this process's own.
// 1,000 messages are summarized first. Then the stored summaries are padded to the size asked for, the store is
// opened again, and the ticks that take in 120 more messages are timed: those that compress and those that merge.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , pkg, dir, mib] = process.argv;
const { AutobiographicalStrategy, ContextManager } = await import(pathToFileURL(join(resolve(pkg), 'dist/src/index.js')));
const SUMMARIES = 'default/autobio:summaries';
const CHUNKS = 'default/autobio:chunks';
const words = 'the quick brown fox jumps over a lazy dog while é 漢字 is typed "in quotes"\n';
const membrane = {
  // Answers in a later job, as a real call does.
  complete: () => new Promise((resolve) => setTimeout(resolve, 0)).then(() => ({ content: [{ type: 'text', text: 'A summary of what happened.' }], stopReason: 'end_turn', usage: { inputTokens: 80, outputTokens: 20 } })),
};
const open = async () => {
  const strategy = new AutobiographicalStrategy({
    compressionModel: 'm', hierarchical: true, mergeThreshold: 6, targetChunkTokens: 100, headWindowTokens: 0,
    recentWindowTokens: 0, l1HoldbackChunks: 0, minChunkCharsForLLM: 0, autoTickOnNewMessage: false,
  });
  return { strategy, manager: await ContextManager.open({ path: resolve(dir), strategy, membrane }) };
};
const say = (manager, count) => {
  for (let i = 0; i < count; i++) manager.addMessage(i % 2 ? 'Claude' : 'User', [{ type: 'text', text: `message ${i}: ` + 'a considered sentence about the work. '.repeat(4) }]);
};
const drain = async (manager, tick = () => manager.tick()) => {
  for (let i = 0; i < 5000 && !manager.isReady(); i++) await tick();
  if (!manager.isReady()) throw new Error('the queue did not drain');
};

{
  const { manager } = await open();
  say(manager, 1000);
  await drain(manager);
  const store = manager.getStore();
  const rows = store.getStateJson(SUMMARIES);
  const padding = words.repeat(Math.ceil((Number(mib) * 2 ** 20) / rows.length / Buffer.byteLength(JSON.stringify(words))));
  store.setStateJson(SUMMARIES, rows.map((row) => ({ ...row, padding })));
  manager.sync();
  manager.close();
}

const { strategy, manager } = await open();
const store = manager.getStore();
const slotMiB = Math.round(store.getState(SUMMARIES).length / 2 ** 20);
const rows = strategy.summaries.length;
const reads = { compress: 0, merge: 0, other: 0 };
let during = 0;
const read = store.getStateJson.bind(store);
store.getStateJson = (id) => { if (id === SUMMARIES || id === CHUNKS) during++; return read(id); };
const longest = { compress: 0, merge: 0, other: 0 }, spent = { compress: 0, merge: 0, other: 0 }, count = { compress: 0, merge: 0, other: 0 };
const status = (key) => Math.round(Number(readFileSync('/proc/self/status', 'utf8').match(new RegExp(`${key}:\\s+(\\d+)`))[1]) / 1024);
globalThis.Bun?.gc(true);
writeFileSync('/proc/self/clear_refs', '5'); // the peak counts from here
const startMiB = status('VmRSS');
say(manager, 120);
await drain(manager, async () => {
  const known = strategy.summaries.length;
  during = 0;
  const start = performance.now();
  await manager.tick();
  const ms = performance.now() - start;
  const added = strategy.summaries.slice(known);
  const kind = added.some((row) => row.level > 1) ? 'merge' : added.length ? 'compress' : 'other';
  longest[kind] = Math.max(longest[kind], ms); spent[kind] += ms; count[kind]++; reads[kind] += during;
});
const each = (total, kind) => (count[kind] ? Number((total[kind] / count[kind]).toFixed(1)) : null);
console.log(JSON.stringify({
  engine: globalThis.Bun ? `Bun ${Bun.version}` : `Node ${process.versions.node}`, build: pkg, slotMiB, rows, count,
  mergeMs: each(spent, 'merge'), compressMs: each(spent, 'compress'), otherMs: each(spent, 'other'),
  startMiB, addedPeakMiB: status('VmHWM') - startMiB, longestMergeMs: Math.round(longest.merge), readsPerMerge: each(reads, 'merge'), readsPerCompress: each(reads, 'compress'),
}));
manager.close();
