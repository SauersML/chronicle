// How long is the first start on a store with thousands of finished subagents left over, and what does it cost afterwards? Made-up data.
// Runs inside the built framework (dist/test), on the chronicle it finds there. Fails if the endings of 12,000 take five seconds or more.
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { AgentFramework } from '../src/index.js';
import { RoutedMembrane } from './helpers/dendrite.js';

const TABLES = ['messages', 'context', 'summaries', 'chunks', 'pins', 'locks', 'resolutions', 'receipt', 'queue', 'progress', 'ledger', 'counter', 'binding'];
const LOGS = ['messages', 'summaries', 'chunks'];
const dir = mkdtempSync(join(tmpdir(), 'first-start-'));
const ms = (from) => Math.round((performance.now() - from) * 10) / 10;
const sizes = (path) => ['state.bin', 'state-indexes.bin', 'state.journal', 'records.log'].map((name) => {
  try { return `${name} ${Math.round(statSync(join(path, name)).size / 1000)} kB`; } catch { return `no ${name}`; }
}).join(', ');
const began = performance.now();
let red = false;

function work(store, name, field) {
  for (const table of TABLES) {
    const id = `${name}/${table}`;
    store.registerState({ id, strategy: LOGS.includes(table) ? 'append_log' : 'snapshot' });
    if (table === 'messages') for (let n = 0; n < 20; n++) store.appendToStateJson(id, { n, channel: 'c' + (n % 3), text: 'x'.repeat(500) });
    else if (['context', 'pins', 'counter'].includes(table)) store.setStateJson(id, { name, table });
  }
  if (field) fields(store, name);
}
function fields(store, name) {
  store.registerStateFieldIndex(`${name}/messages`, '/n', 'number');
  store.registerStateFieldIndex(`${name}/messages`, '/channel', 'string');
}

for (const jobs of [1000, 3000, 12000, 30000]) {
  if (performance.now() - began > 11 * 60_000) { console.log(`\n${jobs} jobs: no time left`); continue; }
  const path = join(dir, `store-${jobs}`);
  let store = JsStore.openOrCreate({ path });
  let from = performance.now();
  // One ending first: from then on a registration no longer writes state.bin whole, which makes this quick enough.
  store.registerState({ id: 'before/one', strategy: 'snapshot' });
  store.endStates('before');
  for (let job = 0; job < jobs; job++) work(store, `subagent/job-${job}`, false);
  for (let job = 0; job < jobs; job++) fields(store, `subagent/job-${job}`);
  store.close();
  console.log(`\n${jobs} jobs of ${TABLES.length} tables written in ${Math.round(ms(from) / 1000)} s; ${sizes(path)}`);

  for (const start of ['first', 'second']) {
    from = performance.now();
    store = JsStore.open({ path });
    const open = ms(from);
    let endings = 0, count = 0, slowest = 0;
    if (start === 'first') {
      const end = store.endStates.bind(store);
      store.endStates = (name) => {
        const one = performance.now();
        const ended = end(name);
        const took = performance.now() - one;
        endings += took; count++; slowest = Math.max(slowest, took);
        return ended;
      };
    }
    from = performance.now();
    const framework = await AgentFramework.create({
      store, membrane: new RoutedMembrane().asMembrane(), modules: [], syncIntervalMs: 0,
      agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.' }],
    });
    const create = ms(from);
    const left = store.listStates().filter(({ id }) => id.startsWith('subagent/')).length;
    await framework.stop();
    store.close();
    console.log(`  ${start} start: open ${open} ms, create ${create} ms` + (count ? `, of it ${count} endings ${Math.round(endings)} ms, slowest ${slowest.toFixed(1)} ms` : '') +
      `; ${left} of the jobs' tables still in the saves; ${sizes(path)}`);
    if (left) red = true;
    if (jobs === 12000 && endings >= 5000) red = true;
  }

  store = JsStore.open({ path });
  from = performance.now();
  const live = store.listStates().length;
  const short = ms(from);
  let all = 0;
  const times = [1, 2].map(() => { from = performance.now(); all = store.listStates(true).length; return ms(from); });
  console.log(`  listStates ${live} rows ${short} ms, listStates(true) ${all} rows ${times[0]} ms, called again ${times[1]} ms`);
  from = performance.now();
  for (let n = 0; n < 100; n++) { work(store, `subagent/later-${n}`, true); store.endStates(`subagent/later-${n}`); }
  console.log(`  100 more jobs written and ended: ${ms(from)} ms`);
  store.close();
}
console.log(red ? 'RED: too slow, or tables left in the saves' : 'the first start is GREEN');
process.exit(red ? 1 : 0);
