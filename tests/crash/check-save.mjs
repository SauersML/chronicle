// Opens one image of a power cut and prints what it shows as JSON: node check-save.mjs <config.json>. The store must
// show one moment from `from` (the last operation that the image holds whole) to `to`. It then works on, is closed and
// opened again, and must show that too.
import { readFileSync } from 'node:fs';
import { apply, burstFaults, choose, crowdFaults, difference, expected, fillerFaults, load, observed, rebuilt, run } from './model.mjs';
import { replay } from './acks.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { models, skipped } = replay(config, { steps: true });
const JsStore = load(config.module);
const said = {};
const told = error => `${error.code ?? ''} ${error.message}`.slice(0, 240);

function look(store, moments) {
  const { shows, heads } = observed(store, config);
  let why = null;
  const at = moments.find(model => {
    const wrong = difference(expected(model), shows) ?? crowdFaults(store, config, model, skipped);
    why ??= wrong;
    return !wrong;
  });
  if (!at) return { wrong: `it shows no moment that it may show; the latest differs by ${why}` };
  // A call can write its change and then a snapshot of the list, each with a sequence of its own. If neither was synced, a power
  // cut can take the snapshot alone: the change is there, and the branch ends one record earlier.
  const k = models.indexOf(at);
  const least = (name, head) => { const was = k > config.from ? models[k - 1]?.branches[name]?.head : undefined; return was === undefined || was >= head ? head : was + 1; };
  const low = Object.entries(at.branches).find(([name, { head }]) => !(heads[name] >= least(name, head)));
  if (low) return { wrong: `branch ${low[0]} went back from sequence ${low[1].head} to ${heads[low[0]]}` };
  const torn = Object.entries(at.branches).find(([name, { head }]) => heads[name] < head);
  if (torn) said.torn = `a snapshot after call ${k} is gone, the call is there`;
  const wrong = burstFaults(store, config, at) ?? fillerFaults(store, config);
  return wrong ? { wrong } : { at };
}

const start = Date.now();
let store;
try { store = JsStore.open({ path: config.copy }); } catch (error) { said.refused = told(error); }
said.openMs = Date.now() - start;
if (store) {
  try {
    const { at, wrong } = look(store, models.slice(config.from, config.to + 1).reverse());
    said.wrong = wrong;
    if (rebuilt.size) said.rebuilt = [...rebuilt];
    if (at) {
      said.shows = models.indexOf(at);
      let model = at;
      for (let i = said.shows + 1; i <= said.shows + 25; i++) {
        const op = choose(config, i, model);
        model = apply(model, op, run(store, model, op));
      }
      store.sync();
      store.close();
      store = JsStore.open({ path: config.copy });
      rebuilt.clear();
      const later = look(store, [model]).wrong ?? (rebuilt.size ? `the indexes ${[...rebuilt]} are gone after a clean close` : null);
      if (later) said.later = later;
      for (const [n, turn] of (later ? [] : config.turns ?? []).entries()) {
        store.close();
        store = load(turn).open({ path: config.copy });
        const wrong = look(store, [model]).wrong;
        if (wrong) { said.later = `turn ${n + 1}: ${wrong}`; break; }
        const from = said.shows + 26 + n * 5;
        for (let i = from; i < from + 5; i++) { const op = choose(config, i, model); model = apply(model, op, run(store, model, op)); }
        store.sync();
      }
    }
  } catch (error) { said.readError = told(error); }
  try { store.close(); } catch (error) { said.closeError ??= told(error); }
}
said.peakMiB = Math.round(process.resourceUsage().maxRSS / 1024);
console.log(JSON.stringify(said));
process.exit(0);
