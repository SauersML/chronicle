// Asks a tool that looks before the first open whether promised records are gone, on real stores with many kinds of damage.
//   node look.mjs --tool <missing.py> --dir <folder> [--cases 4000] [--keep <folder>] <name>=<package> ...
// The truth comes from the log as it was written (truth.mjs). Whether a store is refused comes from the build itself.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ANSWERS, ask, counts, gone, unclear, walk } from './truth.mjs';

const load = where => createRequire(join(realpathSync(where), 'package.json'))(realpathSync(where)).JsStore;
const dice = (...key) => createHash('sha256').update(key.join('/')).digest().readUInt32LE(0) / 2 ** 32;
const FILES = ['branches.bin', 'state.bin', 'state-indexes.bin'];

if (process.argv[2] === '--write') {
  // Five syncs are kept with the files they saved. What follows the last one was never promised.
  const [, , , where, path, seed, saves] = process.argv, store = load(where).openOrCreate({ path });
  const roll = (...key) => dice(seed, ...key);
  store.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 5, fullSnapshotEvery: 20 });
  store.registerState({ id: 'whole', strategy: 'snapshot' });
  const write = (n, most) => {
    const text = 'made up '.repeat(1 + Math.floor(roll('long', n) ** 4 * most)), kind = Math.floor(roll('kind', n) * 10);
    if (kind < 5) store.appendToStateJson('messages', { n, text }); else if (kind < 6) store.setStateJson('whole', { n, text }); else if (kind < 9) store.appendJson('made-up/journal', { n, text }); else store.append('made-up/raw', roll('none', n) < 0.4 ? Buffer.alloc(0) : Buffer.from(text));
  };
  let n = 0;
  for (const name of ['one', 'two']) { for (let i = 0; i < 4; i++) write(n++, 40); store.createBranch(name); store.switchBranch(name); }
  for (let save = 0; save < 5; save++) {
    for (let i = 0; i < 12; i++) { if (roll('move', n) < 0.3) store.switchBranch(['main', 'one', 'two'][Math.floor(roll('to', n) * 3)]); write(n++, 2500); }
    store.sync();
    mkdirSync(join(saves, `${save}`), { recursive: true });
    for (const file of FILES) if (existsSync(join(path, file))) cpSync(join(path, file), join(saves, `${save}`, file));
    writeFileSync(join(saves, `${save}`, 'size'), String(readFileSync(join(path, 'records.log')).length));
  }
  for (let i = 0; i < 8; i++) write(n++, 2500);
  process.kill(process.pid, 'SIGKILL');
}

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { tool: { type: 'string' }, dir: { type: 'string' }, cases: { type: 'string', default: '4000' }, keep: { type: 'string' }, lives: { type: 'string', default: '8' } } });
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `look-${process.pid}`), me = fileURLToPath(import.meta.url);
mkdirSync(DIR);
const wipe = path => { if (!path.startsWith(`${DIR}/`)) throw new Error(`not mine: ${path}`); rmSync(path, { recursive: true, force: true }); };

/** Damages the log. Promised is what the sync had put onto the disk, the rest was only written. */
const KINDS = {
  'no damage': log => log,
  'cut off': (log, { spot }) => log.subarray(0, spot),
  'zeros to the end': (log, { spot }) => Buffer.concat([log.subarray(0, spot), Buffer.alloc(log.length - spot)]),
  'zeros to the end, and longer': (log, { spot, roll }) => Buffer.concat([log.subarray(0, spot), Buffer.alloc(log.length - spot + Math.floor(roll('more') * 9000))]),
  'one page of zeros': (log, { spot }) => zero(log, spot - spot % 4096, 4096),
  'one sector of zeros': (log, { spot }) => zero(log, spot - spot % 512, 512),
  'half of the last pages are zeros': (log, { spot, roll }) => { for (let page = spot - spot % 4096; page < log.length; page += 4096) if (roll('page', page) < 0.5) zero(log, page, 4096); return log; },
  'a front, then a hole': (log, { record, roll }) => { const from = record.named - 2 + Math.floor(roll('into') * 9), long = [512 - from % 512, 4096 - from % 4096, 4096, record.end - from, Math.floor(roll('long') * (record.end - from))][Math.floor(roll('how') * 5)]; return zero(log, from, long); },
  'a front, a hole, and the log ends with this record': (log, { record, roll }) => { const from = record.named - 2 + Math.floor(roll('into') * 9), long = [512 - from % 512, 4096 - from % 4096, Math.floor(roll('long') * (record.end - from))][Math.floor(roll('how') * 3)]; return zero(log.subarray(0, record.end - Math.floor(roll('short') * 2) * Math.floor(roll('less') * 60)), from, long); },
  'one wrong byte': (log, { spot }) => { log[Math.min(spot, log.length - 1)] ^= 0x5a; return log; },
};
const zero = (log, at, long) => { log.fill(0, Math.min(at, log.length), Math.min(at + long, log.length)); return log; };

const tally = {}, wrong = [], count = (name, what) => { tally[name] ??= {}; tally[name][what] = (tally[name][what] ?? 0) + 1; };
for (const [name, where] of positionals.map(one => one.split('='))) {
  const JsStore = load(where), lives = Number(o.lives);
  for (let life = 0; life < lives; life++) {
    const store = join(DIR, 'store'), saves = join(DIR, 'saves');
    const wrote = spawnSync(process.execPath, [me, '--write', where, store, `${name}-${life}`, saves], { encoding: 'utf8' });
    if (wrote.signal !== 'SIGKILL') throw new Error(`the writer ended with ${wrote.status}: ${wrote.stderr.slice(-600)}`);
    const written = readFileSync(join(store, 'records.log')), records = walk(written);
    if (records.at(-1).end !== written.length) throw new Error('premise: the log as written is whole');
    for (let n = 0; n < Number(o.cases) / lives; n++) {
      const roll = (...key) => dice(name, life, n, ...key), save = Math.floor(roll('save') * 5), size = Number(readFileSync(join(saves, `${save}`, 'size'), 'utf8'));
      const promised = records.filter(one => one.end <= size);
      // The log went on after that save, by nothing, by some whole records, or up to the middle of one.
      const behind = records.filter(one => one.end > size), until = behind.length && roll('on') < 0.6 ? behind[Math.floor(roll('until') * Math.min(behind.length, 14))] : null;
      const long = until ? until.at + Math.floor(roll('torn') * 1.5 * (until.end - until.at)) : size, had = Buffer.from(written.subarray(0, Math.min(long, until?.end ?? size)));
      // Most damage is near the end of what was promised.
      const near = promised.slice(-6).concat(behind.filter(one => one.at < had.length).slice(0, 6)), record = near[Math.floor(roll('which') * near.length)];
      const spot = roll('far') < 0.15 ? Math.floor(roll('spot') * had.length) : record.at + Math.floor(roll('spot') * (Math.min(record.end, had.length) - record.at));
      const kind = Object.keys(KINDS)[Math.floor(roll('kind') * Object.keys(KINDS).length)], left = KINDS[kind](Buffer.from(had), { spot, record, roll });
      // state.bin may be older than branches.bin: a build that saves it less often leaves it so.
      const path = join(DIR, 'case'), older = Math.min(save, Math.floor(roll('state') * (save + 1)));
      mkdirSync(path);
      cpSync(join(store, 'MANIFEST'), join(path, 'MANIFEST'));
      if (existsSync(join(store, 'blobs'))) cpSync(join(store, 'blobs'), join(path, 'blobs'), { recursive: true });
      cpSync(join(saves, `${save}`, 'branches.bin'), join(path, 'branches.bin'));
      for (const file of FILES.slice(1)) if (existsSync(join(saves, `${older}`, file))) cpSync(join(saves, `${older}`, file), join(path, file));
      writeFileSync(join(path, 'records.log'), left);

      const lost = gone(promised, written, left), said = ask(o.tool, path);
      if (o.keep) cpSync(path, `${path}-as-left`, { recursive: true });
      let refuses = null, opened = null;
      try { opened = JsStore.open({ path }); opened.close(); } catch (error) { refuses = error.message.replaceAll(path, 'PATH'); }
      const want = /with valid records after it/.test(refuses ?? '') ? 2 : lost.length ? 1 : 0, right = !said.changed && ((said.says === want && (want !== 1 || counts(said, lost.length, unclear(left)) !== 'wrong')) || (said.says === 2 && unclear(left)));
      // The head of a record has no checksum. A record that is there with another head is neither whole nor gone, so nobody is judged by it.
      const altered = promised.filter(one => !lost.includes(one) && !written.subarray(one.at, one.end).equals(left.subarray(one.at, one.end)));
      if (altered.length) { count(name, `not judged, the head of a promised record reads as another${altered.some(one => one.empty && !one.shell && walk(left).find(now => now.at === one.at)?.shell) ? ' (an empty raw one, now an empty JSON one)' : ''}: ${typeof said.says === 'number' ? ANSWERS[said.says] : said.says}`); wipe(path); wipe(`${path}-as-left`); continue; }
      const truth = want === 2 ? 'refused, whole records behind the damage' : want ? 'promised records gone' : 'nothing promised gone';
      count(name, `${truth}${refuses && want === 1 ? ' (refused)' : refuses && !want ? ` (refused: ${refuses.replace(/\d+/g, 'N').slice(0, 110)})` : ''}: ${typeof said.says === 'number' ? ANSWERS[said.says] : said.says}${want === 1 && said.says === 1 ? `, the number ${counts(said, lost.length, unclear(left))}` : ''}${right ? '' : '   <- WRONG'}`);
      if (said.changed) count(name, 'THE TOOL CHANGED SOMETHING');
      const note = (what, text) => { wrong.push(what); if (wrong.length <= 40) console.log(`WRONG: ${name}, life ${life}, case ${n}, ${kind}: ${what} | the tool: ${text} | the build: ${refuses ?? 'opens'}`); if (o.keep && wrong.length <= 12) cpSync(`${path}-as-left`, join(o.keep, `look-${name}-${life}-${n}`), { recursive: true }); };
      if (!right) note(`${truth}, ${lost.length} of ${promised.length} promised`, said.text);
      // Once a build has opened it: nothing promised was gone, so nobody may hear that something is.
      if (!refuses) {
        const later = ask(o.tool, path), ok = lost.length ? true : later.says === 0 || (later.says === 2 && unclear(readFileSync(join(path, 'records.log'))));
        count(name, `after an open and a close, ${truth}: ${typeof later.says === 'number' ? ANSWERS[later.says] : later.says}${ok ? '' : '   <- WRONG'}`);
        if (!ok) note('after an open and a close, nothing promised gone', later.text);
      }
      wipe(path); wipe(`${path}-as-left`);
    }
    wipe(store); wipe(saves);
  }
}
for (const [name, all] of Object.entries(tally)) { console.log(`\n${name}:`); for (const [what, n] of Object.entries(all).sort()) console.log(`${String(n).padStart(7)}  ${what}`); }
console.log(wrong.length ? `\nTHE TOOL IS WRONG in ${wrong.length} cases` : '\nthe tool is right in every case');
wipe(join(DIR, 'case'));
process.exitCode = wrong.length ? 1 : 0;
