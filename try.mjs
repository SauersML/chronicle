// try.mjs <build> <dir> <label> [present]: open each namespace on each branch, say what happened, then what the store looks like.
import { load, openOn, memory, out, slots, diff, turn, heard, RECEIPT } from './lib.mjs';
const [build, dir, label, present] = process.argv.slice(2);
const L = await load(build);
const store = L.JsStore.openOrCreate({ path: dir });
const before = slots(store), cur = store.currentBranch().name;
for (const branch of store.listBranches().map((b) => b.name).filter((b) => !/^(fork-now|cut-old|child-now|child-old)$/.test(b))) for (const ns of ['agents/wren', 'agents/robin']) {
  store.switchBranch(branch);
  const name = `${label} | ${build} opens ${branch} ${ns}`;
  try {
    const a = await openOn(L, store, ns);
    out(name, { opened: true, seq: a.s.kvUnifiedReceipts.head?.sequence ?? null, ...memory(a) });
    if (present) {
      for (let n = 200; n < 203; n++) await turn(a, 'z' + branch[0] + ns[7], n);
      const v = store.getStateJson(ns + RECEIPT);
      out(`${name}, 3 turns later`, { seq: a.s.kvUnifiedReceipts.head.sequence, format: v.format, messages: a.m.getAllMessages().length });
    }
    a.m.close();
  } catch (e) { out(name, `REFUSED ${e.name}: ${e.message}`); }
}
store.switchBranch(cur);
if (!present) out(`${label} | slots ${build} changed by those opens`, diff(before, slots(store)));
const lines = heard.filter((l) => /receipt|presentation chain|leaf base/i.test(l));
if (lines.length) out(`${label} | log lines about receipts`, [...new Set(lines)].slice(0, 4));
store.sync(); store.close();
