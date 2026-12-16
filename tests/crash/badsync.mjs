// Fails the log's fsync while lists hold items that are not synced yet, and takes those bytes off the disk, as Linux may
// after such a failure. Linux only, it needs strace: node badsync.mjs --new <package> [--beside <package>] [--seeds 1-10]
// The open store must go on showing what it showed, a retry must bring everything back, and a kill must lose nothing
// that a later sync confirmed. Three lists: one read before the new items, one read after them, one not read at all.
import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { canonical, hash, load, rng } from './model.mjs';

const LISTS = ['before', 'after', 'never'];
const told = error => `${error.code ?? ''} ${error.message}`.slice(0, 200);

/** The first thing the three lists show wrong, the reads of single items first, so that no whole value is in memory yet. */
function fault(store, lists, r, names = LISTS) {
  for (const name of names) {
    const want = lists[name];
    const differ = (how, got, should) => (canonical(got ?? null) === canonical(should ?? null) ? null : `${name}, ${how}: found ${canonical(got ?? null).slice(0, 90)}, expected ${canonical(should ?? null).slice(0, 90)}`);
    const text = bytes => (bytes ? JSON.parse(bytes.toString()) : null);
    try {
      const some = Array.from({ length: 12 }, () => r.int(want.length));
      const from = r.int(want.length);
      const wrong = differ('single items', store.getStateItemsJson(name, some), some.map(n => want[n]))
        ?? differ('one item', store.getStateItemJson(name, some[0]), want[some[0]])
        ?? differ('a slice', text(store.getStateSlice(name, from, 40)), want.slice(from, from + 40))
        ?? differ('the end', text(store.getStateTail(name, 30)), want.slice(-30))
        ?? differ('the length', store.getStateLen(name), want.length)
        ?? differ('all of it', store.getStateJson(name), want);
      if (wrong) return wrong;
    } catch (error) { return `${name}: ${told(error)}`; }
  }
  return null;
}

function child(config) {
  const say = line => appendFileSync(config.acks, `${JSON.stringify(line)}\n`);
  const r = rng(`badsync/${config.seed}`, 0);
  const JsStore = load(config.module);
  const lists = existsSync(config.lists) ? JSON.parse(readFileSync(config.lists, 'utf8')) : Object.fromEntries(LISTS.map(name => [name, []]));
  let n = LISTS.reduce((sum, name) => sum + lists[name].length, 0);
  const items = count => Array.from({ length: count }, () => ({ n: n++, t: `${n}/`.padEnd(20 + r.int(300), 'q') }));
  const moment = () => say({ moment: hash(canonical(lists)) });
  // Each changes the model only when the call returns.
  const bulk = (store, name) => { const more = items(16 + r.int(50)); store.appendManyToStateJson(name, more); lists[name] = [...lists[name], ...more]; moment(); };
  const some = (store, name) => {
    const kind = r.int(3);
    const at = r.int(lists[name].length);
    if (kind === 0) { const [one] = items(1); store.appendToStateJson(name, one); lists[name] = [...lists[name], one]; }
    if (kind === 1) { const [one] = items(1); store.editStateItem(name, at, Buffer.from(JSON.stringify(one))); lists[name] = lists[name].with(at, one); }
    if (kind === 2) { const end = at + 1 + r.int(5); store.redactStateItems(name, at, end); lists[name] = lists[name].toSpliced(at, end - at); }
    moment();
  };
  const change = (store, name) => (r.int(3) ? some : bulk)(store, name);
  const log = join(config.store, 'records.log');
  if (config.make) {
    const store = JsStore.create({ path: config.store });
    for (const name of LISTS) store.registerState({ id: name, strategy: 'append_log', deltaSnapshotEvery: 9, fullSnapshotEvery: 4 });
    for (const name of LISTS.toReversed()) for (let i = 0; i < 6; i++) bulk(store, name);
    store.sync();
    store.close();
    writeFileSync(config.lists, JSON.stringify(lists));
    return;
  }
  const store = JsStore.open({ path: config.store });
  const synced = statSync(log).size;
  const check = where => { const wrong = fault(store, lists, r, where.startsWith('before') ? ['before', 'after'] : LISTS); if (wrong) say({ wrong, where }); };
  moment();
  { const wrong = fault(store, lists, r, ['before']); if (wrong) say({ wrong, where: 'at the start' }); }
  for (let i = 2 + r.int(3); i > 0; i--) for (const name of LISTS) { bulk(store, name); if (r.int(2)) change(store, name); }
  check('before the failure');
  writeSync(config.fd, '{"aim":1}\n');
  let threw = null;
  try { store.sync(); } catch (error) { threw = told(error); }
  say({ threw });
  const zero = (from, to) => { const file = openSync(log, 'r+'); writeSync(file, Buffer.alloc(to - from), 0, to - from, from); closeSync(file); };
  if (config.lose === 'unsynced') zero(synced, statSync(log).size);
  if (config.lose === 'synced') zero(synced - 6000, synced);
  check('after the failed sync');
  if (config.end === 'killed at once') process.kill(process.pid, 'SIGKILL');
  try { change(store, 'before'); } catch (error) { say({ refused: told(error) }); }
  check('after the next write');
  let again = 0;
  for (; again < 6; again++) try { store.sync(); break; } catch (error) { say({ again: told(error) }); check('after another failed sync'); }
  if (again === 6) say({ wrong: 'no sync works any more', where: 'the retry' });
  check('after the retry');
  for (let i = 0; i < 5; i++) change(store, r.pick(LISTS));
  check('after more writes');
  store.sync();
  check('after the last sync');
  say({ end: true });
  process.kill(process.pid, 'SIGKILL');
}

if (process.argv[2] === '--child') {
  const config = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  config.fd = openSync(config.acks, 'a');
  child(config);
  process.exit(0);
}

const { values: options } = parseArgs({ options: { new: { type: 'string' }, beside: { type: 'string' }, seeds: { type: 'string', default: '1-10' } } });
const [first, last = first] = options.seeds.split('-').map(Number);
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'badsync-')));
const outcomes = {};
const bad = [];
let runs = 0;
function one(who, module, seed, fail, lose, end) {
  const at = join(dir, `${++runs}`);
  mkdirSync(at);
  const made = { module, seed, store: join(at, 'store'), acks: join(at, 'acks'), lists: join(at, 'lists') };
  const start = (config, wrap = []) => {
    const file = join(at, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    writeFileSync(config.acks, '');
    const [command, ...args] = [...wrap, process.execPath, fileURLToPath(import.meta.url), '--child', file];
    const { status, signal, stderr } = spawnSync(command, args, { encoding: 'utf8', timeout: 120_000 });
    return { status, signal, stderr, said: readFileSync(config.acks, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
  };
  const name = `${who}, ${fail} failed, ${lose} bytes lost, ${end}`;
  const count = (text, detail) => { const key = `${name}: ${text}`; outcomes[key] = (outcomes[key] ?? 0) + 1; if (text.startsWith('BAD')) bad.push({ who, key, seed, detail }); };
  try {
    const prepared = start({ ...made, make: true });
    if (prepared.status !== 0) throw new Error(`the store could not be made: ${prepared.stderr.slice(-300)}`);
    const log = join(made.store, 'records.log');
    // A run without a failure shows which fsync of the log is the one meant; the store is then made again.
    const record = join(at, 'record');
    const trace = ['strace', '-f', '-y', '-o', record, '-P', log, '-P', made.acks, '-e', 'trace=write,fsync,fdatasync'];
    start({ ...made, lose: 'no', end: 'worked on, then killed' }, trace);
    const calls = readFileSync(record, 'utf8').split('\n');
    const aim = calls.findIndex(line => line.includes('{\\"aim\\"'));
    if (aim === -1) throw new Error('the recording does not show the moment to aim at');
    // strace counts each kind of call by itself, so the count is of the kind that the aimed-at sync uses.
    const syncOf = line => /\b(f(?:data)?sync)\(.*records\.log/.exec(line)?.[1];
    const kind = calls.slice(aim).map(syncOf).find(Boolean);
    if (!kind) throw new Error('no fsync of the log follows the moment to aim at');
    const before = calls.slice(0, aim).filter(line => syncOf(line) === kind).length;
    rmSync(made.store, { recursive: true, force: true });
    rmSync(made.lists, { force: true });
    start({ ...made, make: true });
    const { said, stderr } = start({ ...made, lose, end }, [...trace.slice(0, -1), 'trace=fsync,fdatasync,write', '-e', `inject=${kind}:error=EIO:when=${before + 1}..${before + fail}`]);
    const hits = (readFileSync(record, 'utf8').match(/INJECTED/g) ?? []).length;
    if (!hits) return count('BAD nothing was injected, so nothing was tested', stderr.slice(-200));
    if (!said.some(line => line.threw)) count('BAD the sync returned although its fsync failed');
    const wrong = said.filter(line => line.wrong);
    if (lose === 'synced') return count(wrong.length ? 'control, found' : 'control, not found');
    if (wrong.length) return count(`BAD ${wrong[0].where}, the open store is wrong`, wrong[0].wrong);
    if (end !== 'killed at once' && !said.at(-1)?.end) return count('BAD the writer stopped early', stderr.slice(-300));
    // What the killed writer left must be its last moment, or after lost bytes any since the last sync that returned.
    let store;
    try { store = load(module).open({ path: made.store }); } catch (error) { return count('BAD it refuses to open', told(error)); }
    try {
      const shows = hash(canonical(Object.fromEntries(LISTS.map(list => [list, store.getStateJson(list)]))));
      const moments = said.flatMap(line => line.moment ?? []);
      const place = moments.lastIndexOf(shows);
      const whole = place === moments.length - 1;
      const mayLose = end === 'killed at once' && lose === 'unsynced';
      count(place === -1 ? 'BAD the reopened store shows no moment of the run' : whole ? 'ok, all of it is there' : mayLose ? 'ok, back at a moment since the last sync' : `BAD the reopened store lost ${moments.length - 1 - place} calls`);
    } finally { store.close(); }
  } catch (error) { count('BAD the test itself failed', error.message.slice(0, 300)); } finally { rmSync(at, { recursive: true, force: true }); }
}
const sides = [['new', realpathSync(options.new)], ...(options.beside ? [['beside', realpathSync(options.beside)]] : [])];
for (const [who, module] of sides) for (let seed = first; seed <= last; seed++) {
  for (const fail of [1, 3]) for (const lose of ['no', 'unsynced']) for (const end of ['killed at once', 'worked on, then killed']) one(who, module, seed, fail, lose, end);
  // Reads must go to the file for this test to mean anything: bytes taken from its synced part have to show.
  one(who, module, seed, 1, 'synced', 'killed at once');
}
rmSync(dir, { recursive: true, force: true });
for (const key of Object.keys(outcomes).sort()) console.log(`${String(outcomes[key]).padStart(5)}  ${key}`);
for (const { key, seed, detail } of bad) console.log(`${key}; seed ${seed}${detail ? `: ${detail}` : ''}`);
const seen = Object.keys(outcomes).some(key => key.startsWith('new') && key.endsWith('control, found'));
if (!seen) console.log('BAD the control was never found, so the reads may not have come from the file');
process.exit(!seen || bad.some(({ who }) => who === 'new') ? 1 : 0);
