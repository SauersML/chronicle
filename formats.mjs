// formats.mjs: each revision's writes, in order; after every single write, can each reader restore the chain as of the last receipt?
import { load, openOn, turn, out, sha, chainOf, compile, drain, say } from './lib.mjs';
const builds = process.argv.slice(2);
for (const w of builds) {
  const L = await load(w), log = [];
  const store = L.JsStore.openOrCreate({ path: `${process.env.RUNNER_TEMP}/fmt-${w}` });
  const a = await openOn(L, store, 'agents/wren');
  const orig = a.s.writeStateJson.bind(a.s);
  a.s.writeStateJson = (id, v) => { orig(id, v); if (id.includes('kvunified:')) log.push([id.endsWith('leaf-base') ? 'base' : 'receipt', JSON.parse(JSON.stringify(v)), sha(chainOf(a.s.kvUnifiedReceipts))]); };
  for (let n = 0; n < 70; n++) {
    await turn(a, 'f', n);
    // the same prompt sent again, nothing new said
    if (n % 2) { const lay = sha(await compile(a.m)), id = `again${n}`; a.s.beginKvUnifiedSubmission({ submissionId: id, requestHash: id, layoutHash: lay });
      a.s.reportKvUnifiedAccepted({ submissionId: id, acceptedAt: Date.now(), wireReceipt: { requestHash: id, markers: a.s.kvUnifiedPendingMarkerUnitIndices.map((_, o) => ({ ordinal: o, prefixHash: `p-${o}`, estimatedOffset: o + 1 })) } });
      await compile(a.m); a.s.beginKvUnifiedSubmission({ submissionId: id + 'b', requestHash: id + 'b', layoutHash: lay }); a.s.reportKvUnifiedAccepted({ submissionId: id + 'b', acceptedAt: Date.now(), wireReceipt: { requestHash: id, markers: a.s.kvUnifiedPendingMarkerUnitIndices.map((_, o) => ({ ordinal: o, prefixHash: `p-${o}`, estimatedOffset: o + 1 })) } }); }
  }
  a.m.close(); store.close();
  const rc = log.filter((x) => x[0] === 'receipt');
  out(`writes by ${w}`, { receipts: rc.length, bases: log.length - rc.length, mostLists: Math.max(...rc.map((x) => x[1].leafDeltas?.length ?? 0)), emptyLists: rc.filter((x) => x[1].leafDeltas?.some((d) => d.length === 0)).length, receiptKeys: Object.keys(rc[0][1]).sort().join(',') });
  for (const r of builds) {
    const R = (await load(r)).rec.KvUnifiedReceiptChain; let same = 0, wrong = 0; const errors = {};
    let receipt = null, base = null, want = null;
    for (const [k, v, h] of log) {
      if (k === 'base') base = v; else { receipt = v; want = h; }
      if (!receipt) continue;
      try { sha(chainOf(R.restore(receipt, () => base))) === want ? same++ : wrong++; } catch (e) { errors[e.message] = (errors[e.message] ?? 0) + 1; }
    }
    out(`format | written by ${w}, read by ${r}`, { afterEachOfWrites: log.length, same, wrong, errors });
  }
}
