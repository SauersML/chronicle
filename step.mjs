// step.mjs <build> <dir> <label> <tag> [window]: open every namespace on every branch with <build>, compare what it reads with
// what the step before left, speak three turns in each, reopen, and leave the new reading for the next step.
// window: rows are also put in the agent's window as they are stored, as agent-framework 0.37 does (a build without windows skips it).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { load, openOn, memory, out, slots, diff, turn, sha, chainOf, heard, RECEIPT } from './lib.mjs';
const [build, dir, label, tag, window] = process.argv.slice(2);
const L = await load(build), f = `${dir}.view.json`, before = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
const store = L.JsStore.open({ path: dir }), home = store.currentBranch().name, said = {};
const each = async (visit) => {
  for (const { name } of store.listBranches()) for (const ns of ['agents/wren', 'agents/robin']) {
    store.switchBranch(name); const key = `${name} ${ns}`;
    try { const a = await openOn(L, store, ns); await visit(key, a, ns); a.m.close(); } catch (e) { out(`${label} | ${key}`, `REFUSED ${e.name}: ${e.message.slice(0, 300)}`); }
  }
  store.switchBranch(home);
};
const read = (a, ns) => ({ ...memory(a), receipt: sha(chainOf(a.s.kvUnifiedReceipts)), seq: a.s.kvUnifiedReceipts.head?.sequence ?? null, format: store.getStateJson(ns + RECEIPT)?.format ?? null,
  each: Object.fromEntries([...a.m.getAllMessages().map((x) => ['m' + x.id, sha([x.participant, x.content])]), ...a.s.summaries.map((x) => ['s' + x.id, sha([x.content, x.sourceIds, x.level])])]) });
const same = (was, now) => Object.keys(was).filter((k) => k !== 'format' && k !== 'each' && was[k] !== now[k]);
const lost = (was, now) => Object.keys(was.each).filter((k) => now.each[k] !== was.each[k]);
let opened = 0, equal = 0; const fields = {}, s0 = slots(store);
await each((key, a, ns) => {
  opened++; let now = read(a, ns);
  if (!before) return;
  const gone = lost(before[key], now).filter((k) => k[0] === 'm');
  if (window && gone.length && a.m.presentRows) { out(`${label} | ${key} rows not in the window until presented`, gone.length); a.m.presentRows(gone.map((k) => k.slice(1))); now = read(a, ns); }
  const d = same(before[key], now); if (!d.length) equal++; for (const x of d) fields[x] = (fields[x] ?? 0) + 1;
});
out(`${label} | ${build} opens`, { opened, sameAsTheLastBuildLeftIt: before ? equal : 'first step', differingFields: fields, slotsChangedByOpening: diff(s0, slots(store)).length });
let spoke = 0; const after = {};
await each(async (key, a, ns) => {
  if (window && a.m.presentRows) { const add = a.m.addMessage.bind(a.m); a.m.addMessage = (p, c) => { const id = add(p, c); a.m.presentRows([id]); return id; }; }
  const was = read(a, ns); for (let n = 0; n < 3; n++) await turn(a, tag + key.replace(/\W|agents/g, ''), n); spoke++;
  said[key] = { was, now: read(a, ns) };
});
let kept = 0, reread = 0, grew = 0; const reopenedDiffers = {};
await each((key, a, ns) => { const now = after[key] = read(a, ns); if (!lost(said[key].was, now).length) kept++; const d = same(said[key].now, now); if (!d.length) reread++; for (const x of d) reopenedDiffers[x] = (reopenedDiffers[x] ?? 0) + 1; if (now.messageCount === said[key].was.messageCount + 6) grew++; });
out(`${label} | ${build} speaks 3 turns in each and reopens`, { spoke, reopenedTheSame: reread, differingFieldsOnReopen: reopenedDiffers, fieldsCompared: Object.keys(Object.values(after)[0]).filter((k) => k !== 'format' && k !== 'each').join(','), sixMessagesMore: grew, everyOlderMessageAndMemoryUnchanged: kept, receiptFormats: [...new Set(Object.values(after).map((x) => x.format))], receiptSequences: Object.values(after).map((x) => x.seq).join(',') });
const lines = [...new Set(heard.filter((l) => /receipt|presentation chain|leaf base|unknown|refus|corrupt/i.test(l)))]; if (lines.length) out(`${label} | log lines`, lines.slice(0, 5).map((l) => l.slice(0, 200)));
writeFileSync(f, JSON.stringify(after)); store.sync(); store.close();
