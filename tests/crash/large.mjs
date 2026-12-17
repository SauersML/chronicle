// Kills a host's store at the size where a build may save its state files less often than at each sync.
//   node large.mjs --build <package> --plain <package> [--forgets <0.4.0>] --dir <on a filesystem that clones files>
//     [--gib 6] [--size 1200] [--rounds gap,index,between,after,early,ops] [--times 1] [--chain] [--sets <MB of state.bin> [--batches]] [--damage <n> --main <package>]
// With --sets the burst sets small states instead of appending to a list, so it makes no delta snapshot. `index` then means
// that state.bin is being written, since nothing changes the field indexes, and `between` does not exist.
// The rounds `begun` and `written`, with --sets, kill right before and right after one call's write; `closed` ends in an orderly way.
// With --chain each version then works on what each version opened, and opens it again. `--made` names the maker of the store.
// With --batches a list also gets a long batch now and then, in the burst and after it.
// With --damage the log of the round `gap` is also damaged n times where state.bin is older than records.idx: an open
// replays those state changes, though it may not check them first. `--main` opens the same damaged stores for comparison. It may refuse or throw, but not show less and stay silent.
// `--plain`, the release a host runs today, makes the store and closes it. `--build` opens a clone and works until it is
// killed. Clones of what is left are then opened by both, each in its own process, and compared with what was acknowledged.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { lines, replay } from './acks.mjs';
import { BURST_FROM, crowdId, kinds, load, rng, views } from './model.mjs';

const { values: options } = parseArgs({ options: { build: { type: 'string' }, plain: { type: 'string' }, forgets: { type: 'string' }, dir: { type: 'string' },
  gib: { type: 'string', default: '6' }, size: { type: 'string', default: '1200' }, rounds: { type: 'string', default: 'gap,index,between,after,early,ops' }, times: { type: 'string', default: '1' }, chain: { type: 'boolean', default: false }, sets: { type: 'string' }, batches: { type: 'boolean', default: false }, damage: { type: 'string', default: '0' }, main: { type: 'string' }, made: { type: 'string' } } });
if (Number(options.damage) && !options.main) throw new Error('--damage needs --main');
if (options.sets && options.rounds.includes('between')) throw new Error('--sets has no round `between`');
if (!options.sets && /begun|written/.test(options.rounds)) throw new Error('`begun` and `written` need --sets');
if (options.batches && !options.sets) throw new Error('--batches needs --sets');
const ASKED = options.batches ? ['bulk'] : [];
const [BUILD, PLAIN] = [options.build, options.plain].map(path => realpathSync(path));
const here = name => fileURLToPath(new URL(name, import.meta.url));
// An empty --dir would mean the current folder, and what is below gets deleted.
if (!options.dir) throw new Error('--dir must name the folder for the stores');
const dir = join(realpathSync(options.dir), 'large');
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir);
const PAD = 32_000;
const BURST = 10_100;
const made = [BUILD, PLAIN].map(load);
const common = { heavy: 300_000, filler: Math.floor((Number(options.gib) * 2 ** 30) / (PAD + 60)), burst: BURST, size: Number(options.size), large: true, pad: PAD, views: made.every(views),
  kinds: kinds(made[0], ASKED).filter(kind => kinds(made[1], ASKED).includes(kind)) };
if (options.sets) common.crowd = { states: 1000, bytes: Number(options.sets) * 1e6, all: true, batches: options.batches };
const outcomes = {};
const bad = [];
const note = (name, detail) => { outcomes[name] = (outcomes[name] ?? 0) + 1; if (name.startsWith('BAD')) bad.push(`${name}: ${JSON.stringify(detail)}`); };
const say = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const clone = (from, to) => {
  const { status, stderr } = spawnSync('cp', [...(process.platform === 'darwin' ? ['-c', '-R'] : ['-a', '--reflink=always']), from, to], { encoding: 'utf8' });
  if (status) throw new Error(stderr);
};
const node = (script, config, options) => {
  const file = join(dir, `${script}.json`);
  writeFileSync(file, JSON.stringify(config));
  return [process.execPath, [here(script), file], options];
};
const sizes = store => readdirSync(store).filter(name => statSync(join(store, name)).isFile()).map(name => `${name} ${statSync(join(store, name)).size}`).join(', ');

const base = join(dir, 'base');
const first = { ...common, module: options.made ? realpathSync(options.made) : PLAIN, seed: 0, store: base, acks: join(dir, 'base-acks'), until: 0, create: true };
const { status } = spawnSync(...node('./writer.mjs', first, { stdio: 'inherit' }));
if (status !== 0) throw new Error(`making the store ended with ${status}`);
common.base = lines(first).find(line => line.made).made;
if (common.crowd) common.crowd.branches = lines(first).find(line => line.made).crowd;
say(`made by ${options.made ? 'the one named' : 'plain'}: ${sizes(base)}`);
const baseLog = statSync(join(base, 'records.log')).size;
// The file whose writing the round `index` watches, and whose change shows that a save is through.
const WATCHED = options.sets ? 'state.bin' : 'state-indexes.bin';
const indexSize = statSync(join(base, WATCHED)).size;

const check = (config, module, store) => {
  const { status, signal, stdout, stderr } = spawnSync(...node('./check.mjs', { ...config, module, copy: store, killed: true }, { encoding: 'utf8', maxBuffer: 1 << 26 }));
  return status === 0 ? JSON.parse(stdout) : { aborted: `${signal ?? status} ${stderr.slice(0, 300)}` };
};
/** The fields of the records between two places in a log, the first of which must be the start of a record. */
function fieldsOf(log, from, to) {
  const bytes = Buffer.alloc(to - from);
  const file = openSync(log, 'r');
  readSync(file, bytes, 0, bytes.length, from);
  closeSync(file);
  const records = [];
  for (let start = 0; start < bytes.length;) {
    let at = start;
    const fields = {};
    const take = (name, length) => { if (length) fields[name] = [from + at, length]; at += length; return at - length; };
    if (bytes.toString('latin1', start, start + 4) !== bytes.toString('latin1', 0, 4)) throw new Error(`no record starts at ${from + start}`);
    take('magic', 4); take('version', 1); take('flags', 1); take('id', 8); take('sequence', 8); take('branch', 8); take('timestamp', 8);
    take('type', bytes.readUInt16LE(take('type length', 2)));
    take('encoding', 1);
    const payload = bytes.readUInt32LE(take('payload length', 4));
    take('payload', payload);
    take('causes', 8 * bytes.readUInt16LE(take('count of causes', 2)));
    take('links', 8 * bytes.readUInt16LE(take('count of links', 2)));
    take('checksum', 4);
    records.push({ fields, payload });
    start = at;
  }
  return records;
}
// The log's checksum covers only the payload, so damage to these goes unnoticed on main as well.
const UNCHECKED = ['flags', 'type', 'timestamp', 'encoding', 'causes', 'links'];
/** The records written since the store was made that name crowd state `k`: place, sequence and value, straight from the log's bytes. */
function named(store, k) {
  const log = join(store, 'records.log');
  const bytes = Buffer.alloc(statSync(log).size - baseLog);
  const file = openSync(log, 'r');
  readSync(file, bytes, 0, bytes.length, baseLog);
  closeSync(file);
  const id = Buffer.from(crowdId(k));
  const found = [];
  for (let start = 0; start + 45 <= bytes.length;) {
    if (bytes.toString('latin1', start, start + 4) !== 'REC\0') return `${found.join(', ')}; no record starts at ${baseLog + start}`;
    let at = start + 40 + bytes.readUInt16LE(start + 38) + 1;
    at += 4 + bytes.readUInt32LE(at);
    at += 2 + 8 * bytes.readUInt16LE(at);
    at += 2 + 8 * bytes.readUInt16LE(at) + 4;
    const record = bytes.subarray(start, at);
    if (record.includes(id)) found.push(`n ${/"n":(-?\d+)/.exec(record.toString('latin1'))?.[1]} with sequence ${record.readBigUInt64LE(14)} at ${baseLog + start}`);
    start = at;
  }
  return found.join(', ') || 'none';
}
const AIMS = ['payload', 'id', 'sequence', 'branch', 'payload', 'payload length', 'checksum', 'a page of zeros', 'type', 'cut'];
const fault = got => got.aborted ?? got.refused ?? got.readError ?? got.wrong ?? got.closeError;
const ino = path => { try { return statSync(path).ino; } catch { return null; } };

// A run that nothing stops shows at which call of the burst this build saves the state files again.
const whole = { ...common, module: BUILD, seed: 0, store: join(dir, 'whole'), acks: join(dir, 'whole-acks'), until: BURST_FROM + BURST, create: false };
clone(base, whole.store);
if (spawnSync(...node('./writer.mjs', whole, { stdio: 'inherit' })).status !== 0) throw new Error('the run that nothing stops failed');
const states = lines(whole).filter(line => line.ok && line.i >= BURST_FROM - 1);
const saves = states.filter((line, n) => n && line.ok.state !== states[n - 1].ok.state).map(line => line.i);
const CROSSING = saves[0];
say(`in ${BURST} appends with a sync at every tenth, state.bin was saved ${saves.length} times, first at call ${CROSSING}; log growth ${Math.round((states.at(-1).ok.log - states[0].ok.log) / 1024)} KiB`);
rmSync(whole.store, { recursive: true, force: true });
if (/gap|index|between|after/.test(options.rounds) && !(CROSSING > BURST_FROM + 100)) throw new Error('this build saves the state files at nearly every sync, or never in the burst: nothing here would test what it is for');
for (let time = 1; time <= Number(options.times); time++) for (const round of options.rounds.split(',')) {
  const r = rng(`${round}/${time}`, 0);
  const name = `${round} ${time}`;
  const store = join(dir, 'store');
  const mark = join(dir, 'mark');
  for (const old of ['store', 'mark', 'acks', 'by-build', 'by-plain', 'by-main', 'by-forgets']) rmSync(join(dir, old), { recursive: true, force: true });
  clone(base, store);
  const config = { ...common, module: BUILD, seed: time, store, acks: join(dir, 'acks'), until: BURST_FROM + BURST + 1000, create: false };
  // One set of a small state without a sync of its own; the first is the call that the kill of 17 December met.
  let call;
  const pick = () => { call = time === 1 ? 3063 : BURST_FROM + 1000 + r.int(BURST / 3); while (call % 10 === 0 || call % 200 === 55) call++; return call; };
  const alone = { gap: () => ({ dieAfter: CROSSING - 1 - r.int(8) }), begun: () => ({ dieBefore: pick() }), written: () => ({ dieUnsaid: pick() }), closed: () => ({ until: pick() }) }[round]?.();
  if (alone) Object.assign(config, alone);
  else config.mark = { file: mark, at: round === 'early' ? BURST_FROM + r.int(BURST / 3) : round === 'ops' ? BURST_FROM + BURST + r.int(300) : CROSSING };
  const child = spawn(...node('./writer.mjs', config, { stdio: ['ignore', 'ignore', 'inherit'] }));
  const ended = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal ?? code)));
  let hit = { begun: 'right before a call wrote', written: 'right after a call wrote', closed: 'closed in an orderly way' }[round] ?? 'by itself, between two calls';
  if (!alone) {
    let left = false;
    ended.then(() => { left = true; });
    while (!existsSync(mark) && !left) await new Promise(resolve => setTimeout(resolve, 2));
    if (round === 'early' || round === 'ops') {
      const ms = r.int(5);
      await new Promise(resolve => setTimeout(resolve, ms));
      hit = `${ms} ms after call ${config.mark.at}, ${round === 'early' ? 'early in' : 'after'} the burst`;
    } else {
      // Nothing else may run in this process while it waits for the save, or it would come too late.
      const [state, index] = ['state.bin', WATCHED].map(file => join(store, file));
      const was = [ino(state), ino(index)];
      const share = 0.05 + r.next() * 0.9;
      const end = Date.now() + 60_000;
      for (;;) {
        if (Date.now() > end) { hit = 'BAD the save never came'; break; }
        if (round === 'between' && ino(state) !== was[0]) { hit = ino(index) === was[1] ? 'state.bin new, state-indexes.bin old' : 'missed: both are new'; break; }
        if (round === 'after' && ino(index) !== was[1]) { hit = `${WATCHED} is new`; break; }
        if (round === 'index') {
          const size = Math.max(0, ...readdirSync(store).filter(file => file.startsWith('.chronicle-checkpoint-')).map(file => { try { return statSync(join(store, file)).size; } catch { return 0; } }));
          if (size >= indexSize * share) { hit = `${size} bytes into the new ${WATCHED} of about ${indexSize}`; break; }
        }
      }
    }
    child.kill('SIGKILL');
  }
  const how = await ended;
  const said = lines(config).filter(line => line.ok);
  const last = said.at(-1);
  const save = said.findLastIndex((line, i) => i && line.ok.state !== said[i - 1].ok.state);
  const gap = { updates: said.length - 1 - save, KiB: Math.round((last.ok.log - said[Math.max(0, save)].ok.log) / 1024) };
  const inflight = replay(config).inflight;
  const begun = new Map(lines(config).filter(line => line.begin).map(line => [line.i, line.begin]));
  if (options.batches) gap.batches = said.slice(save + 1).filter(line => begun.get(line.i) === 'bulk').length;
  say(`${name}: ended with ${how}, ${hit}; ${said.length} calls had returned, ${inflight ? `one ${inflight.op.kind} had not` : 'none was running'}; since state.bin was last saved: ${gap.updates} calls, ${gap.KiB} KiB of log${options.batches ? `, ${gap.batches} long batches` : ''}; left: ${sizes(store)}`);
  if (how !== (round === 'closed' ? 0 : 'SIGKILL') || hit.startsWith('BAD')) { note('BAD the kill was not as planned', { name, how, hit }); continue; }
  if (round === 'gap' && gap.updates < CROSSING - BURST_FROM - 20) { note('BAD the build saved within the gap, so this is not what it is meant to test', { name, gap }); continue; }
  if (round === 'gap' && options.batches && !gap.batches) { note('BAD no long batch was in the log alone, so this is not what it is meant to test', { name, gap }); continue; }
  const tint = inflight?.op.kind === 'tint' ? inflight.op.args : null;
  if (tint) say(`${name}: call ${inflight.i} was in flight and sets state ${tint.k} to n ${tint.n}; the log names that state in: ${named(store, tint.k)}`);
  if ((round === 'begun' || round === 'written') && (inflight?.i !== call || !tint || named(store, tint.k).includes(`n ${call} `) !== (round === 'written'))) note('BAD the kill was not as planned', { name, call, inflight: inflight?.i });
  for (const [who, module] of [['build', BUILD], ['plain', PLAIN]]) {
    const copy = join(dir, `by-${who}`);
    clone(store, copy);
    const got = check(config, module, copy);
    say(`${name}: opened by ${who} in ${got.openMs} ms, peak ${got.peakMiB} MiB: ${fault(got) ?? 'every acknowledged call is there'}${got.rebuilt ? `; indexes registered again: ${got.rebuilt}` : ''}`);
    note(fault(got) ? `BAD ${round}, opened by ${who}` : `ok, ${round}, opened by ${who}${got.rebuilt ? ', an index had to be registered again' : ''}`, { name, hit, gap, ...got });
    if (fault(got) || !options.chain) continue;
    if (inflight) say(`${name}: opened by ${who}, call ${inflight.i} ${got.landed ? 'is there' : 'is not there'}`);
    // Each of the two takes over what this one opened and closed, works on it, and hands it back.
    for (const [by, other] of [['build', BUILD], ['plain', PLAIN]]) {
      const copy = join(dir, 'by-chain');
      rmSync(copy, { recursive: true, force: true });
      clone(join(dir, `by-${who}`), copy);
      const acks = join(dir, 'acks-chain');
      copyFileSync(config.acks, acks);
      if (inflight) appendFileSync(acks, `\n${JSON.stringify(got.landed && inflight.op.kind !== 'blob' ? { i: inflight.i, ok: got.landed } : { i: inflight.i, lost: true })}\n`);
      const next = { ...config, module: other, store: copy, acks, mark: undefined, dieAfter: undefined, dieBefore: undefined, dieUnsaid: undefined, until: (inflight?.i ?? last.i) + 60 };
      const wrote = spawnSync(...node('./writer.mjs', next, { encoding: 'utf8' }));
      const back = wrote.status === 0 ? check(next, module, copy) : { aborted: wrote.stderr.slice(0, 300) };
      const chain = `${round}, opened by ${who}, written by ${by}, opened by ${who}`;
      const state = /^state (\d+) of branch main/.exec(back.wrong ?? '')?.[1] ?? tint?.k;
      if (state !== undefined) say(`${name}: written by ${by}, opened by ${who}: ${fault(back) ?? 'right'}; the log names state ${state} in: ${named(copy, Number(state))}`);
      note(fault(back) ? `BAD ${chain}` : `ok, ${chain}`, { name, ...back });
    }
  }
  if (round === 'gap' && Number(options.damage)) {
    const grew = said.findLastIndex((line, i) => i && line.ok.idx !== said[i - 1].ok.idx);
    const [from, to] = [said[Math.max(0, save)].ok.log, said[Math.max(0, grew)].ok.log];
    if (grew <= save) note('BAD records.idx is not ahead of state.bin, so the damage would test nothing', { name, save, grew });
    else say(`${name}: records.idx was extended ${said[grew].i - said[Math.max(0, save)].i} calls after state.bin was saved; ${Number(options.damage)} damages to the ${to - from} bytes of log between`);
    const records = (grew > save ? fieldsOf(join(store, 'records.log'), from, to) : []).filter(record => record.payload);
    // The long ones hold batches and snapshots of a list, which later calls don't replace.
    const long = records.filter(record => record.payload > 1000);
    if (grew > save) say(`${name}: ${records.length} records there, ${long.length} of them with a payload of more than 1,000 bytes`);
    for (let n = 0; grew > save && n < Number(options.damage); n++) {
      const how = AIMS[n % AIMS.length];
      const { fields } = r.pick(long.length && r.int(3) ? long : records);
      const at = how === 'cut' || how === 'a page of zeros' ? from + r.int(to - from) : fields[how][0] + r.int(fields[how][1]);
      const bit = r.int(8);
      const [byBuild, byMain] = [['build', BUILD], ['main', realpathSync(options.main)]].map(([who, module]) => {
        const copy = join(dir, `by-${who}`);
        rmSync(copy, { recursive: true, force: true });
        clone(store, copy);
        const log = join(copy, 'records.log');
        if (how === 'cut') truncateSync(log, at);
        else {
          const file = openSync(log, 'r+');
          const page = Buffer.alloc(how === 'a page of zeros' ? Math.min(4096, to - at) : 1);
          if (how !== 'a page of zeros') { readSync(file, page, 0, 1, at); page[0] ^= 1 << bit; }
          writeSync(file, page, 0, page.length, at);
          closeSync(file);
        }
        const got = check(config, module, copy);
        return got.aborted ? 'the process aborts' : got.wrong ? `wrong data (${got.wrong.slice(0, 160)}; recovery() says ${JSON.stringify(got.recovery ?? null).slice(0, 200)})` : got.refused ? 'refused' : got.readError ? 'a read throws' : got.closeError ? 'close throws' : 'right';
      });
      const kind = text => text.split(' (')[0];
      const silent = kind(byBuild) === 'wrong data' || kind(byBuild) === 'the process aborts';
      // A damaged ID or sequence must never give a wrong state in silence. A damaged branch can on main too, for a state's newest change.
      const must = ['id', 'sequence'].includes(how);
      note(`${!silent ? 'ok, ' : UNCHECKED.includes(how) ? 'known limit, ' : must || kind(byMain) !== kind(byBuild) ? 'BAD ' : 'the same on main, '}log ${how === 'cut' || how === 'a page of zeros' ? how : `one bit of a record's ${how}`} where only records.idx is new: ${kind(byBuild)} by build, ${kind(byMain)} by main`, { name, at: at - from, of: to - from, bit, byBuild, byMain });
    }
  }
  if (round === 'gap' && options.batches) {
    // A store with a long batch has format version 2, which 0.4.0 refuses, so here the control is a log without its last calls.
    const copy = join(dir, 'by-forgets');
    clone(store, copy);
    truncateSync(join(copy, 'records.log'), said.at(-20).ok.log);
    const got = check(config, BUILD, copy);
    say(`${name}: control, the log without its last 19 calls: ${fault(got) ?? 'NOTHING FOUND'}`);
    note(got.wrong ? 'ok, the control loses data and the test says so' : 'BAD the control did not show the loss it must have', { name, ...got });
  } else if (round === 'gap' && options.forgets) {
    // 0.4.0 replays nothing, so a test that finds nothing wrong here could not see a loss.
    const copy = join(dir, 'by-forgets');
    clone(store, copy);
    const got = check({ ...config, kinds: config.kinds.filter(kind => kinds(load(realpathSync(options.forgets))).includes(kind)), views: views(load(realpathSync(options.forgets))) && config.views }, realpathSync(options.forgets), copy);
    say(`${name}: control, opened by a release that replays nothing: ${fault(got) ?? 'NOTHING FOUND'}`);
    note(got.wrong ? 'ok, the control loses data and the test says so' : 'BAD the control did not show the loss it must have', { name, ...got });
  }
}
for (const key of Object.keys(outcomes).sort()) console.log(`${String(outcomes[key]).padStart(6)}  ${key}`);
for (const one of bad) console.log(one);
rmSync(dir, { recursive: true, force: true });
process.exit(bad.length ? 1 : 0);
