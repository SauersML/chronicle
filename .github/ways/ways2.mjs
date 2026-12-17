// Bodies as patches in the log: reads from a cold disk, what one damaged record costs, and agents that share a state.
// Branch proto/patches. All made up. For a throwaway Linux runner: it empties the system's disk cache.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, cpSync, mkdtempSync, openSync, readFileSync, readSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { JsStore } from './index.js';
import { pieces } from './count.mjs';
import { life } from './life.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('latin1');
const fresh = (name) => mkdtempSync(join(tmpdir(), `${name}-`));
const said = (error) => String(error?.message ?? error).slice(0, 160);
const attempt = (run) => { try { return run(); } catch (error) { return error; } };

/** Writes one life into a state, other data between the bodies as in a real log, and says where each body lies. */
function write(at, strategy, options, between) {
  const store = JsStore.openOrCreate({ path: at });
  store.registerState({ id: 'body', strategy });
  store.registerState({ id: 'other', strategy: 'snapshot' });
  const turns = [];
  for (const { body } of life(options)) {
    const { sequence } = store.setState('body', body);
    turns.push({ sequence, sha: sha(body), offset: store.stateHeadOffset('body'), size: body.length });
    if (between) store.setState('other', randomBytes(between));
  }
  store.close();
  return turns;
}

console.log('== 1. reads from a cold disk: 600 turns, bodies of 1.5 MB, 1 MB of other data between two turns');
{
  const at = fresh('cold'), turns = write(at, 'patch', { turns: 600 }, 1_000_000);
  const cold = () => { execFileSync('sync'); execFileSync('sudo', ['sh', '-c', 'echo 3 > /proc/sys/vm/drop_caches']); };
  const fromDisk = () => Number(/^read_bytes: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1]);
  cold();
  const store = JsStore.open({ path: at });
  const read = (i, why) => {
    cold();
    const bytes = fromDisk(), began = performance.now(), got = store.getStateAt('body', turns[i].sequence), ms = performance.now() - began;
    assert.equal(sha(got), turns[i].sha);
    const again = performance.now();
    store.getStateAt('body', turns[i].sequence);
    console.log(`  ${why.padEnd(34)} ${ms.toFixed(0).padStart(5)} ms cold (${((fromDisk() - bytes) / 1e6).toFixed(1)} MB from the disk), ${(performance.now() - again).toFixed(0)} ms straight after`);
  };
  read(599, 'newest');
  for (const i of [255, 256, 257, 400]) read(i, `turn ${i} of 600`);
  read(0, 'oldest, 599 newer ones');
  store.close();
}

console.log('\n== 2. one byte damaged in the record of turn 300 of 600, bodies of 0.4 MB');
for (const strategy of ['snapshot', 'patch']) {
  const at = fresh('damage'), turns = write(at, strategy, { turns: 600, full: 400_000, fold: 60_000 }, 1_000), hurt = fresh('hurt');
  cpSync(at, hurt, { recursive: true });
  const log = openSync(join(hurt, 'records.log'), 'r+'), byte = Buffer.alloc(1), where = turns[300].offset + 400;
  readSync(log, byte, 0, 1, where); byte[0] ^= 0xff; writeSync(log, byte, 0, 1, where); closeSync(log);
  const store = attempt(() => JsStore.open({ path: hurt }));
  if (store instanceof Error) { console.log(`  ${strategy}: the store doesn't open: ${said(store)}`); continue; }
  const lost = turns.flatMap((turn, i) => { const got = attempt(() => store.getStateAt('body', turn.sequence)); return got instanceof Error || got === null || sha(got) !== turn.sha ? [[i, got]] : []; });
  const wrong = lost.filter(([, got]) => !(got instanceof Error)).length;
  const before = lost.filter(([i]) => i < 300).length, after = lost.filter(([i]) => i > 300).length;
  console.log(`  ${strategy}: opens; can't be read: ${before} of the 300 before it, itself, ${after} of the 299 after it; ${wrong} read wrongly. ${lost[0] ? said(lost[0][1]) : ''}`);
  const next = attempt(() => { const value = Buffer.from('{"next":true}'); const { sequence } = store.setState('body', value); return store.getStateAt('body', sequence).equals(value); });
  console.log(`    the next body is stored and reads back: ${next instanceof Error ? said(next) : next}`);
  store.close();
}

console.log('\n== 3. one long-lived agent and short-lived ones that take turns (30 turns each, from nothing), same tools for all');
/** `live` agents at a time in turn, the first for good; the others are replaced after 30 turns. */
function* crowd(live, turns) {
  let born = 0;
  const start = (first) => ({ id: born, run: life({ turns: first ? turns : 30, seed: ++born, empty: !first }) });
  const agents = Array.from({ length: live }, (_, i) => start(i === 0));
  for (let i = 0; i < turns; i++) {
    let agent = agents[i % live], turn = agent.run.next();
    if (turn.done) { agent = agents[i % live] = start(false); turn = agent.run.next(); }
    yield { agent: agent.id, ...turn.value };
  }
}
/** Which of `count` states an agent's body goes to: the one it had last, or else the one unused longest. */
function slots(count) {
  const states = Array.from({ length: count }, (_, i) => ({ id: `body-${i}`, agent: undefined, used: -1 }));
  let tick = 0;
  return (agent) => {
    const state = states.find((s) => s.agent === agent) ?? states.reduce((a, b) => (a.used <= b.used ? a : b));
    Object.assign(state, { agent, used: tick++ });
    return state.id;
  };
}
for (const [live, turns] of [[2, 400], [5, 900], [12, 1200]]) {
  const ways = { 'one state for all': slots(1), '8 states, taken in turns': slots(8), 'a state for each agent': (agent) => `body-of-${agent}` };
  const stores = Object.entries(ways).map(([name, choose]) => ({ name, choose, at: fresh('crowd'), known: new Set() }));
  for (const store of stores) store.open = JsStore.openOrCreate({ path: store.at });
  const counted = pieces(8192);
  let news = 0, whole = 0, n = 0, firstLogs, firstPieces;
  const size = (store) => { store.open.sync(); return statSync(join(store.at, 'records.log')).size; };
  for (const { agent, body, fresh: added } of crowd(live, turns)) {
    for (const store of stores) {
      const id = store.choose(agent);
      if (!store.known.has(id)) { store.known.add(id); store.open.registerState({ id, strategy: 'patch' }); }
      store.open.setState(id, body);
    }
    counted.add(body);
    if (n++ === 0) { firstLogs = stores.map(size); firstPieces = { ...counted.sum }; } else { news += added; whole += body.length; }
  }
  const row = (name, bytes, files) => console.log(`    ${name.padEnd(26)}${(bytes / (n - 1) / 1e3).toFixed(1).padStart(8)} kB a turn, ${(bytes / news).toFixed(2).padStart(6)} times the new text, ${files.toFixed(1)} files`);
  console.log(`  ${live} agents at a time, ${turns} turns, bodies of ${(whole / (n - 1) / 1e6).toFixed(2)} MB on average, ${(news / (n - 1) / 1e3).toFixed(1)} kB of new text`);
  row('pieces of today', counted.sum.pieces + counted.sum.list - firstPieces.pieces - firstPieces.list, (counted.sum.files - firstPieces.files) / (n - 1));
  stores.forEach((store, i) => { row(store.name, size(store) - firstLogs[i], 0); store.open.close(); });
}

console.log('\n== 4. what a state that nobody uses any more leaves in state.bin');
{
  const at = fresh('states');
  const sizeWith = (from, to) => {
    const store = JsStore.openOrCreate({ path: at });
    for (let i = from; i < to; i++) { const id = `inference-body/worker-${String(i).padStart(6, '0')}`; store.registerState({ id, strategy: 'patch' }); store.setState(id, Buffer.from('{}')); }
    store.close();
    return statSync(join(at, 'state.bin')).size;
  };
  const few = sizeWith(0, 10);
  console.log(`  ${((sizeWith(10, 510) - few) / 500).toFixed(0)} bytes for each, in every save`);
}
