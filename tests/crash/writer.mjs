// Applies a run's operations to one store and writes a line before and after each: node writer.mjs <config.json>.
// It picks up where the acknowledgement file stops, so a killed run goes on after a reopen.
import { closeSync, openSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { apply, canonical, choose, difference, expected, load, observed, run, wide, apart, crowdId, crowdOwn } from './model.mjs';
import { replay } from './acks.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const JsStore = load(config.module);
const acks = openSync(config.acks, 'a');
const say = line => writeSync(acks, `${JSON.stringify(line)}\n`);
const ballast = config.full && join(config.full.dir, 'ballast');

function fill() {
  const file = openSync(ballast, 'w');
  for (const size of [1 << 20, 1 << 16, 4096, 1]) {
    try { for (;;) writeSync(file, Buffer.alloc(size, 1)); } catch (error) { if (error.code !== 'ENOSPC') throw error; }
  }
  closeSync(file);
  // Room for a few pages makes a write stop part way instead of at its start.
  truncateSync(ballast, Math.max(0, statSync(ballast).size - config.full.leave));
}

let { model, next } = replay(config);
const store = config.create ? JsStore.create({ path: config.store }) : JsStore.open({ path: config.store });
// A large store has state files and a log past the sizes at which a build may save them differently. It is made in two
// sessions: the second adds `tail` records, so few that a build that indexes the log in parts leaves them for the run.
if (config.large && config.create) {
  const pad = 'x'.repeat(config.pad);
  for (let f = 0; f < config.filler; f++) {
    store.appendJson('filler', { f, pad });
    // Node frees the record that each call returns only between turns of its event loop.
    if (f % 500 === 0) await new Promise(setImmediate);
  }
  let crowd = 0;
  if (config.crowd) {
    const { states, bytes } = config.crowd;
    for (let k = 0; k < states; k++) { store.registerState({ id: crowdId(k), strategy: 'snapshot' }); store.setStateJson(crowdId(k), { k, n: -1 }); }
    for (; statSync(join(config.store, 'state.bin')).size < bytes; crowd++) {
      store.createBranch(`crowd-${crowd}`, 'main');
      for (const k of crowdOwn(crowd, states)) store.view(`crowd-${crowd}`).setStateJson(crowdId(k), { k, b: crowd });
      await new Promise(setImmediate);
    }
  }
  store.registerState({ id: 'heavy', strategy: 'append_log', deltaSnapshotEvery: 1000, fullSnapshotEvery: 1000 });
  store.setStateJson('heavy', Array.from({ length: config.heavy }, (_, n) => ({ n: -1, at: n * 7919 % config.heavy, s: wide(n) })));
  store.registerStateFieldIndex('heavy', '/at', 'number');
  store.registerStateFieldIndex('heavy', '/s', 'string');
  store.registerState({ id: 'busy', strategy: 'append_log', deltaSnapshotEvery: 100, fullSnapshotEvery: 10 });
  store.registerStateFieldIndex('busy', '/k', 'string');
  store.sync();
  say({ made: store.currentSequence(), crowd });
} else if (config.stage === 'tail') {
  for (let f = config.filler - config.tail; f < config.filler; f++) store.appendJson('filler', { f });
  store.sync();
} else if (config.create && config.heavy) {
  if (config.spread) {
    store.registerState({ id: 'spread', strategy: 'append_log', deltaSnapshotEvery: 1_000_000, fullSnapshotEvery: 1000 });
    const between = 'x'.repeat(17_000);
    for (let n = 0; n < config.spread; n++) { store.appendToStateJson('spread', apart(n)); store.appendJson('between', { between }); }
  }
  for (let f = 0; f < config.filler - config.tail; f++) store.appendJson('filler', { f });
  store.registerState({ id: 'heavy', strategy: 'append_log', deltaSnapshotEvery: 1000, fullSnapshotEvery: 1000 });
  store.setStateJson('heavy', Array.from({ length: config.heavy }, (_, n) => ({ n: -1, at: n * 7919 % config.heavy })));
  store.registerStateFieldIndex('heavy', '/at', 'number');
  store.sync();
}
const saved = (name = 'state.bin') => { try { const { ino, mtimeMs } = statSync(join(config.store, name)); return `${ino}/${mtimeMs}`; } catch { return null; } };
const size = name => { try { return statSync(join(config.store, name)).size; } catch { return null; } };
if (config.stage) say({ made: store.currentSequence() });
say({ opened: true, idx: size('records.idx') });
for (; next < config.until; next++) {
  if (config.full?.from === next) fill();
  if (config.full?.to === next) rmSync(ballast);
  const op = choose(config, next, model);
  say({ i: next, begin: op.kind });
  if (config.dieBefore === next) process.kill(process.pid, 'SIGKILL');
  if (config.mark?.at === next) writeFileSync(config.mark.file, '');
  try {
    const result = run(store, model, op);
    if (config.dieUnsaid === next) process.kill(process.pid, 'SIGKILL');
    say({ i: next, ok: { ...result, log: size('records.log'), idx: size('records.idx'), ...((op.kind === 'sync' || config.burst) && { state: saved() }) } });
    if (config.copies?.[next]) {
      const { status, stderr } = spawnSync('cp', [...(process.platform === 'darwin' ? ['-c', '-R'] : ['-a', '--reflink=always']), config.store, config.copies[next]], { encoding: 'utf8' });
      if (status) throw new Error(stderr);
    }
    if (config.dieAfter === next) process.kill(process.pid, 'SIGKILL');
    model = apply(model, op, result);
    if (config.look && next % config.look === 0) {
      const wrong = difference(expected(model), observed(store, { ...config, kinds: config.kinds.filter(kind => kind !== 'index') }).shows);
      if (wrong) say({ i: next, live: `after ${op.kind}, ${wrong}` });
    }
  } catch (error) {
    if (!config.full) throw error;
    say({ i: next, failed: `${op.kind}: ${error.code ?? ''} ${error.message}`.slice(0, 200) });
    if (config.full.dieAtFailure) process.kill(process.pid, 'SIGKILL');
    // A call that failed must have changed nothing that the open store shows.
    const live = observed(store, { ...config, kinds: config.kinds.filter(kind => kind !== 'index') }).shows;
    const wrong = difference(expected(model), live);
    if (wrong && op.checkpoint && !difference(expected(apply(model, op, {})), live)) {
      say({ i: next, despite: op.kind, ok: {} });
      model = apply(model, op, {});
      continue;
    }
    if (wrong) say({ i: next, live: `after a failed ${op.kind}, ${wrong}` });
  }
}
if (config.hold) {
  say({ holding: true });
  await new Promise(resolve => process.stdin.once('data', resolve));
}
if (config.close !== false) store.close();
say({ closed: config.close !== false });
if (config.close === false) process.kill(process.pid, 'SIGKILL');
process.exit(0);
