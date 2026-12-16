// Plain 0.6.0 and this build take turns on one store, closing it or dying.
// usage: node turns.cjs <this build> <0.6.0> <store>
// Each turn is a process of its own: it checks that the store answers what the
// last one saw, appends, and leaves what it sees for the next one.
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const answers = (s) => {
  const hash = createHash('sha256'), ids = s.getRecordIdsByType('note');
  for (let i = 0; i < ids.length; i += 1000) {
    for (const r of s.getRecords(ids.slice(i, i + 1000))) {
      hash.update(JSON.stringify([r.id, r.sequence, r.recordType, r.payload.toString(), r.timestamp, r.causedBy, r.linkedTo]));
    }
  }
  for (const id of ids.filter((_, i) => i % 97 === 0)) hash.update(JSON.stringify([s.getEffects(id), s.getLinksTo(id)]));
  for (const reverse of [false, true]) hash.update(JSON.stringify(s.query({ limit: 3000, reverse }).map((r) => [r.id, r.recordType])));
  hash.update(JSON.stringify(s.getStateJson('items')));
  hash.update(JSON.stringify(s.listBranches().map((b) => [b.name, b.head]).sort()));
  return { records: s.stats().recordCount, notes: ids.length, items: s.getStateLen('items'), hash: hash.digest('hex') };
};

if (process.argv[2] === 'turn') {
  const [, , , module, path, add, end] = process.argv;
  const { JsStore } = require(module);
  const s = JsStore.openOrCreate({ path }), seen = path + '.seen.json';
  if (fs.existsSync(seen)) {
    const now = JSON.stringify(answers(s)), then = fs.readFileSync(seen, 'utf8');
    if (now !== then) throw new Error(`the store answers ${now}, and answered ${then}`);
  } else {
    s.registerState({ id: 'items', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 1000 });
  }
  if (Number(add)) s.createBranch(`before-${s.stats().recordCount}`);
  let last;
  for (let i = 0; i < Number(add); i++) {
    const links = last ? { causedBy: [last], linkedTo: [last] } : {};
    last = s.appendWithLinks('note', Buffer.from(`note ${i} of ${process.pid}`), links).id;
    if (i % 10 === 0) s.appendToStateJson('items', { i });
    if (i % 1000 === 0) s.sync();
  }
  fs.writeFileSync(seen, JSON.stringify(answers(s)));
  if (end === 'die') process.kill(process.pid, 'SIGKILL');
  s.close();
} else {
  const [, , now, old, path] = process.argv;
  const index = path + '/records.idx', size = () => (fs.existsSync(index) ? fs.statSync(index).size : 0);
  const turn = (module, add, end) => {
    const run = spawnSync(process.execPath, [__filename, 'turn', module, path, add, end], { stdio: 'inherit' });
    if (end === 'die' ? run.signal !== 'SIGKILL' : run.status !== 0) throw new Error(`turn failed: ${run.status} ${run.signal}`);
    console.log(module === old ? '0.6.0     ' : 'this build', `+${add}`, end, '| records.idx', size(), '|', fs.readFileSync(path + '.seen.json', 'utf8').slice(0, 90));
  };
  turn(old, 3000, 'close');
  if (size()) throw new Error('0.6.0 wrote records.idx');
  turn(now, 12000, 'die');
  const saved = size();
  if (!saved) throw new Error('this build saved no records.idx');
  turn(old, 12000, 'close');
  if (size() !== saved) throw new Error('0.6.0 changed records.idx');
  turn(now, 12000, 'close');
  if (size() <= saved) throw new Error('this build did not go on with records.idx');
  turn(old, 12000, 'die');
  turn(now, 500, 'die');
  turn(old, 500, 'die');
  turn(now, 0, 'close');
  fs.unlinkSync(index);
  turn(now, 0, 'close');
  if (!size()) throw new Error('this build did not write records.idx again');
  turn(old, 0, 'close');
}
