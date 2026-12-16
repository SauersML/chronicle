// write.mjs <build> <dir>: two namespaces on two branches, all presented with <build>.
import { load, openOn, turn, memory, out, slots, RECEIPT } from './lib.mjs';
const [build, dir] = process.argv.slice(2);
const L = await load(build);
const store = L.JsStore.openOrCreate({ path: dir });
const NS = { 'agents/wren': 34, 'agents/robin': 26 };
for (const [ns, turns] of Object.entries(NS)) {
  const a = await openOn(L, store, ns), tag = ns.slice(7, 8);
  let pin;
  for (let n = 0; n < turns; n++) {
    await turn(a, tag, n);
    if (n === 6) { const ids = a.m.getAllMessages().map((x) => x.id); pin = a.m.pinRange(ids.at(-3), ids.at(-2)); }
    if (n === turns - 2) { const f = [...a.s.resolutions].find(([, l]) => l > 0); if (f) a.s.lockChunk(f[0]); }
  }
  a.m.close();
}
store.createBranch('side', 'main');
for (const branch of ['side', 'main']) {
  store.switchBranch(branch);
  for (const ns of Object.keys(NS)) {
    const a = await openOn(L, store, ns);
    for (let n = 100; n < 103; n++) await turn(a, branch.slice(0, 1) + ns.slice(7, 8), n);
    out(`written ${build} ${branch} ${ns}`, { format: store.getStateJson(ns + RECEIPT)?.format, seq: a.s.kvUnifiedReceipts.head.sequence, leaves: a.s.kvUnifiedReceipts.leaves.size, ...memory(a) });
    a.m.close();
  }
}
out(`slots ${build}`, Object.keys(slots(store)).filter((x) => x.includes('kvunified')));
store.sync(); store.close();
