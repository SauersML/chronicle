// Kills a host's store at the size where a build may save its state files less often than at each sync.
//   node large.mjs --build <package> --plain <package> [--forgets <0.4.0>] --dir <on a filesystem that clones files>
//     [--gib 6] [--size 1200] [--rounds gap,index,between,after,early,ops] [--times 1] [--chain] [--sets <MB of state.bin> [--batches]] [--damage <n>]
// With --sets the burst sets small states instead of appending to a list, so it makes no delta snapshot. `index` then means
// that state.bin is being written, since nothing changes the field indexes, and `between` does not exist.
// With --batches a list also gets a long batch now and then, in the burst and after it.
// With --damage the log of the round `gap` is also damaged n times where state.bin is older than records.idx: an open
// replays those state changes, though it may not check them first. It may refuse or throw, but not show less and stay silent.
// `--plain`, the release a host runs today, makes the store and closes it. `--build` opens a clone and works until it is
// killed. Clones of what is left are then opened by both, each in its own process, and compared with what was acknowledged.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { lines, replay } from './acks.mjs';
import { BURST_FROM, kinds, load, rng, views } from './model.mjs';

const { values: options } = parseArgs({ options: { build: { type: 'string' }, plain: { type: 'string' }, forgets: { type: 'string' }, dir: { type: 'string' },
  gib: { type: 'string', default: '6' }, size: { type: 'string', default: '1200' }, rounds: { type: 'string', default: 'gap,index,between,after,early,ops' }, times: { type: 'string', default: '1' }, chain: { type: 'boolean', default: false }, sets: { type: 'string' }, batches: { type: 'boolean', default: false }, damage: { type: 'string', default: '0' } } });
if (options.sets && options.rounds.includes('between')) throw new Error('--sets has no round `between`');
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
const first = { ...common, module: PLAIN, seed: 0, store: base, acks: join(dir, 'base-acks'), until: 0, create: true };
const { status } = spawnSync(...node('./writer.mjs', first, { stdio: 'inherit' }));
if (status !== 0) throw new Error(`making the store ended with ${status}`);
common.base = lines(first).find(line => line.made).made;
if (common.crowd) common.crowd.branches = lines(first).find(line => line.made).crowd;
say(`made by plain: ${sizes(base)}`);
// The file whose writing the round `index` watches, and whose change shows that a save is through.
const WATCHED = options.sets ? 'state.bin' : 'state-indexes.bin';
const indexSize = statSync(join(base, WATCHED)).size;

const check = (config, module, store) => {
  const { status, signal, stdout, stderr } = spawnSync(...node('./check.mjs', { ...config, module, copy: store, killed: true }, { encoding: 'utf8', maxBuffer: 1 << 26 }));
  return status === 0 ? JSON.parse(stdout) : { aborted: `${signal ?? status} ${stderr.slice(0, 300)}` };
};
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
if (!(CROSSING > BURST_FROM + 100)) throw new Error('this build saves the state files at nearly every sync, or never in the burst: nothing here would test what it is for');
for (let time = 1; time <= Number(options.times); time++) for (const round of options.rounds.split(',')) {
  const r = rng(`${round}/${time}`, 0);
  const name = `${round} ${time}`;
  const store = join(dir, 'store');
  const mark = join(dir, 'mark');
  for (const old of ['store', 'mark', 'acks', 'by-build', 'by-plain', 'by-forgets']) rmSync(join(dir, old), { recursive: true, force: true });
  clone(base, store);
  const config = { ...common, module: BUILD, seed: time, store, acks: join(dir, 'acks'), until: BURST_FROM + BURST + 400, create: false };
  if (round === 'gap') config.dieAfter = CROSSING - 1 - r.int(8);
  else config.mark = { file: mark, at: round === 'early' ? BURST_FROM : round === 'ops' ? BURST_FROM + BURST : CROSSING };
  const child = spawn(...node('./writer.mjs', config, { stdio: ['ignore', 'ignore', 'inherit'] }));
  const ended = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal ?? code)));
  let hit = 'by itself, between two calls';
  if (round !== 'gap') {
    let left = false;
    ended.then(() => { left = true; });
    while (!existsSync(mark) && !left) await new Promise(resolve => setTimeout(resolve, 2));
    if (round === 'early' || round === 'ops') {
      const ms = r.int(round === 'early' ? 4000 : 9000);
      await new Promise(resolve => setTimeout(resolve, ms));
      hit = `${ms} ms after the ${round === 'early' ? 'first append' : 'burst'}`;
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
  if (how !== 'SIGKILL' || hit.startsWith('BAD')) { note('BAD the kill was not as planned', { name, how, hit }); continue; }
  if (round === 'gap' && gap.updates < CROSSING - BURST_FROM - 20) { note('BAD the build saved within the gap, so this is not what it is meant to test', { name, gap }); continue; }
  if (round === 'gap' && options.batches && !gap.batches) { note('BAD no long batch was in the log alone, so this is not what it is meant to test', { name, gap }); continue; }
  for (const [who, module] of [['build', BUILD], ['plain', PLAIN]]) {
    const copy = join(dir, `by-${who}`);
    clone(store, copy);
    const got = check(config, module, copy);
    say(`${name}: opened by ${who} in ${got.openMs} ms, peak ${got.peakMiB} MiB: ${fault(got) ?? 'every acknowledged call is there'}${got.rebuilt ? `; indexes registered again: ${got.rebuilt}` : ''}`);
    note(fault(got) ? `BAD ${round}, opened by ${who}` : `ok, ${round}, opened by ${who}${got.rebuilt ? ', an index had to be registered again' : ''}`, { name, hit, gap, ...got });
    if (fault(got) || !options.chain) continue;
    // The other one takes over what this one opened and closed, works on it, and hands it back.
    const other = who === 'build' ? PLAIN : BUILD;
    const acks = join(dir, `acks-${who}`);
    copyFileSync(config.acks, acks);
    if (inflight) appendFileSync(acks, `\n${JSON.stringify(got.landed && inflight.op.kind !== 'blob' ? { i: inflight.i, ok: got.landed } : { i: inflight.i, lost: true })}\n`);
    const next = { ...config, module: other, store: copy, acks, mark: undefined, dieAfter: undefined, until: (inflight?.i ?? last.i) + 60 };
    const wrote = spawnSync(...node('./writer.mjs', next, { encoding: 'utf8' }));
    const back = wrote.status === 0 ? check(next, module, copy) : { aborted: wrote.stderr.slice(0, 300) };
    const chain = `${round}, opened by ${who}, written by ${who === 'build' ? 'plain' : 'build'}, opened by ${who}`;
    note(fault(back) ? `BAD ${chain}` : `ok, ${chain}`, { name, ...back });
  }
  if (round === 'gap' && Number(options.damage)) {
    const grew = said.findLastIndex((line, i) => i && line.ok.idx !== said[i - 1].ok.idx);
    const [from, to] = [said[Math.max(0, save)].ok.log, said[Math.max(0, grew)].ok.log];
    if (grew <= save) note('BAD records.idx is not ahead of state.bin, so the damage would test nothing', { name, save, grew });
    else say(`${name}: records.idx was extended ${said[grew].i - said[Math.max(0, save)].i} calls after state.bin was saved; ${Number(options.damage)} damages to the ${to - from} bytes of log between`);
    for (let n = 0; grew > save && n < Number(options.damage); n++) {
      const how = ['one bit flipped', 'one bit flipped', 'a page of zeros', 'one bit flipped', 'cut'][n % 5];
      const at = from + r.int(to - from);
      const bit = r.int(8);
      const [byBuild, byPlain] = [['build', BUILD], ['plain', PLAIN]].map(([who, module]) => {
        const copy = join(dir, `by-${who}`);
        rmSync(copy, { recursive: true, force: true });
        clone(store, copy);
        const log = join(copy, 'records.log');
        if (how === 'cut') truncateSync(log, at);
        else {
          const file = openSync(log, 'r+');
          const page = Buffer.alloc(how === 'one bit flipped' ? 1 : Math.min(4096, to - at));
          if (how === 'one bit flipped') { readSync(file, page, 0, 1, at); page[0] ^= 1 << bit; }
          writeSync(file, page, 0, page.length, at);
          closeSync(file);
        }
        const got = check(config, module, copy);
        return got.aborted ? 'the process aborts' : got.wrong ? `wrong data (${got.wrong.slice(0, 160)})` : got.refused ? 'refused' : got.readError ? 'a read throws' : got.closeError ? 'close throws' : 'right';
      });
      const kind = text => text.split(' (')[0];
      const silent = kind(byBuild) === 'wrong data' || kind(byBuild) === 'the process aborts';
      note(`${silent && kind(byPlain) !== kind(byBuild) ? 'BAD ' : silent ? 'the same on plain, ' : 'ok, '}log ${how} where only records.idx is new: ${kind(byBuild)} by build, ${kind(byPlain)} by plain`, { name, at: at - from, of: to - from, bit, byBuild, byPlain });
    }
  }
  if (round === 'gap' && options.forgets) {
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
