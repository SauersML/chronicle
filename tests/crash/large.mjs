// Kills a host's store at the size where a build may save its state files less often than at each sync.
//   node large.mjs --build <package> --plain <package> [--forgets <0.4.0>] --dir <on a filesystem that clones files>
//     [--gib 6] [--size 1200] [--rounds gap,index,between,after,early,ops] [--times 1] [--chain]
// `--plain`, the release a host runs today, makes the store and closes it. `--build` opens a clone and works until it is
// killed. Clones of what is left are then opened by both, each in its own process, and compared with what was acknowledged.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { lines, replay } from './acks.mjs';
import { BURST_FROM, kinds, load, rng, views } from './model.mjs';

const { values: options } = parseArgs({ options: { build: { type: 'string' }, plain: { type: 'string' }, forgets: { type: 'string' }, dir: { type: 'string' },
  gib: { type: 'string', default: '6' }, size: { type: 'string', default: '1200' }, rounds: { type: 'string', default: 'gap,index,between,after,early,ops' }, times: { type: 'string', default: '1' }, chain: { type: 'boolean', default: false } } });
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
  kinds: kinds(made[0]).filter(kind => kinds(made[1]).includes(kind)) };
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
say(`made by plain: ${sizes(base)}`);
const indexSize = statSync(join(base, 'state-indexes.bin')).size;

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
      const [state, index] = ['state.bin', 'state-indexes.bin'].map(file => join(store, file));
      const was = [ino(state), ino(index)];
      const share = 0.05 + r.next() * 0.9;
      const end = Date.now() + 60_000;
      for (;;) {
        if (Date.now() > end) { hit = 'BAD the save never came'; break; }
        if (round === 'between' && ino(state) !== was[0]) { hit = ino(index) === was[1] ? 'state.bin new, state-indexes.bin old' : 'missed: both are new'; break; }
        if (round === 'after' && ino(index) !== was[1]) { hit = 'both are new'; break; }
        if (round === 'index') {
          const size = Math.max(0, ...readdirSync(store).filter(file => file.startsWith('.chronicle-checkpoint-')).map(file => { try { return statSync(join(store, file)).size; } catch { return 0; } }));
          if (size >= indexSize * share) { hit = `${size} bytes into the new state-indexes.bin of about ${indexSize}`; break; }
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
  say(`${name}: ended with ${how}, ${hit}; ${said.length} calls had returned, ${inflight ? `one ${inflight.op.kind} had not` : 'none was running'}; since state.bin was last saved: ${gap.updates} calls, ${gap.KiB} KiB of log; left: ${sizes(store)}`);
  if (how !== 'SIGKILL' || hit.startsWith('BAD')) { note('BAD the kill was not as planned', { name, how, hit }); continue; }
  if (round === 'gap' && gap.updates < CROSSING - BURST_FROM - 20) { note('BAD the build saved within the gap, so this is not what it is meant to test', { name, gap }); continue; }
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
