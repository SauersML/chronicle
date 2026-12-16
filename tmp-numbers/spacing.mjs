// Temporary: what do full snapshots of a long list save at a cold start, and what do they cost while it grows?
// node|bun spacing.mjs make|cold|busy|first|same <build> <store> <label> [arg]
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
const [phase, build, path, label, arg] = process.argv.slice(2);
const { JsStore } = createRequire(resolve(build, 'x.js'))(resolve(build));
const LIST = 'messages', now = () => performance.now(), gb = (n) => (n / 1e9).toFixed(3), s = (ms) => (ms / 1000).toFixed(2);
const text = randomBytes(1 << 20).toString('base64');
const item = (i) => ({ id: `m${i}`, participant: i % 2 ? 'Agent' : 'user', timestamp: 1.7e12 + i * 60_000, content: [{ type: 'text', text: text.slice((i * 97) % 1_000_000, ((i * 97) % 1_000_000) + 200 + ((i * 7919) % 2560)) }] });
const register = (store) => store.registerState({ id: LIST, strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 });
const size = (file) => { try { const f = statSync(join(path, file), { bigint: true }); return { bytes: Number(f.size), stamp: `${f.ino}:${f.mtimeNs}` }; } catch { return { bytes: 0, stamp: '' }; } };
const summary = (store) => JSON.stringify(store.getCompactionSummary());
const middle = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];

// make: a list with a full snapshot at <whole> items that then grows to <total>, one removal on the way. arg = whole:total:filler bytes per change
if (phase === 'make') {
  const [whole, total, filler] = arg.split(':').map(Number);
  const store = JsStore.openOrCreate({ path }), pad = randomBytes(1 << 20);
  register(store);
  for (let i = 0; i < total; i++) {
    store.appendToStateJson(LIST, item(i));
    if (i + 1 === whole) store.compactState(LIST);
    if (i + 1 <= whole) continue;
    // With filler, every change lies on its own page of the disk, as on a host whose log is full of other records.
    if (filler) store.append('filler', pad.subarray((i * 13) % 900_000, ((i * 13) % 900_000) + filler));
    if (i + 1 === whole + 85_000 && total > whole + 85_000) store.redactStateItems(LIST, i - whole, i - whole + 1);
  }
  store.sync();
  console.log(`MADE | ${label} | ${store.getStateLen(LIST)} items | log ${gb(size('records.log').bytes)} GB | ${summary(store)}`);
  store.close();
}

// cold: open and read the whole list, with the disk cache emptied before
if (phase === 'cold') {
  let disk = () => Number(/^read_bytes: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1]);
  if (process.platform === 'darwin') {
    const { dlopen } = await import('bun:ffi');
    const usage = dlopen('/usr/lib/libproc.dylib', { proc_pid_rusage: { args: ['int', 'int', 'ptr'], returns: 'int' } }).symbols.proc_pid_rusage;
    const info = new BigUint64Array(64);
    disk = () => { if (usage(process.pid, 2, info) !== 0) throw new Error('proc_pid_rusage'); return Number(info[18]); };
  }
  const d0 = disk(), t0 = now(), store = JsStore.openOrCreate({ path }), t1 = now(), d1 = disk();
  const list = store.getStateJson(LIST), t2 = now(), d2 = disk();
  if (list.length !== Number(arg)) { console.log(`INVALID | ${label} | ${list.length} items`); process.exit(1); }
  console.log(`COLD | ${label} | open ${s(t1 - t0)} s | read ${s(t2 - t1)} s | sum ${s(t2 - t0)} s | disk ${gb(d1 - d0)} + ${gb(d2 - d1)} GB`);
  store.close();
}

// busy: <arg> more changes, a sync after every 100. What is written, and how long do syncs and full snapshots take?
if (phase === 'busy') {
  const store = JsStore.openOrCreate({ path }), start = store.getStateLen(LIST), files = ['state.bin', 'state-indexes.bin'];
  const log0 = size('records.log').bytes, syncs = [], appends = [], fulls = [];
  let last = log0, saves = 0, saved = 0, stamps = files.map((f) => size(f).stamp), longest = [0, 0];
  const cpu0 = process.cpuUsage(), t0 = now();
  for (let i = start; i < start + Number(arg); i++) {
    const a = now(); store.appendToStateJson(LIST, item(i)); const took = now() - a;
    appends.push(took); if (took > longest[0]) longest = [took, i + 1];
    if ((i + 1) % 100) continue;
    const b = now(); store.sync(); syncs.push(now() - b);
    const after = files.map(size);
    if (after.some((f, k) => f.stamp !== stamps[k])) saves++;
    after.forEach((f, k) => { if (f.stamp !== stamps[k]) saved += f.bytes; });
    stamps = after.map((f) => f.stamp);
    const log = size('records.log').bytes;
    if (log - last > 50e6) { fulls.push(`${i + 1} (${s(longest[0])} s)`); longest = [0, 0]; }
    last = log;
  }
  const wall = now() - t0, cpu = process.cpuUsage(cpu0), n = Number(arg), grown = last - log0;
  console.log(`BUSY | ${label} | full snapshots ${fulls.length}: ${fulls.join(', ') || '-'} | log +${gb(grown)} GB | state files ${saves} saves, ${gb(saved)} GB | written per change ${((grown + saved) / n / 1e3).toFixed(2)} KB | sync middle ${middle(syncs).toFixed(2)} ms | append middle ${(middle(appends) * 1e3).toFixed(0)} us | wall ${s(wall)} s | processor ${((cpu.user + cpu.system) / 1e6).toFixed(2)} s`);
  store.close();
}

// first: a start reads the list, then one message is added. arg = append | forced (a full snapshot asked for, as any build can take one)
if (phase === 'first') {
  const shared = new Float64Array(new SharedArrayBuffer(8));
  new Worker(`const { workerData: a } = require('node:worker_threads'); setInterval(() => { const m = process.memoryUsage.rss(); if (m > a[0]) a[0] = m; }, 2);`, { eval: true, workerData: shared }).unref();
  const rest = (ms) => new Promise((done) => setTimeout(done, ms));
  const store = JsStore.openOrCreate({ path }), before = size('records.log').bytes;
  if (!store.getStateJson(LIST).length) throw new Error('empty');
  globalThis.gc(); await rest(1500);
  const rss = process.memoryUsage.rss(); shared[0] = rss;
  const t0 = now(); if (arg === 'forced') store.compactState(LIST); else store.appendToStateJson(LIST, item(9e5)); const took = now() - t0;
  await rest(20); const peak = shared[0];
  const t1 = now(); store.appendToStateJson(LIST, item(9e5 + 1)); const next = now() - t1, t2 = now(); store.sync();
  console.log(`FIRST | ${label} | the write ${s(took)} s | the next one ${next.toFixed(1)} ms | sync ${s(now() - t2)} s | log +${gb(size('records.log').bytes - before)} GB | memory ${gb(rss)} GB, highest during the write ${gb(peak)} GB, more ${gb(peak - rss)} GB`);
  store.close();
  process.exit(0);
}

// same: a fingerprint of every item, in order. arg = write: this build adds one change of its own first
if (phase === 'same') {
  const store = JsStore.openOrCreate({ path });
  if (arg === 'write') { store.appendToStateJson(LIST, item(8e5)); store.sync(); }
  const list = store.getStateJson(LIST), hash = createHash('sha256');
  for (const x of list) hash.update(JSON.stringify(x)).update('\n');
  console.log(`SAME | ${label} | ${list.length} items | length says ${store.getStateLen(LIST)} | ${hash.digest('hex').slice(0, 24)}`);
  store.close();
}

// crash: this build closes the store once, opens it again, adds <arg> messages and is killed without a save
if (phase === 'crash') {
  const { writeSync } = await import('node:fs');
  let store = JsStore.openOrCreate({ path });
  store.getStateLen(LIST); store.close();
  store = JsStore.openOrCreate({ path });
  for (let i = 0; i < Number(arg); i++) store.appendToStateJson(LIST, item(6e5 + i));
  writeSync(1, `CRASH | ${label} | ${arg} messages added, then killed\n`);
  process.kill(process.pid, 'SIGKILL');
}

// length: open after the crash, then ask for the length. arg = first (at once) | after (after one whole read, as a real start does)
if (phase === 'length') {
  const { dlopen } = await import('bun:ffi'), mac = process.platform === 'darwin';
  let trim = () => {}, disk = () => Number(/^read_bytes: (\d+)/m.exec(readFileSync('/proc/self/io', 'utf8'))[1]), held = () => process.memoryUsage.rss();
  if (mac) {
    const usage = dlopen('/usr/lib/libproc.dylib', { proc_pid_rusage: { args: ['int', 'int', 'ptr'], returns: 'int' } }).symbols.proc_pid_rusage;
    const info = new BigUint64Array(64), of = (k) => { if (usage(process.pid, 2, info) !== 0) throw new Error('proc_pid_rusage'); return Number(info[k]); };
    disk = () => of(18); held = () => of(9);
  } else trim = dlopen('libc.so.6', { malloc_trim: { args: ['usize'], returns: 'int' } }).symbols.malloc_trim;
  // In use: after full collections, with freed memory given back.
  const inUse = async () => { for (let i = 0; i < 3; i++) { Bun.gc(true); await new Promise((done) => setTimeout(done, 200)); } trim(0); return held(); };
  const t0 = now(), store = JsStore.openOrCreate({ path }), opened = now() - t0;
  if (arg === 'after') (() => { if (!store.getStateJson(LIST).length) throw new Error('empty'); })();
  const a = await inUse(), d0 = disk(), t1 = now(), n = store.getStateLen(LIST), took = now() - t1, d1 = disk(), b = await inUse();
  const t2 = now(); store.getStateLen(LIST); const again = now() - t2;
  console.log(`LENGTH | ${label} | open ${s(opened)} s | length ${n} in ${s(took)} s, from disk ${gb(d1 - d0)} GB | in use ${gb(a)} -> ${gb(b)} GB, more ${gb(b - a)} GB | asked again ${again.toFixed(2)} ms`);
  store.close();
  process.exit(0);
}
