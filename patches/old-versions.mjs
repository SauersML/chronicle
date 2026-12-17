// What earlier versions make of a store whose merges name no parent on their sources, and what a merge writes and costs.
// Made-up data only. node old-versions.mjs, after npm run build, from the repository's root.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const S = 'default/autobio:summaries';
const root = mkdtempSync(join(tmpdir(), 'cm-old-'));
const here = resolve('.');
const load = (dir) => import(pathToFileURL(join(dir, 'dist/src/index.js')).href);
const chronicle = JSON.parse(execFileSync('node', ['-p', 'JSON.stringify(require("@animalabs/chronicle/package.json").version)'], { cwd: here, encoding: 'utf8' }));
const parentOf = (s) => s.parentId ?? s.mergedInto ?? null;
const size = (path) => statSync(join(path, 'records.log')).size;

async function open(cm, path) {
  const strategy = new cm.AutobiographicalStrategy({ autoTickOnNewMessage: false, speculativeProduction: false });
  const manager = await cm.ContextManager.open({ path, strategy });
  return { strategy, manager, store: manager.getStore() };
}

/** `count` L1s with a text of `bytes` bytes, then merges of four until one is left; returns the ms the merges took. */
async function build(cm, path, count, bytes) {
  const { strategy, manager } = await open(cm, path);
  const ids = Array.from({ length: 2 * count }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
  let n = 0;
  const push = (level, sourceIds, first, last) => {
    const id = `L${level}-${n++}`;
    strategy.pushSummary({ id, level, content: `memory ${id} `.padEnd(bytes, 'lorem ipsum '), tokens: bytes >> 2, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: 0 });
    return strategy.summaries.at(-1);
  };
  let row = [];
  for (let i = 0; i < count; i++) row.push(push(1, ids.slice(2 * i, 2 * i + 2), ids[2 * i], ids[2 * i + 1]));
  manager.sync();
  const [started, before] = [performance.now(), size(path)];
  let merges = 0;
  for (let level = 2; row.length > 1; level++) {
    const next = [];
    for (let i = 0; i < row.length; i += 4) {
      const sources = row.slice(i, i + 4);
      const parent = push(level, sources.map((s) => s.id), sources[0].sourceRange.first, sources.at(-1).sourceRange.last);
      for (const source of sources) strategy.setMergedInto(source, parent.id);
      merges++;
      next.push(parent);
    }
    row = next;
  }
  const ms = performance.now() - started;
  manager.sync();
  const wrote = size(path) - before;
  const expected = Object.fromEntries(strategy.summaries.map((s) => [s.id, parentOf(s)]));
  await manager.close();
  return { ms, merges, wrote, expected };
}

function install(version) {
  const dir = join(root, `v${version}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies: { '@animalabs/context-manager': version, '@animalabs/chronicle': chronicle }, overrides: { '@animalabs/chronicle': '$@animalabs/chronicle' } }));
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'inherit' });
  const target = join(dir, 'node_modules/@animalabs/chronicle');
  // The native module that works on this machine is the one this repository runs with.
  cpSync(join(here, 'node_modules/@animalabs/chronicle'), target, { recursive: true, force: true, dereference: true });
  return join(dir, 'node_modules/@animalabs/context-manager');
}

const now = await load(here);
const real = [console.error, console.warn];
const quiet = async (fn) => { const lines = []; console.error = console.warn = (...a) => lines.push(a.join(' ')); try { return [await fn(), lines]; } finally { [console.error, console.warn] = real; } };
const path = join(root, 'store');
const { expected } = await build(now, path, 64, 2000);
console.log(`chronicle ${chronicle}; ${Object.keys(expected).length} summaries, ${Object.values(expected).filter(Boolean).length} with a parent`);

for (const version of ['0.14.1', '0.15.0', '0.20.1', '0.25.3', '0.28.0', '0.30.1']) {
  try {
    const old = await load(install(version));
    const copy = join(root, `store-${version}`);
    cpSync(path, copy, { recursive: true });
    const before = size(copy);
    const [first, lines] = await quiet(() => open(old, copy));
    const got = Object.fromEntries(first.strategy.summaries.map((s) => [s.id, parentOf(s)]));
    const wrong = Object.keys(expected).filter((id) => got[id] !== expected[id]);
    await first.manager.close();
    const wrote = size(copy) - before;
    const [again] = await quiet(() => open(old, copy));
    await again.manager.close();
    const more = size(copy) - before - wrote;
    const [back, repaired] = await quiet(() => open(now, copy));
    const kept = Object.keys(expected).every((id) => parentOf(back.strategy.summaries.find((s) => s.id === id) ?? {}) === expected[id]);
    await back.manager.close();
    console.log(`${version}: ${wrong.length} of ${Object.keys(expected).length} with another parent; its first open wrote ${wrote} B, its second ${more} B; back in the new version ${kept ? 'all right' : 'WRONG'}` +
      `; ${lines.filter((l) => l.includes('repaired summary state')).length} repair line(s), then ${repaired.filter((l) => l.includes('repaired summary state')).length}`);
  } catch (error) { console.log(`${version}: ${String(error?.message ?? error).split('\n')[0].slice(0, 300)}`); }
}

if (process.env.QUICK) process.exit(0); // what a merge costs is measured already

const last = await load(join(root, 'v0.30.1/node_modules/@animalabs/context-manager')).catch(() => null);
const [COUNT, MERGES, WIDE] = [14_000, 40, 6];
for (const [name, cm] of [['0.30.1', last], ['new', now], ['0.30.1', last], ['new', now]]) {
  if (!cm) { console.log(`${name}: not there`); continue; }
  const began = performance.now();
  const at = join(root, `cost-${name}-${Math.random()}`);
  const { strategy, manager } = await open(cm, at);
  const ids = Array.from({ length: COUNT }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
  const push = (id, level, sourceIds, first, last) => strategy.pushSummary({ id, level, content: `memory ${id} `.padEnd(4000, 'lorem ipsum '), tokens: 1000, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: 0 });
  for (let i = 0; i < COUNT; i++) push(`L1-${i}`, 1, [ids[i]], ids[i], ids[i]);
  console.log(`${name}: built after ${((performance.now() - began) / 1e3).toFixed(0)} s`);
  manager.sync();
  const [before, times] = [size(at), []];
  for (let m = 0; m < MERGES; m++) {
    const sources = strategy.summaries.slice(m * WIDE, (m + 1) * WIDE);
    const started = performance.now();
    push(`L2-${COUNT + m}`, 2, sources.map((s) => s.id), sources[0].sourceRange.first, sources.at(-1).sourceRange.last);
    for (const source of sources) strategy.setMergedInto(source, `L2-${COUNT + m}`);
    times.push(performance.now() - started);
  }
  manager.sync();
  const wrote = size(at) - before;
  await manager.close();
  times.sort((a, b) => a - b);
  console.log(`${name}: one merge of ${WIDE} beside ${COUNT} summaries of 4 kB: median ${times[MERGES / 2].toFixed(1)} ms, slowest ${times.at(-1).toFixed(1)} ms, wrote ${(wrote / MERGES / 1e3).toFixed(1)} kB`);
}
