// Opens one damaged copy of a store and prints what it shows as JSON: node check.mjs <config.json>. It is a process of
// its own because damage can abort the process that opens the store.
import { readFileSync } from 'node:fs';
import { canonical, difference, expected, fillerFaults, hash, load, observed, rebuilt } from './model.mjs';
import { replay } from './acks.mjs';
import { judge } from './judge.mjs';

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { model } = replay(config);
const said = {};
let store;
const start = Date.now();
try { store = load(config.module).open({ path: config.copy }); } catch (error) { said.refused = `${error.code ?? ''} ${error.message}`.slice(0, 240); }
said.openMs = Date.now() - start;
if (store && config.killed) {
  try { Object.assign(said, judge(store, config)); } catch (error) { said.readError = `${error.code ?? ''} ${error.message}`.slice(0, 240); }
  if (said.wrong) said.recovery = store.recovery?.() ?? null;
  try { store.close(); } catch (error) { said.closeError = error.message.slice(0, 240); }
  if (rebuilt.size) said.rebuilt = [...rebuilt];
  said.peakMiB = Math.round(process.resourceUsage().maxRSS / 1024);
} else if (store) {
  try {
    const { shows } = observed(store, config);
    said.wrong = difference(expected(model), shows) ?? fillerFaults(store, config);
    if (said.wrong) said.moment = replay(config, { steps: true }).models.some(one => hash(canonical(expected(one))) === hash(canonical(shows)));
  } catch (error) { said.readError = `${error.code ?? ''} ${error.message}`.slice(0, 240); }
  said.reported = Boolean(store.recovery?.());
  if (store.verify) { try { store.verify(); said.verified = true; } catch { said.verified = false; } }
  try { store.close(); } catch { /* the store is a damaged copy */ }
}
console.log(JSON.stringify(said));
process.exit(0);
