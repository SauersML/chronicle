// Not for the pull request. A made-up store in the shape of a long-lived agent's, written, compacted and read by one chronicle release (CHRONICLE_MODULE).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const tools = dirname(fileURLToPath(import.meta.url));
const MODULE = resolve(process.env.CHRONICLE_MODULE);
const { JsStore } = createRequire(import.meta.url)(MODULE);
const path = join(mkdtempSync(join(tmpdir(), 'shape-')), 'store');
const SUMMARIES = 'agents/a/autobio:summaries', CHUNKS = 'agents/a/autobio:chunks';
const LISTS = ['--state', 'receipt', '--list', '*autobio:summaries', '--list', '*autobio:chunks'];
const store = JsStore.create({ path });
for (const id of ['messages', SUMMARIES, CHUNKS]) store.registerState({ id, strategy: 'append_log' });
store.registerState({ id: 'receipt', strategy: 'snapshot' });
let n = 0;
const row = (size) => ({ id: `r${n++}`, text: 'made up '.repeat(size / 8) });
const life = (on, turns, { whole = 0 } = {}) => {
  for (let t = 0; t < turns; t++) {
    for (let k = 0; k < 3; k++) on.appendToStateJson('messages', row(400));
    on.setStateJson('receipt', { n: n++, text: 'z'.repeat(5000) });
    on.appendToStateJson(CHUNKS, row(100));
    if (t % 3 === 0) on.appendToStateJson(SUMMARIES, row(900));
    if (t % 5 === 0) on.editStateItem(SUMMARIES, 0, Buffer.from(JSON.stringify(row(900))));
    if (t < whole) {
      on.setStateJson(SUMMARIES, on.getStateJson(SUMMARIES).slice(0, -1));
      for (let k = 0; k < 10; k++) on.setStateJson(CHUNKS, on.getStateJson(CHUNKS).slice(-40));
    }
  }
};
life(store, 1200);
let from = 'main';
for (let b = 1; b <= 5; b++) {
  store.createBranch(`b${b}`, from);
  store.switchBranch(`b${b}`);
  life(store, 60, { whole: 24 });
  if (b % 2) from = `b${b}`;
}
store.sync();
store.close();

const digest = (at) => {
  const run = spawnSync(process.execPath, [join(tools, 'state-digests.mjs'), at, ...LISTS], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, CHRONICLE_MODULE: MODULE } });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
};
const twin = `${path}-twin`;
const before = digest(path);
cpSync(path, twin, { recursive: true });
const size = statSync(join(path, 'records.log')).size;
const started = Date.now();
const run = spawnSync('python3', [join(tools, 'compact-set-states.py'), path, ...LISTS, '--apply'], { encoding: 'utf8' });
console.log(run.stdout + run.stderr);
assert.equal(run.status, 0);
const after = statSync(join(path, 'records.log')).size;
assert.equal(digest(path), before, 'the store should read the same');
const more = n;
for (const at of [path, twin]) {
  n = more;
  const later = JsStore.open({ path: at });
  for (const { name } of later.listBranches().sort((a, b) => (a.name < b.name ? -1 : 1))) {
    later.switchBranch(name);
    life(later, 450, { whole: 3 });
  }
  later.close();
}
assert.equal(digest(path), digest(twin), 'the store should live on as its twin');
console.log(`ok: ${createRequire(import.meta.url)(join(MODULE, 'package.json')).version}: ${(size / 1e6).toFixed(1)} -> ${(after / 1e6).toFixed(1)} MB in ${Date.now() - started} ms, six branches read the same, and live on as the twin does`);
