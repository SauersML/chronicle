// clear.mjs <build> <dir> <mode> [only]: the recipe. mode null: set each format-3 receipt to null.
// mode v2: rewrite it as format 2 with #511's own reader, which keeps the record. only: "branch|namespace,..."
import { load, out, slots, diff, RECEIPT, BASE } from './lib.mjs';
const [build, dir, mode, only] = process.argv.slice(2);
const L = await load(build), H = await load('head');
const store = L.JsStore.openOrCreate({ path: dir });
const before = slots(store), cur = store.currentBranch().name, done = [];
for (const b of store.listBranches()) {
  store.switchBranch(b.name);
  for (const { id } of store.listStates()) {
    if (!id.endsWith(RECEIPT)) continue;
    const ns = id.slice(0, -RECEIPT.length), v = store.getStateJson(id);
    if (v?.format !== 3 || (only && !only.split(',').includes(`${b.name}|${ns}`))) continue;
    store.setStateJson(id, mode === 'null' ? null : JSON.parse(JSON.stringify(H.rec.KvUnifiedReceiptChain.restore(v, () => store.getStateJson(ns + BASE)).serialize())));
    done.push(`${b.name} | ${id}`);
  }
}
store.switchBranch(cur);
out(`cleared[${mode}${only ? ' only ' + only : ''}] slots set`, done);
out(`cleared[${mode}${only ? ' only ' + only : ''}] slots that differ afterwards`, diff(before, slots(store)));
store.sync(); store.close();
