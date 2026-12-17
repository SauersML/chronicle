// How long is the first start on a store with 1,000 finished subagents left over, and the next one? Made-up data.
// Runs inside the built framework (dist/test), on the chronicle it finds there.
import { mkdtempSync, readdirSync, statSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { AgentFramework } from '../src/index.js';
import { RoutedMembrane } from './helpers/dendrite.js';

const TABLES = ['messages', 'context', 'summaries', 'chunks', 'pins', 'locks', 'resolutions', 'receipt', 'queue', 'progress', 'ledger', 'counter', 'binding'];
const dir = mkdtempSync(join(tmpdir(), 'first-start-'));
const ms = (from) => Math.round((performance.now() - from) * 10) / 10;
const kb = (path) => Math.round(statSync(path).size / 1000);
const sizes = (path) => Object.fromEntries(readdirSync(path).filter((name) => statSync(join(path, name)).isFile()).map((name) => [name, kb(join(path, name))]));

for (const jobs of [100, 1000, 3000]) {
  const path = join(dir, `store-${jobs}`);
  let store = JsStore.openOrCreate({ path });
  let from = performance.now();
  for (let job = 0; job < jobs; job++) {
    for (const table of TABLES) {
      const id = `subagent/job-${job}/${table}`;
      store.registerState({ id, strategy: ['messages', 'summaries', 'chunks'].includes(table) ? 'append_log' : 'snapshot' });
      if (table === 'messages') for (let n = 0; n < 20; n++) store.appendToStateJson(id, { n, channel: 'c' + (n % 3), text: 'x'.repeat(500) });
      else if (['context', 'pins', 'counter'].includes(table)) store.setStateJson(id, { job, table });
    }
    store.registerStateFieldIndex(`subagent/job-${job}/messages`, '/n', 'number');
    store.registerStateFieldIndex(`subagent/job-${job}/messages`, '/channel', 'string');
  }
  store.close();
  console.log(`\n${jobs} jobs of ${TABLES.length} tables written in ${ms(from)} ms; files in kB`, sizes(path));

  cpSync(path, path + '-alone', { recursive: true });
  store = JsStore.open({ path: path + '-alone' });
  from = performance.now();
  const names = new Set(store.listStates().map(({ id }) => id.slice(0, id.lastIndexOf('/'))));
  const list = ms(from);
  let slowest = 0;
  from = performance.now();
  for (const name of names) {
    const one = performance.now();
    store.endStates(name);
    slowest = Math.max(slowest, performance.now() - one);
  }
  const all = ms(from);
  from = performance.now();
  store.sync();
  console.log(`  chronicle alone: list ${list} ms, ${names.size} endings ${all} ms, slowest ${slowest.toFixed(1)} ms, sync ${ms(from)} ms`);
  store.close();

  for (const start of ['first', 'second', 'third']) {
    from = performance.now();
    store = JsStore.open({ path });
    const open = ms(from);
    from = performance.now();
    const framework = await AgentFramework.create({
      store, membrane: new RoutedMembrane().asMembrane(), modules: [], syncIntervalMs: 0,
      agents: [{ name: 'mira', model: 'test-model', systemPrompt: 'You are mira.' }],
    });
    const create = ms(from);
    const left = store.listStates().filter(({ id }) => id.startsWith('subagent/')).length;
    await framework.stop();
    store.close();
    console.log(`  ${start} start: open ${open} ms, create ${create} ms, ${left} of the jobs' tables still in the saves; files in kB`, sizes(path));
  }
}
process.exit(0);
