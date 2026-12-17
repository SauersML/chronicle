// Breaks synthetic stores on purpose and checks that nothing acknowledged is lost.
//   node tests/crash/run.mjs --new <package dir> [--old <package dir>]... [--only kill,power,...]
//     [--seeds 1-20] [--ops 300] [--small <directory on a small filesystem>] [--heavy 80000 --filler 65400] [--main <package dir>] [--out results.json]
// With --main each store with a flipped bit is also opened by that release, and only a difference between the two is BAD.
// Each scenario ends in outcomes by name. A name that starts with BAD is a loss, and the run then exits 1.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { lines, replay } from './acks.mjs';
import { judge, lostBlobs } from './judge.mjs';
import { CALLS, MODES, checkAgainst, follow, parse, snapshot, writeImage } from './images.mjs';
import { canonical, difference, empty, expected, fillerFaults, hash, kinds, load, observed, rng, views } from './model.mjs';

const { values: options } = parseArgs({ options: {
  new: { type: 'string' }, main: { type: 'string' }, old: { type: 'string', multiple: true, default: [] }, only: { type: 'string' },
  seeds: { type: 'string', default: '1-5' }, ops: { type: 'string', default: '300' }, small: { type: 'string' }, heavy: { type: 'string', default: '0' }, filler: { type: 'string', default: '0' }, spread: { type: 'string', default: '0' }, bulk: { type: 'boolean', default: false }, out: { type: 'string' },
} });
const NEW = realpathSync(options.new);
const OLD = options.old.map(path => realpathSync(path));
const MAIN = options.main && realpathSync(options.main);
const OPS = Number(options.ops);
const { version: VERSION } = JSON.parse(readFileSync(join(NEW, 'package.json'), 'utf8'));
const [first, last = first] = options.seeds.split('-').map(Number);
const WRITER = fileURLToPath(new URL('./writer.mjs', import.meta.url));
const CHECK = fileURLToPath(new URL('./check.mjs', import.meta.url));
const base = realpathSync(mkdtempSync(join(tmpdir(), 'chronicle-crash-')));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));

const outcomes = {};
const examples = {};
let told = Date.now();
function outcome(scenario, name, detail) {
  const key = `${scenario}: ${name}`;
  outcomes[key] = (outcomes[key] ?? 0) + 1;
  if (Date.now() > told + 120_000) { told = Date.now(); console.log(`so far: ${JSON.stringify(outcomes)}`); }
  if (detail && (examples[key] ??= []).length < 5) {
    examples[key].push(detail);
    if (name.includes('BAD')) console.log(`${key} ${JSON.stringify(detail)}`);
  }
}

// A large store that `module` made and closed, copied for each test.
const HEAVY = Number(options.heavy);
const FILLER = Number(options.filler);
const SPREAD = Number(options.spread);
const ASKED = options.bulk ? ['bulk'] : [];
const ready = new Map();
// #100 indexes the log in parts of 8,192 records, so the run starts a few records short of one.
const PART = 8192;
function prepared(module, seed) {
  const short = 20 + (seed * 13) % 50;
  const key = `${module} ${short}`;
  if (!ready.has(key)) {
    const dir = join(base, `prepared-${ready.size}`);
    mkdirSync(dir);
    ready.set(key, join(dir, 'store'));
    const config = { module, seed: 0, store: join(dir, 'store'), acks: join(dir, 'acks'), until: 0, heavy: HEAVY, filler: FILLER, spread: SPREAD, tail: PART - short, kinds: ['sync'], views: false };
    for (const stage of ['first', 'tail']) {
      write(dir, { ...config, stage, create: stage === 'first' });
      console.log(`prepared by ${label(module)}, ${stage}: ${readdirSync(config.store).map(name => `${name} ${statSync(join(config.store, name)).size}`).join(', ')}`);
    }
  }
  return ready.get(key);
}
/** The operations during which records.idx changed on the disk. */
const indexed = config => {
  let last;
  return lines(config).flatMap(line => {
    const idx = line.opened ? line.idx : line.ok?.idx;
    if (idx === undefined) return [];
    const grew = !line.opened && idx !== last ? [{ i: line.i, by: idx - (last ?? 0) }] : [];
    last = idx;
    return grew;
  });
};

let count = 0;
function setup(seed, more = {}) {
  const dir = join(base, `${++count}`);
  mkdirSync(dir);
  const made = [NEW, ...(more.shared ?? [])].map(load);
  const config = { module: NEW, seed, store: join(more.on ?? dir, `store-${count}`), acks: join(dir, 'acks'), until: OPS, create: !HEAVY, heavy: HEAVY, filler: FILLER, spread: SPREAD,
    kinds: kinds(made[0], ASKED).filter(kind => made.every(one => kinds(one, ASKED).includes(kind))), views: made.every(views), ...more };
  if (HEAVY) {
    const from = prepared(config.madeBy ?? config.module, seed);
    cpSync(from, config.store, { recursive: true });
    config.base = lines({ acks: join(from, '..', 'acks') }).findLast(line => line.made).made;
  }
  return { dir, config, done: () => { rmSync(config.store, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true }); } };
}

let started = 0;
function write(dir, config, { wrap = [], kill } = {}) {
  const file = join(dir, `config-${++started}.json`);
  writeFileSync(file, JSON.stringify(config));
  const [command, ...args] = [...wrap, process.execPath, WRITER, file];
  // On a healthy disk no call may throw, so a writer that ends by itself must end with status 0.
  const ended = ({ status, signal }) => {
    if (status) outcome('writer', 'BAD a call threw', { seed: config.seed, op: lines(config).at(-1), error: readFileSync(`${file}.err`, 'utf8').slice(0, 500) });
    return { status, signal };
  };
  const stderr = openSync(`${file}.err`, 'w');
  if (kill === undefined) {
    const { status, signal } = spawnSync(command, args, { stdio: ['ignore', 'ignore', stderr], timeout: 240_000, killSignal: 'SIGKILL' });
    closeSync(stderr);
    const at = lines(config).at(-1);
    if (signal && !('closed' in (at ?? {})) && !wrap.join().includes('inject') && !config.full?.dieAtFailure) outcome('writer', 'BAD stopped by force', { seed: config.seed, signal, at, args: at?.begin && JSON.stringify(replay(config).inflight?.op.args)?.slice(0, 200) });
    return ended({ status, signal });
  }
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', stderr] });
    closeSync(stderr);
    child.on('exit', (status, signal) => resolve(ended({ status, signal })));
    const seen = lines(config).length;
    const wait = setInterval(() => {
      if (lines(config).length <= seen) return;
      clearInterval(wait);
      setTimeout(() => child.kill('SIGKILL'), kill);
    }, 1);
    child.on('exit', () => clearInterval(wait));
  });
}

/** What a damaged copy shows, from a process of its own; `{ aborted }` when the damage ends that process. */
function examine(config, dir, copy) {
  const file = join(dir, 'check.json');
  writeFileSync(file, JSON.stringify({ ...config, copy }));
  const { status, signal, stdout, stderr } = spawnSync(process.execPath, [CHECK, file], { encoding: 'utf8', timeout: 120_000 });
  return status === 0 ? JSON.parse(stdout) : { aborted: `${signal ?? status} ${stderr.trim().slice(0, 240)}` };
}

/** Opens a store with `module` and hands it to `use`; `{ refused }` when the open throws. */
function opened(module, path, use) {
  let store;
  try { store = load(module).open({ path }); } catch (error) { return { refused: `${error.code ?? ''} ${error.message}`.slice(0, 240) }; }
  try { return use(store); } catch (error) { return { refused: `read failed: ${error.code ?? ''} ${error.message}`.slice(0, 240) }; } finally { try { store.close(); } catch { /* the next open says */ } }
}

/** After a kill: the store must show every acknowledged operation, and the one in flight whole or not at all. */
function checkKilled(scenario, config, module = NEW, tag = '') {
  const { inflight } = replay(config);
  const result = opened(module, config.store, store => judge(store, config));
  const about = { seed: config.seed, op: inflight?.i ?? 'none', kind: inflight?.op.kind, ...(tag && { tag }) };
  if (result.refused) outcome(scenario, 'BAD refused to open', { ...about, error: result.refused });
  else if (result.wrong) outcome(scenario, 'BAD lost or changed data', { ...about, wrong: result.wrong });
  else outcome(scenario, `ok${inflight ? `, ${inflight.op.kind} in flight ${result.landed ? 'kept' : 'absent or not visible'}` : ''}`);
  if (result.refused || result.wrong) return false;
  if (inflight) appendFileSync(config.acks, `\n${JSON.stringify(result.landed && inflight.op.kind !== 'blob' ? { i: inflight.i, ok: result.landed } : { i: inflight.i, lost: true })}\n`);
  return true;
}

const SCENARIOS = {
  // Kill the writer at a random moment, reopen, compare, and go on with the same store until its run is done.
  async kill(seed) {
    const r = rng(`kill/${seed}`, 0);
    const { dir, config, done } = setup(seed, { look: 20 });
    for (let round = 0; round < 40; round++) {
      const { signal } = await write(dir, { ...config, create: round === 0 && !HEAVY }, { kill: r.int(1 + r.int(120)) });
      if (!existsSync(join(config.store, 'MANIFEST'))) break;
      if (round === 0 && !lines(config).some(line => line.opened)) break;
      if (!checkKilled(signal === 'SIGKILL' ? 'kill' : 'kill, the last run ended by itself', config)) break;
      if (signal !== 'SIGKILL') break;
    }
    for (const one of lines(config).filter(said => said.live)) outcome('kill', 'BAD the open store shows something else', { seed, op: one.i, wrong: one.live });
    // Shows whether this build leaves its state files alone at some syncs, so a pass says which path it passed on.
    const syncs = lines(config).filter(line => line.ok?.state !== undefined);
    const left = syncs.filter((line, i) => i && line.ok.state === syncs[i - 1].ok.state).length;
    const bytes = ['state.bin', 'state-indexes.bin'].reduce((sum, name) => sum + (existsSync(join(config.store, name)) ? statSync(join(config.store, name)).size : 0), 0);
    outcomes['kill: largest state files, KiB'] = Math.max(outcomes['kill: largest state files, KiB'] ?? 0, Math.round(bytes / 1024));
    outcomes['kill: records.idx written in the middle of a session'] = (outcomes['kill: records.idx written in the middle of a session'] ?? 0) + indexed(config).length;
    outcomes['kill: syncs in all'] = (outcomes['kill: syncs in all'] ?? 0) + syncs.length;
    outcomes['kill: syncs that left state.bin as it was'] = (outcomes['kill: syncs that left state.bin as it was'] ?? 0) + left;
    done();
  },

  // Kill the writer just before one chosen system call: each rename, sync, cut and delete, and some writes.
  // `first` does it to a large store that the last old version made, while this one opens it for the first time.
  boundary(seed, first = false) {
    if (process.platform !== 'linux') return outcome('boundary', 'skipped: needs strace');
    const name = first ? 'boundary, first open of an old store' : 'boundary';
    const r = rng(`${name}/${seed}`, 0);
    const more = first ? { madeBy: OLD.at(-1), until: 15 } : {};
    const probe = setup(seed, more);
    const record = join(probe.dir, 'record');
    write(probe.dir, probe.config, { wrap: ['strace', '-f', '-y', '-o', record, '-e', `trace=${CALLS}`] });
    const counts = {};
    // Calls on records.idx are counted by themselves, so that a kill lands on the one meant.
    const onIndex = [];
    const files = new Set();
    const seen = {};
    const main = readFileSync(record, 'utf8').split('\n', 1)[0].split(' ', 1)[0];
    for (const line of readFileSync(record, 'utf8').split('\n')) {
      const [, thread, name] = /^(\d+)\s+(\w+)\(/.exec(line) ?? [];
      if (thread !== main) continue;
      counts[name] = (counts[name] ?? 0) + 1;
      const [file] = /records\.idx[^<>"/]*/.exec(line) ?? [];
      if (!file || ['lseek', 'mmap'].includes(name)) continue;
      files.add(file);
      seen[name] = (seen[name] ?? 0) + 1;
      onIndex.push([name, seen[name], true]);
    }
    probe.done();
    while (onIndex.length > 40) onIndex.splice(r.int(onIndex.length), 1);
    outcomes[`${name}: calls on records.idx to stop before`] = (outcomes[`${name}: calls on records.idx to stop before`] ?? 0) + onIndex.length;
    const points = first ? onIndex : Object.entries(counts).flatMap(([name, n]) => {
      const some = { write: 12, openat: 6, lseek: 0, mmap: 0 }[name] ?? 12;
      return Array.from({ length: Math.min(some, n) }, () => [name, 1 + r.int(n)]);
    });
    for (const [call, n, index] of first ? points : [...points, ...onIndex]) {
      const { dir, config, done } = setup(seed, more);
      write(dir, config, { wrap: ['strace', '-f', '-o', '/dev/null', ...(index ? [...files].flatMap(file => ['-P', join(config.store, file)]) : []), '-e', `trace=${call}`, '-e', `inject=${call}:signal=SIGKILL:when=${n}`] });
      if (HEAVY || lines(config).some(line => line.opened)) checkKilled(name, config, NEW, `before ${call} ${n}${index ? ' on records.idx' : ''}`);
      done();
    }
    if (HEAVY && !first && OLD.length) SCENARIOS.boundary(seed, true);
  },

  // Kill the writer inside create. openOrCreate, which a host calls at its next start, must then work.
  create(seed) {
    if (process.platform !== 'linux') return outcome('create', 'skipped: needs strace');
    for (const name of ['mkdir', 'openat', 'write', 'fsync', 'rename', 'unlink', 'ftruncate']) for (let n = 1; n < 400; n++) {
      const { dir, config, done } = setup(seed, { until: 0, close: false });
      write(dir, config, { wrap: ['strace', '-f', '-o', '/dev/null', '-e', `trace=${name}`, '-P', config.store, '-P', join(config.store, 'blobs'),
        ...['LOCK', 'MANIFEST', 'records.log', 'state.bin', 'branches.bin', 'records.idx', 'state-indexes.bin'].flatMap(file => ['-P', join(config.store, file)]),
        '-e', `inject=${name}:signal=SIGKILL:when=${n}`] });
      const past = lines(config).some(line => line.opened);
      if (!past) {
        try { load(NEW).openOrCreate({ path: config.store }).close(); outcome('killed in create', 'ok, openOrCreate works'); } catch (error) {
          outcome('killed in create', 'BAD the store can no longer be opened', { before: `${name} ${n}`, error: `${error.code} ${error.message}`.slice(0, 240) });
        }
      }
      done();
      if (past) break;
    }
  },

  // Cut the power at random points of a recorded run: synced data stays, the rest comes back in part.
  power(seed, first = false) {
    if (process.platform !== 'linux') return outcome('power', 'skipped: needs strace');
    const power = first ? 'power, first open of an old store' : 'power';
    const r = rng(`${power}/${seed}`, 0);
    const { dir, config, done } = setup(seed, first ? { madeBy: OLD.at(-1), until: 15 } : {});
    const record = join(dir, 'record');
    const start = HEAVY ? snapshot(config.store) : undefined;
    const ran = write(dir, config, { wrap: ['strace', '-f', '-y', '-xx', '-s', '8388608', '-o', record, '-e', `trace=${CALLS}`] });
    if (ran.status !== 0) return done();
    const calls = parse(readFileSync(record, 'utf8'));
    // Place 0 is the store before the run, and operation i is at i + 1. A large store was closed, so its start is synced.
    const models = [empty(config), ...replay(config, { steps: true }).models];
    const shown = models.map(model => hash(canonical(expected(model))));
    let begun = 0;
    let floor = 0;
    let synced = HEAVY > 0;
    const steps = [];
    const root = config.store;
    const line = text => {
      const said = JSON.parse(text);
      if (said.begin) begun = said.i + 1;
      if (said.ok && steps[said.i] !== undefined && (steps[said.i] === 'sync' || synced)) { floor = said.i + 1; synced = true; }
    };
    for (const one of lines(config)) if (one.begin && CHECKPOINTS.has(one.begin)) steps[one.i] = one.begin;
    const total = follow(calls, { root, acks: config.acks, start, line: () => {}, at: () => {} });
    checkAgainst(total, root);
    let points = 0;
    let onIndex = 0;
    follow(calls, { root, acks: config.acks, start, line, at: (disk, n, name, touched) => {
      const index = touched.includes('records.idx') && name !== 'lseek';
      if (!synced || (!index && r.next() > (first ? 0 : name === 'write' ? 0.06 : 0.25))) return;
      points++;
      if (index) onIndex++;
      for (const mode of Object.keys(MODES)) {
        const image = join(dir, 'image');
        writeImage(disk, root, image, mode, r);
        const about = { seed, call: n, after: `${name}${index ? ' on records.idx' : ''}`, from: floor - 1, to: begun - 1 };
        const result = opened(NEW, image, store => {
          const { shows } = observed(store, config);
          // Two moments can look the same (a switch and a switch back), so the allowed ones are tried first.
          const seen = hash(canonical(shows));
          const allowed = shown.findIndex((one, i) => i >= floor && i <= begun && one === seen);
          const at = allowed === -1 ? shown.indexOf(seen) : allowed;
          const near = models[floor];
          if (at === -1) return { wrong: `matches no moment of the run; against the last sync: ${difference(expected(near), shows)}` };
          if (allowed === -1) return { wrong: `shows operation ${at - 1}` };
          const blobs = lostBlobs(store, near);
          const filler = fillerFaults(store, config);
          return blobs ? { wrong: `${blobs} synced blobs are missing` } : filler ? { wrong: filler } : {};
        });
        if (result.refused) outcome(`${power}, ${mode}`, 'BAD refused to open', { ...about, error: result.refused });
        else if (result.wrong) outcome(`${power}, ${mode}`, 'BAD lost or changed synced data', { ...about, wrong: result.wrong });
        else outcome(`${power}, ${mode}`, 'ok');
        rmSync(image, { recursive: true, force: true });
      }
    } });
    if (!points && !first) outcome(power, 'BAD no point was tested', { seed });
    outcomes[`${power}: points after a call on records.idx`] = (outcomes[`${power}: points after a call on records.idx`] ?? 0) + onIndex;
    done();
    if (HEAVY && !first && OLD.length) SCENARIOS.power(seed, true);
  },

  // Fill the disk in the middle of a run. Failed calls must change nothing, and writes must work again once there is room.
  full(seed) {
    if (!options.small) return outcome('full', 'skipped: needs --small, a directory on a small filesystem');
    const r = rng(`full/${seed}`, 0);
    let part;
    if (HEAVY) {
      const probe = setup(seed);
      write(probe.dir, probe.config);
      part = indexed(probe.config)[0];
      probe.done();
    }
    // The last one leaves room for the records but not for the next part of records.idx, which starts to go in at `part.i`.
    for (const ending of ['room again', 'killed at the first failure', 'killed, reopened while full', ...(part?.by > 65536 ? ['records.idx does not fit'] : [])]) {
      const index = ending.startsWith('records.idx');
      const from = index ? part.i : 5 + r.int(OPS - 60);
      const { dir, config, done } = setup(seed, { on: realpathSync(options.small) });
      const full = { dir: realpathSync(options.small), from, to: from + 10 + r.int(40), leave: index ? part.by - 16384 : r.int(12) * 4096, dieAtFailure: ending.startsWith('killed') };
      write(dir, { ...config, full });
      const failures = lines(config).filter(one => one.failed);
      const scenario = `full disk, ${ending}`;
      // 0.6.0 documents that a branch call whose save failed stays in memory and is saved by the next one.
      for (const one of lines(config).filter(said => said.despite)) outcome(scenario, `${VERSION.startsWith('0.6.') ? 'as 0.6.0 documents' : 'BAD'}, a ${one.despite} that threw took effect`, { seed, op: one.i });
      for (const one of lines(config).filter(said => said.live)) outcome(scenario, 'BAD a failed call changed the open store', { seed, op: one.i, wrong: one.live });
      if (index) {
        const wrote = indexed(config).some(one => one.i >= full.from && one.i < full.to && one.by === part.by);
        outcome(scenario, wrote ? 'it did fit, so nothing was tested' : `it was not written, and ${failures.length ? 'some calls' : 'no call'} failed`, failures.length ? { seed, at: part, failed: failures[0].failed } : undefined);
        checkKilled(scenario, config);
      } else if (!failures.length) outcome(scenario, 'no call failed');
      else {
        if (full.dieAtFailure) {
          // The call that failed may be on the disk in part, so it counts as in flight.
          writeFileSync(config.acks, readFileSync(config.acks, 'utf8').split('\n').filter(text => !text.includes('"failed"')).join('\n'));
          if (ending.endsWith('while full')) {
            const tried = opened(NEW, config.store, () => ({}));
            outcome(scenario, tried.refused ? 'open refused while full' : 'opened while full', tried.refused && { seed, error: tried.refused });
          }
        }
        rmSync(join(full.dir, 'ballast'), { force: true });
        checkKilled(scenario, config);
      }
      rmSync(join(full.dir, 'ballast'), { force: true });
      done();
    }
  },

  // A second process must not get into an open store, by any version, and must leave it as it was.
  async two(seed) {
    const { dir, config, done } = setup(seed, { hold: true, until: Math.min(OPS, 80), shared: OLD });
    for (const holder of [NEW, ...OLD]) {
      rmSync(config.store, { recursive: true, force: true });
      rmSync(config.acks, { force: true });
      const file = join(dir, 'hold.json');
      writeFileSync(file, JSON.stringify({ ...config, module: holder }));
      const child = spawn(process.execPath, [WRITER, file], { stdio: ['pipe', 'ignore', 'inherit'] });
      const ended = new Promise(resolve => child.on('exit', resolve));
      while (!lines(config).some(line => line.holding) && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 5));
      const before = fingerprint(config.store);
      for (const module of [NEW, ...OLD]) for (const call of ['open', 'openOrCreate', 'create']) {
        const names = `${label(module)} ${call} beside ${label(holder)}`;
        let got = null;
        try { got = load(module)[call]({ path: config.store }); } catch { /* as it should */ }
        if (got) { outcome('two processes', 'BAD both hold the store', { names }); try { got.close(); } catch { /* counted */ } }
        else outcome('two processes', 'ok, refused');
      }
      if (fingerprint(config.store) !== before) outcome('two processes', 'BAD a refused open changed the store', { holder: label(holder) });
      child.stdin.write('go\n');
      child.stdin.end();
      await ended;
      checkKilled('two processes, then a reopen', config, holder);
    }
    done();
    // Six processes start on one new path at once and each adds a record.
    const race = join(base, `race-${seed}`);
    const code = `const {createRequire}=await import('node:module');const {JsStore}=createRequire(process.cwd()+'/')(process.argv[1]);`
      + `while(Date.now()<Number(process.argv[3]));const end=Date.now()+20000;for(;;){let s;try{s=JsStore.openOrCreate({path:process.argv[2]})}catch(e){if(Date.now()>end)throw e;await new Promise(r=>setTimeout(r,2));continue}`
      + `s.appendJson('journal',{pid:process.pid});s.close();break}`;
    const start = Date.now() + 700;
    const all = await Promise.all(Array.from({ length: 6 }, () => new Promise(resolve => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code, NEW, race, String(start)], { stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      child.stderr.on('data', data => { error += data; });
      child.on('exit', status => resolve(status === 0 ? null : error.slice(-300)));
    })));
    const result = opened(NEW, race, store => ({ found: store.query({ types: ['journal'] }).length }));
    if (all.some(Boolean) || result.found !== 6) outcome('six openers at once', 'BAD records are missing', { seed, result, errors: all.filter(Boolean) });
    else outcome('six openers at once', 'ok');
    rmSync(race, { recursive: true, force: true });
  },

  // Cut or remove each file of a closed store. It must open whole, or say what is wrong.
  cut(seed) {
    const r = rng(`cut/${seed}`, 0);
    const { dir, config, done } = setup(seed);
    write(dir, config);
    const bounds = lines(config).flatMap(line => line.ok?.log ?? []);
    for (const file of readdirSync(config.store).filter(name => name !== 'LOCK' && statSync(join(config.store, name)).isFile())) {
      const size = statSync(join(config.store, file)).size;
      const cuts = [['removed', null], ['emptied', 0], ['one byte short', size - 1], ...Array.from({ length: 6 }, () => ['cut anywhere', r.int(size)]),
        ...(file === 'records.log' ? Array.from({ length: 6 }, () => ['cut between records', r.pick(bounds.slice(-40))]) : []),
        ...(file === 'records.idx' ? Array.from({ length: 8 }, () => ['a page of zeros', 'page']) : [])];
      for (const [how, to] of cuts) {
        if (typeof to === 'number' && to >= size) continue;
        const copy = join(dir, 'copy');
        cpSync(config.store, copy, { recursive: true });
        if (to === null) rmSync(join(copy, file));
        else if (to === 'page') { const bytes = readFileSync(join(copy, file)); const at = Math.floor(r.int(size) / 4096) * 4096; bytes.fill(0, at, Math.min(at + 4096, size)); writeFileSync(join(copy, file), bytes); }
        else truncateSync(join(copy, file), to);
        const about = { seed, file, how, to, size };
        const got = examine(config, dir, copy);
        const name = got.aborted ? 'BAD the process that opens it aborts' : got.refused ? 'ok, refused' : got.readError ? 'ok, a read throws' : !got.wrong ? 'ok, whole'
          : `${got.reported ? 'reported by recovery()' : 'BAD with no report'}: opened with ${got.moment ? 'an earlier moment' : 'data missing'}`;
        outcome(`${file} ${how}`, name, (got.aborted || got.wrong) && { ...about, ...got });
        rmSync(copy, { recursive: true, force: true });
      }
    }
    done();
  },

  // Flip one bit in each file of a closed store. Reads must give the right data or throw, and verify(), where there is one,
  // must not pass a store that lost something.
  flip(seed) {
    const r = rng(`flip/${seed}`, 0);
    const { dir, config, done } = setup(seed);
    write(dir, { ...config, create: !HEAVY });
    for (const file of readdirSync(config.store).filter(name => name !== 'LOCK' && statSync(join(config.store, name)).isFile())) for (let n = 0; n < (file === 'records.log' ? 40 : 15); n++) {
      const copy = join(dir, 'copy');
      cpSync(config.store, copy, { recursive: true });
      const bytes = readFileSync(join(copy, file));
      const at = r.int(bytes.length);
      const bit = r.int(8);
      bytes[at] ^= 1 << bit;
      writeFileSync(join(copy, file), bytes);
      const twin = join(dir, 'twin');
      if (MAIN) cpSync(copy, twin, { recursive: true });
      const named = got => {
        const verified = got.verified === undefined ? 'no verify()' : got.verified ? 'verify() passes' : 'verify() throws';
        return got.aborted ? 'BAD the process that opens it aborts' : got.refused ? 'ok, refused'
          : got.readError ? `${got.verified ? 'BAD' : 'ok,'} a read throws, ${verified}`
            : !got.wrong ? `ok, reads right, ${verified}` : got.reported ? `reported by recovery(), ${verified}` : `BAD wrong data and no error, ${verified}`;
      };
      const got = examine(config, dir, copy);
      const name = named(got);
      if (MAIN) {
        const other = examine({ ...config, module: MAIN }, dir, twin);
        const same = named(other) === name && got.wrong === other.wrong;
        const both = { seed, at, bit, size: bytes.length, here: got, main: other };
        if (same && name.startsWith('BAD')) console.log(`the same on ${label(MAIN)}: ${file} one bit flipped: ${name.slice(4)} ${JSON.stringify(both)}`);
        outcome(`${file} one bit flipped`, same ? `the same on ${label(MAIN)}: ${name.replace(/^BAD /, '')}` : `BAD different: ${name.replace(/^BAD /, '')}; on ${label(MAIN)}: ${named(other).replace(/^BAD /, '')}`, !same && both);
        rmSync(twin, { recursive: true, force: true });
      } else outcome(`${file} one bit flipped`, name, (got.aborted || got.wrong || got.readError) && { seed, at, bit, size: bytes.length, ...got });
      rmSync(copy, { recursive: true, force: true });
    }
    done();
  },

  // A derived file from an earlier or a later moment of the same store, as a restore or a copy can leave it, changes nothing.
  stale(seed) {
    const { dir, config, done } = setup(seed);
    // The two moments are on either side of the first part of records.idx that the run writes, if it writes one.
    const probe = setup(seed);
    write(probe.dir, probe.config);
    const half = indexed(probe.config)[0]?.i || Math.floor(OPS / 2);
    probe.done();
    write(dir, { ...config, until: half });
    const early = join(dir, 'early');
    const acks = join(dir, 'early-acks');
    cpSync(config.store, early, { recursive: true });
    copyFileSync(config.acks, acks);
    write(dir, { ...config, create: false });
    for (const file of ['records.idx', 'state-indexes.bin']) for (const [how, from, to, said] of [['earlier', early, config.store, config.acks], ['later', config.store, early, acks]]) {
      const name = `${file} from ${how === 'earlier' ? 'an earlier' : 'a later'} moment`;
      if (!existsSync(join(from, file)) || !existsSync(join(to, file))) continue;
      if (readFileSync(join(from, file)).equals(readFileSync(join(to, file)))) { outcome(name, 'the same at both moments, so nothing was tested'); continue; }
      const copy = join(dir, 'copy');
      cpSync(to, copy, { recursive: true });
      copyFileSync(join(from, file), join(copy, file));
      const got = examine({ ...config, acks: said }, dir, copy);
      const bad = got.aborted || got.refused || got.readError || got.wrong;
      outcome(name, !bad ? 'ok, whole' : got.wrong ? 'BAD wrong data' : 'BAD does not open or read', bad && { seed, ...got });
      rmSync(copy, { recursive: true, force: true });
    }
    done();
  },

  // Old stores in new code, and new stores in old code: whole, or refused and left as they were.
  versions(seed) {
    for (const old of OLD) for (const kill of [false, true]) {
      const { dir, config, done } = setup(seed, { module: old, shared: [old], until: Math.floor(OPS / 3) });
      const how = kill ? 'killed' : 'closed';
      // Before 0.5.0 a release saved branches and heads only at a sync, and replayed nothing: its own kills lose data.
      const forgets = label(old).startsWith('0.4.');
      write(dir, { ...config, close: !kill || forgets });
      if (checkKilled(`${label(old)} store, ${forgets ? 'closed' : how}, opened by new`, config, NEW)) {
        write(dir, { ...config, module: NEW, create: false, until: Math.floor((OPS * 2) / 3), close: !kill });
        const back = `new store, ${how}, opened by ${label(old)}`;
        const before = fingerprint(config.store);
        const probe = opened(old, config.store, () => ({}));
        if (probe.refused) {
          const same = fingerprint(config.store) === before;
          outcome(back, same ? 'ok, refused' : 'BAD refused, and changed the store', { seed, error: probe.refused });
          checkKilled(`${back}, then by new again`, config, NEW);
        } else if (checkKilled(back, config, old)) {
          write(dir, { ...config, module: old, create: false, until: OPS, close: !kill });
          checkKilled(`${back}, written there, then by new again`, config, NEW);
        }
      }
      done();
    }
  },
};

const CHECKPOINTS = new Set(['sync', 'register', 'retune', 'fork', 'forkSome', 'forkAt', 'forkEmpty', 'switch', 'drop']);
const label = module => (module === NEW ? 'new' : JSON.parse(readFileSync(join(module, 'package.json'), 'utf8')).version);
const fingerprint = dir => hash(readdirSync(dir, { recursive: true }).map(String).sort().filter(name => name !== 'LOCK' && statSync(join(dir, name)).isFile())
  .map(name => `${name} ${hash(readFileSync(join(dir, name)))}`).join('\n'));

const only = options.only?.split(',') ?? Object.keys(SCENARIOS);
for (const name of only) for (let seed = first; seed <= last; seed++) {
  try { await SCENARIOS[name](seed); } catch (error) { outcome(name, 'BAD the test itself failed', { seed, error: error.stack.slice(0, 600) }); }
}
const bad = Object.keys(outcomes).filter(key => key.includes('BAD'));
console.log(`chronicle ${label(NEW)} ${basename(NEW)}, seeds ${options.seeds}, ${OPS} operations each`);
for (const key of Object.keys(outcomes).sort()) console.log(`${String(outcomes[key]).padStart(6)}  ${key}`);
for (const key of bad) { console.log(`\n${key}`); for (const one of examples[key]) console.log(`  ${JSON.stringify(one)}`); }
if (options.out) writeFileSync(options.out, JSON.stringify({ outcomes, examples }, null, 1));
process.exit(bad.length ? 1 : 0);
