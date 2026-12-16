// cost.mjs write <dir>: one namespace, head build, a copy of the store at each stop. cost.mjs run <build> <mode> <dir>: the turns after a stop.
import { cpSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { load, openOn, turn, out, minted, sha } from './lib.mjs';
const [what, a1, a2, a3] = process.argv.slice(2);
const est = (s) => Math.round(s.length / 4);
const common = (a, b) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };
if (what === 'write') {
  const L = await load('head');
  for (let t = 0, last = ''; t < 60;) {
    const store = L.JsStore.openOrCreate({ path: `${a1}/live` });
    const a = await openOn(L, store, 'agents/wren');
    const until = t < 24 ? 24 : t + 3;
    for (; t < until; t++) last = await turn(a, 'c', t);
    a.m.close(); store.sync(); store.close();
    cpSync(`${a1}/live`, `${a1}/stop${t}`, { recursive: true });
    writeFileSync(`${a1}/stop${t}.txt`, last);
  }
} else {
  const L = await load(a1), rows = [];
  for (const stop of readdirSync(a3).filter((x) => /^stop\d+$/.test(x)).sort((x, y) => x.slice(4) - y.slice(4))) {
    let last = readFileSync(`${a3}/${stop}.txt`, 'utf8');
    const store = L.JsStore.openOrCreate({ path: `${a3}/${stop}` });
    const a = await openOn(L, store, 'agents/wren');
    const was = new Map(a.s.resolutions), had = new Map(a.s.summaries.map((e) => [e.id, sha([e.content, e.sourceIds, e.level])])), row = { mints: [], stop: +stop.slice(4), seq: a.s.kvUnifiedReceipts.head?.sequence ?? null, turns: [] };
    for (let n = 300; n < 304; n++) {
      const m0 = minted;
      const text = await turn(a, 'c', n, { compiled: () => { if (n === 300) row.refolded = [...new Set([...was.keys(), ...a.s.resolutions.keys()])].filter((x) => (was.get(x) ?? 0) !== (a.s.resolutions.get(x) ?? 0)).length; } });
      row.turns.push([est(text), est(text.slice(common(last, text)))]);
      last = text; row.mints.push(minted - m0);
    }
    const now = new Map(a.s.summaries.map((e) => [e.id, sha([e.content, e.sourceIds, e.level])])), covered = a.s.summaries.filter((e) => e.level === 1).flatMap((e) => e.sourceIds);
    row.keptMemories = `${[...had].filter(([id, h]) => now.get(id) === h).length} of ${had.size}`; row.twice = covered.length - new Set(covered).size;
    rows.push(row); a.m.close(); store.close();
  }
  for (const r of rows) out(`cost ${a2} stop ${r.stop}`, `seq=${r.seq} messages refolded by the first turn=${r.refolded}; memories written per turn=${r.mints}; old memories unchanged=${r.keptMemories}; messages summarized twice=${r.twice}; [prompt tokens, of which after the first change] per turn ${JSON.stringify(r.turns)}`);
  const sum = (i, j) => rows.reduce((x, r) => x + r.turns[i][j], 0);
  out(`COST ${a2} all ${rows.length} stops`, [0, 1, 2, 3].map((i) => `turn ${i + 1}: ${sum(i, 1)} of ${sum(i, 0)} tokens written again or new (${(100 * sum(i, 1) / sum(i, 0)).toFixed(1)}%), memories written ${rows.reduce((x, r) => x + r.mints[i], 0)}`).join('; '));
}
