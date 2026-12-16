// Lists the kv-unified presentation receipts of one Chronicle store, on every branch and namespace,
// and with --apply sets each format-3 one to null, so a context-manager without #511 can open the store.
// The agent's host must be stopped. Nothing but those slots is written; the branch the store was on is put back.
//   node clear-kvunified-receipts.mjs <folder with node_modules/@animalabs/chronicle> <store> [--apply <file to save the old receipts in>]
import { createRequire } from 'node:module';
import { existsSync, writeFileSync } from 'node:fs';
const [pkg, path, apply, saveTo] = process.argv.slice(2);
if (!pkg || !path || (apply && (apply !== '--apply' || !saveTo))) throw new Error('usage: <package folder> <store> [--apply <new file>]');
if (saveTo && existsSync(saveTo)) throw new Error(`${saveTo} exists already`);
const { JsStore } = createRequire(`${pkg}/package.json`)('@animalabs/chronicle');
const store = JsStore.open({ path }); // refuses a missing store
const SLOT = '/kvunified:presentation-receipt';
const home = store.currentBranch().name, found = [];
const eachReceipt = (visit) => {
  try {
    for (const { name } of store.listBranches()) {
      store.switchBranch(name);
      for (const { id } of store.listStates()) if (id.endsWith(SLOT)) visit(name, id, store.getStateJson(id));
    }
  } finally { store.switchBranch(home); }
};
const formatOf = (v) => v == null ? 'null' : v.format ?? 'no format (1)';
try {
  eachReceipt((branch, id, value) => { console.log(`${branch}  ${id}  format ${formatOf(value)}`); if (value?.format === 3) found.push({ branch, id, value }); });
  console.log(`${found.length} to clear; the store is on branch ${home}`);
  if (apply) {
    writeFileSync(saveTo, JSON.stringify(found), { flag: 'wx' });
    eachReceipt((branch, id, value) => { if (value?.format === 3) store.setStateJson(id, null); });
    store.sync();
    console.log('cleared; the store read again:');
    let left = 0; eachReceipt((branch, id, value) => { console.log(`${branch}  ${id}  format ${formatOf(value)}`); if (value?.format === 3) left++; });
    console.log(`${left} format-3 receipts left on ${store.listBranches().length} branches`);
    if (left) process.exitCode = 1;
  }
} finally { store.close(); }
