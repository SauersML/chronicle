// The last record of a log stops at every single byte of its head, and zeros follow. What does each build make of it?
//   node halfrecord.mjs --dir <folder> --tail <zerotail.py> <name>=<package> ...      the first package writes the stores
//   --clean <name,name>   these builds repair such records, so none may be left in them
//   --mark <bytes>        the same around this place of the log, where a build that reads through a buffer fills it again
// RECORD_JOURNAL=<record-journal.js of the framework> asks the framework's own journal as well, which a host loads when it starts.
//   node halfrecord.mjs --dir <folder> --tail <zerotail.py> --kept <folder of kept images> --drive <drive.mjs> <name>=<package> ...
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const JOURNAL = 'made-up/journal';
const { RecordJournal } = process.env.RECORD_JOURNAL ? await import(pathToFileURL(process.env.RECORD_JOURNAL)) : {};
const load = where => createRequire(join(realpathSync(where), 'package.json'))(realpathSync(where)).JsStore;
/** Every whole record: where it begins, where the name of its type ends, where it ends, and the rest that matters. */
function records(log) {
  const all = [];
  for (let at = 0; at + 40 <= log.length && log.toString('latin1', at, at + 4) === 'REC\0';) {
    const name = log.readUInt16LE(at + 38), named = at + 40 + name;
    if (named + 5 > log.length) break;
    const length = log.readUInt32LE(named + 1);
    let spot = named + 5 + length;
    for (let n = 0; n < 2 && spot + 2 <= log.length; n++) spot += 2 + 8 * log.readUInt16LE(spot);
    if (spot + 4 > log.length) break;
    all.push({ at, named, end: spot + 4, type: log.toString('latin1', at + 40, named), id: Number(log.readBigUInt64LE(at + 6)), length });
    at = spot + 4;
  }
  return all;
}
/** How many empty records were synced, so they are no surprise. */
const looked = { synced: Number(process.env.SYNCED_EMPTY ?? 0) };
/** Opens a store and says what it holds, then writes to it, and opens it once more. */
function look(JsStore, path) {
  const seen = {};
  const tell = (store, into) => {
    for (const id of ['messages', 'whole']) try { into[id] = JSON.stringify(store.getStateJson(id)); } catch (error) { into[id] = `UNREADABLE: ${error.message}`; }
    if (RecordJournal) try { into.loads = `${new RecordJournal(store, { type: JOURNAL }).load().entries.length} entries`; } catch (error) { into.loads = `STOPS: ${error.message}`; }
    into.journal = store.getRecordIdsByType(JOURNAL).map(id => { const { payload } = store.getRecord(id); try { return JSON.parse(payload).n; } catch { return `UNREADABLE (${payload.length} bytes)`; } }).join(' ');
  };
  let store;
  try { store = JsStore.open({ path }); } catch (error) { return { refuses: error.message.replaceAll(path, 'PATH') }; }
  try {
    tell(store, seen);
    seen.raw = store.getRecordIdsByType('made-up/raw').length;
    seen.empty = records(readFileSync(join(path, 'records.log'))).filter(one => one.length === 0).slice(looked.synced).map(one => one.type || '(no type)').join(' ');
    store.close();
    cpSync(path, `${path}-opened`, { recursive: true });
    store = JsStore.open({ path });
    store.appendToStateJson('messages', { n: 'later' }); store.appendJson(JOURNAL, { n: 'later' }); store.sync(); store.close();
    seen.later = {};
    store = JsStore.open({ path }); tell(store, seen.later); store.close();
  } catch (error) { seen.fails = error.message; }
  return seen;
}

if (process.argv[2] === '--write') {
  const [, , , where, path, last] = process.argv, store = load(where).openOrCreate({ path });
  store.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 100 });
  store.registerState({ id: 'whole', strategy: 'snapshot' });
  for (let n = 0; n < 5; n++) { store.appendToStateJson('messages', { n, text: 'made up '.repeat(n + 3) }); store.setStateJson('whole', { n }); store.appendJson(JOURNAL, { n }); }
  const pad = Number(process.env.PAD_TO ?? 0), size = () => statSync(join(path, 'records.log')).size;
  if (pad) {
    // A plain record takes 53 bytes, the name of its type and its content. The last one fills up to the byte.
    const over = 53 + 'made-up/filler'.length;
    while (pad - size() > 130_000) store.append('made-up/filler', Buffer.alloc(60_000, 'made up '));
    store.append('made-up/filler', Buffer.alloc(pad - size() - over, 'made up '));
    if (size() !== pad) throw new Error(`premise: the log is ${size()} bytes, not ${pad}`);
  }
  if (last === 'a raw one, behind an empty raw one that was synced') store.append('made-up/raw', Buffer.alloc(0));
  store.sync();
  console.log(readFileSync(join(path, 'records.log')).length);
  if (last === 'a journal entry') store.appendJson(JOURNAL, { n: 'last', text: 'made up '.repeat(9) });
  if (last.startsWith('a raw one')) store.append('made-up/raw', Buffer.from('made up '.repeat(9)));
  if (last === 'a message') store.appendToStateJson('messages', { n: 'last', text: 'made up '.repeat(9) });
  if (last === 'a promised journal entry') { store.appendJson(JOURNAL, { n: 'last', text: 'made up '.repeat(9) }); store.sync(); }
  if (last === 'a whole state') store.setStateJson('whole', { n: 'last', text: 'made up '.repeat(9) });
  process.kill(process.pid, 'SIGKILL');
}
if (process.argv[2] === '--later') {
  const store = load(process.argv[3]).open({ path: process.argv[4] });
  store.appendJson(JOURNAL, { n: 'later', text: 'later' }); store.sync(); store.close();
  process.exit(0);
}
if (process.argv[2] === '--look') {
  const JsStore = load(process.argv[3]);
  writeFileSync(process.argv[5], JSON.stringify(readFileSync(process.argv[4], 'utf8').split('\n').filter(Boolean).map(path => look(JsStore, path))));
  process.exit(0);
}

const { values: o, positionals } = parseArgs({ allowPositionals: true, options: { dir: { type: 'string' }, tail: { type: 'string' }, kept: { type: 'string' }, drive: { type: 'string' }, clean: { type: 'string', default: '' }, mark: { type: 'string' } } });
const CLEAN = o.clean.split(',').filter(Boolean);
for (const name of CLEAN) if (!positionals.some(one => one.startsWith(`${name}=`))) throw new Error(`--clean names ${name}, which is no build here`);
mkdirSync(o.dir, { recursive: true });
const DIR = join(realpathSync(o.dir), `half-${process.pid}`), me = fileURLToPath(import.meta.url), builds = positionals.map(one => one.split('='));
mkdirSync(DIR);
const run = (command, args) => spawnSync(command, args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const tail = (path, ...more) => { if (more.length) writeFileSync(join(path, 'THIS-IS-A-COPY'), ''); return run('python3', ['-I', o.tail, path, ...more]); };
const gone = path => { if (!path.startsWith(`${DIR}/`)) throw new Error(`not mine: ${path}`); rmSync(path, { recursive: true, force: true }); };
let emptyOnes = 0;
/** All these stores, looked at by one build in one process. */
const looks = (where, paths) => {
  const list = join(DIR, 'list'), out = join(DIR, 'out');
  writeFileSync(list, paths.join('\n')); writeFileSync(out, '');
  const child = spawnSync(process.execPath, [me, '--look', where, list, out], { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, SYNCED_EMPTY: String(emptyOnes) } });
  if (child.status !== 0) throw new Error(`the looking process ended with ${child.signal ?? child.status}: ${child.stderr.slice(-600)}`);
  return JSON.parse(readFileSync(out, 'utf8'));
};
let red = 0;
const say = text => console.log(text);
const ranges = list => list.reduce((all, n) => { const last = all.at(-1); if (last && last[1] === n - 1) last[1] = n; else all.push([n, n]); return all; }, []).map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', ');

/** The unfinished record lies across a border of the reader's buffer, moved over it byte by byte. */
if (o.mark) for (const last of ['a journal entry', 'a message']) {
  const mark = Number(o.mark), cases = [];
  for (let back = 0; back < 75; back++) {
    const store = join(DIR, 'store');
    const wrote = spawnSync(process.execPath, [me, '--write', builds[0][1], store, last], { encoding: 'utf8', env: { ...process.env, PAD_TO: String(mark - back) } });
    if (wrote.signal !== 'SIGKILL') throw new Error(`the writer ended with ${wrote.status}: ${wrote.stderr.slice(-500)}`);
    const promised = Number(wrote.stdout.trim()), record = records(readFileSync(join(store, 'records.log'))).at(-1);
    if (record.at !== promised || promised !== mark - back) throw new Error(`premise: the last record begins at ${record.at}, not at ${mark - back}`);
    const named = record.named - record.at;
    for (const from of [5, named]) for (const behind of [5000, 0]) {
      const path = join(DIR, `mark-${back}-${from}-${behind}`);
      cpSync(store, path, { recursive: true });
      // Without zeros behind it, the file ends where the empty record does: 13 bytes behind the name of its type.
      truncateSync(join(path, 'records.log'), promised + from); truncateSync(join(path, 'records.log'), promised + named + 13 + behind);
      cases.push([path, `begins ${back} bytes before, zeros from its byte ${from}, ${behind} bytes behind it`, `ends ${named + 13 - back} bytes behind it`]);
    }
    gone(store);
  }
  say(`\n=== around byte ${mark}: the last record is ${last}, ${cases.length} stores`);
  for (const [name, where] of builds) {
    const paths = cases.map(([from]) => { const path = `${from}-${name}`; cpSync(from, path, { recursive: true }); return path; }), seen = looks(where, paths);
    let left = 0, bad = 0;
    seen.forEach((one, n) => {
      const entries = one.journal?.replace(/ ?UNREADABLE \(\d+ bytes\)/g, '');
      if (one.refuses || one.fails || entries !== '0 1 2 3 4' || one.whole !== '{"n":4}' || one.messages?.startsWith('UN') || JSON.parse(one.messages).length !== 5 || !one.later?.journal.endsWith('later')) { if (bad++ < 5) say(`${name}: PROMISED DATA OTHERWISE, ${cases[n][1]}: ${JSON.stringify(one).slice(0, 400)}`); }
      else if (one.empty) { if (CLEAN.includes(name) && left < 5) say(`${name}: LEAVES AN UNFINISHED RECORD, ${cases[n][1]}, ${cases[n][2]}`); left++; }
    });
    say(`${name}: ${seen.length} stores looked at, an unfinished record left in ${left}, bad ${bad}`);
    if (bad || (left && CLEAN.includes(name)) || !seen.length) red++;
    for (const path of paths) gone(path);
    for (const path of paths) if (existsSync(`${path}-opened`)) gone(`${path}-opened`);
  }
  for (const [path] of cases) gone(path);
}

if (!o.kept && !o.mark) for (const last of ['a journal entry', 'a message', 'a whole state', 'a raw one, behind an empty raw one that was synced']) {
  const synced = last.startsWith('a raw one') ? 1 : 0;
  const store = join(DIR, 'store');
  emptyOnes = synced;
  const wrote = run(process.execPath, [me, '--write', builds[0][1], store, last]);
  if (wrote.signal !== 'SIGKILL') throw new Error(`the writer ended with ${wrote.status}: ${wrote.stderr.slice(-500)}`);
  const promised = Number(wrote.stdout.trim()), log = readFileSync(join(store, 'records.log')), all = records(log), record = all.at(-1);
  if (record.at !== promised || record.end !== log.length) throw new Error(`premise: one record behind the sync, ${promised}, ${JSON.stringify(record)}, ${log.length}`);
  const body = record.named - record.at + 5;
  say(`\n=== the last record is ${last}, never synced: ${log.length - promised} bytes, its type ends at byte ${record.named - record.at}, its content begins at ${body}`);
  const spots = Array.from({ length: body + 12 }, (_, n) => n), older = [];
  for (const [name, where] of builds) {
    const paths = spots.map(n => {
      const path = join(DIR, `${name}-${n}`);
      cpSync(store, path, { recursive: true });
      truncateSync(join(path, 'records.log'), promised + n); truncateSync(join(path, 'records.log'), log.length + 5000);
      return path;
    });
    const seen = looks(where, paths), kinds = new Map();
    const right = { journal: '0 1 2 3 4', messages: 5, whole: '{"n":4}' };
    seen.forEach((one, n) => {
      const parts = [];
      if (one.refuses) parts.push(`REFUSES to open: ${one.refuses.slice(0, 160)}`);
      else {
        if (one.fails) parts.push(`FAILS after opening: ${one.fails.slice(0, 160)}`);
        const entries = one.journal.replace(/ ?UNREADABLE \(\d+ bytes\)/g, '');
        if (entries !== right.journal || one.whole !== right.whole || (one.messages.startsWith('UN') ? one.messages : JSON.parse(one.messages).length) !== right.messages) parts.push(`PROMISED DATA OTHERWISE: journal ${one.journal}, whole ${one.whole?.slice(0, 90)}, messages ${one.messages?.slice(0, 90)}`);
        if (one.raw < synced) parts.push('THE PROMISED EMPTY RAW RECORD IS GONE');
        if (one.journal.includes('UNREADABLE')) parts.push(`an empty journal entry that can't be read${one.later?.journal.includes('UNREADABLE') ? ', and it stays after more was written' : ''}`);
        if (one.loads?.startsWith('STOPS')) parts.push(`the framework's journal doesn't load: ${one.loads.slice(7)}`);
        if (!one.journal.includes('UNREADABLE') && one.empty) parts.push(`an empty record that nobody wrote, of another type`);
        if (one.later && !one.later.journal.endsWith('later')) parts.push('WHAT IS WRITTEN LATER IS NOT THERE');
      }
      const kind = parts.join('; ') || 'as if the record had never been begun';
      kinds.set(kind, [...(kinds.get(kind) ?? []), n]);
    });
    for (const [kind, list] of kinds) { say(`${name}: zeros from byte ${ranges(list)} of the record: ${kind}`); if (/[A-Z]{6}/.test(kind)) red++; }
    // The way out, for a store that no program has opened yet, for one that was opened once, and for one that went on.
    // Behind the byte that says raw, zeros make a record that can't be told from an empty raw one that was meant. There the tool has to keep its hands off.
    const twin = synced ? record.named - record.at + 1 : -1;
    const hit = seen.map((one, n) => (n !== twin && (one.journal?.includes('UNREADABLE') || one.empty) ? n : -1)).filter(n => n >= 0);
    if (hit.length && CLEAN.includes(name)) { red++; say(`${name}: LEAVES AN UNFINISHED RECORD where it should repair it: from byte ${ranges(hit)}`); }
    if (twin >= 0 && seen[twin].raw > synced) {
      const path = join(DIR, `${name}-twin`);
      cpSync(store, path, { recursive: true }); truncateSync(join(path, 'records.log'), promised + twin); truncateSync(join(path, 'records.log'), log.length + 5000);
      const said = tail(path, '--cut').stdout.trim();
      say(`${name}: from byte ${twin} the unfinished one stays, since it looks like one that was meant; the tool says ${said.slice(0, 60)}`);
      if (!said.startsWith('NO')) red++;
    }
    const after = { fresh: [], opened: [], 'went on': [] }, said = {};
    for (const n of hit) for (const state of ['fresh', 'opened', 'went on']) {
      const path = join(DIR, `${name}-${n}-try-${state.replace(' ', '-')}`);
      if (state === 'fresh') { cpSync(store, path, { recursive: true }); truncateSync(join(path, 'records.log'), promised + n); truncateSync(join(path, 'records.log'), log.length + 5000); } else cpSync(state === 'opened' ? `${paths[n]}-opened` : paths[n], path, { recursive: true });
      const cut = tail(path, state === 'went on' ? '--hide' : '--cut'), word = cut.stdout.includes('CUT:') ? 'cuts' : cut.stdout.includes('HIDDEN:') ? 'hides' : cut.stdout.includes('NO:') ? 'says NO' : `FAILS ${cut.stderr.slice(-200)}`;
      said[`${state}: ${word}`] = (said[`${state}: ${word}`] ?? 0) + 1;
      if (word === (state === 'went on' ? 'hides' : 'cuts')) after[state].push(path); else { red++; say(`${name}: from byte ${n}, ${state}: it ${word}`); }
    }
    for (const [state, list] of Object.entries(after)) if (list.length) {
      const clean = looks(where, list), more = state === 'went on' ? 1 : 0, good = clean.filter(one => !one.refuses && !one.fails && one.journal === right.journal + (more ? ' later' : '') && !one.loads?.startsWith('STOPS') && one.whole === right.whole && one.raw >= synced && JSON.parse(one.messages).length === 5 + more && (more || !one.empty)).length;
      said[`${state}, then opened: right`] = good;
      if (good < list.length) { red++; const one = clean.find(each => each.refuses || each.fails || each.loads?.startsWith('STOPS') || !each.journal.startsWith(right.journal) || (!more && each.empty)) ?? clean[0]; say(`${name}: ${state}, cut, but then: ${JSON.stringify(one).slice(0, 400)}`); }
    }
    // A store that the first build opened and wrote on has the unfinished record in its middle. The others have to open it, and all behind it stays.
    if (where === builds[0][1]) for (const n of hit) { const path = join(DIR, `older-${n}`); cpSync(paths[n], path, { recursive: true }); older.push(path); }
    else if (older.length) {
      const copies = older.map((from, n) => { const path = join(DIR, `${name}-older-${n}`); cpSync(from, path, { recursive: true }); return path; });
      const seen = looks(where, copies), kept = seen.filter(one => !one.refuses && !one.fails && one.journal.replace(/ ?UNREADABLE \(\d+ bytes\)/g, '') === `${right.journal} later` && JSON.parse(one.messages).length === 6 && one.later?.journal.endsWith('later later'));
      say(`${name}: ${kept.length} of ${seen.length} stores that ${builds[0][0]} opened and wrote on open, with everything in them`);
      if (kept.length < seen.length) { red++; say(`FAILS there: ${JSON.stringify(seen.find(one => !kept.includes(one))).slice(0, 500)}`); }
    }
    if (hit.length) say(`${name}: the tool on these ${hit.length}: ${JSON.stringify(said)}`);
    for (const path of readdirSync(DIR)) if (path.startsWith(`${name}-`)) gone(join(DIR, path));
  }
  gone(store);
  for (const path of older) gone(path);
}

// The disk loses something that was promised, and the front of that very record is left. The tool may not cut anything then.
if (!o.kept && !o.mark) for (const [name, where] of builds) {
  const store = join(DIR, 'store');
  const wrote = run(process.execPath, [me, '--write', where, store, 'a promised journal entry']);
  if (wrote.signal !== 'SIGKILL') throw new Error(`the writer ended with ${wrote.status}: ${wrote.stderr.slice(-500)}`);
  const log = readFileSync(join(store, 'records.log')), record = records(log).at(-1), named = record.named - record.at, said = {};
  for (let n = 0; n < named + 8; n++) {
    const path = join(DIR, `promised-${n}`);
    cpSync(store, path, { recursive: true });
    truncateSync(join(path, 'records.log'), record.at + n); truncateSync(join(path, 'records.log'), log.length + 5000);
    const got = tail(path, '--cut'), words = got.stdout.trim().split('\n').at(-1), what = /^CUT/.test(words) ? 'CUTS' : /promised is gone/.test(words) ? 'says that something promised is gone' : /none of them is unfinished/.test(words) ? 'says NO, there is no unfinished record' : `OTHERWISE: ${words.slice(0, 150)} ${got.stderr.slice(-250)}`;
    said[what] = (said[what] ?? 0) + 1;
    if (/^CUTS|^OTHERWISE/.test(what) || readFileSync(join(path, 'records.log')).length !== log.length + 5000) red++;
    gone(path);
  }
  if (!said['says that something promised is gone']) red++;
  say(`\n${name}: the last record was promised and lost: the tool ${JSON.stringify(said)}`);
  gone(store);
}

// The images of real recordings that a power-cut round kept: the same check by every build, before and after the cut.
const images = o.kept && existsSync(o.kept) ? readdirSync(o.kept) : [];
if (o.kept && !images.length) { say('NO RESULT: there is no kept image to look at'); red++; }
for (const image of images) {
  const from = join(o.kept, image), { heard, config, result } = JSON.parse(readFileSync(join(from, 'readers.json'), 'utf8'));
  const log = readFileSync(join(from, 'store', 'records.log')), all = records(log), last = all.at(-1);
  say(`\n=== ${image}: ${all.length} whole records. The last one: type ${last.type || '(none)'}, content ${last.length} bytes, begins at ${last.at}; the log is ${log.length} bytes. Then: ${JSON.stringify(result.unreadable ?? result.bad ?? 'right')}`);
  for (const [name, where] of builds) for (const way of ['as it was left', '--cut', '--hide']) {
    const path = join(DIR, 'image');
    cpSync(join(from, 'store'), path, { recursive: true });
    // Hiding is for a store that went on: it is opened and written to first.
    const cut = way !== 'as it was left';
    if (way === '--hide') { const went = run(process.execPath, [me, '--later', where, path]); if (went.status !== 0) { red++; say(`${name}: FAILS to go on: ${went.stderr.slice(-400)}`); } }
    const word = `${way === '--hide' ? 'after it went on, ' : ''}${cut ? tail(path, way).stdout.trim().split('\n').at(-1) : way}`;
    const params = join(DIR, 'params.json');
    writeFileSync(params, JSON.stringify({ module: where, store: path, config, acks: '', lines: heard, power: true }));
    const got = run(process.execPath, ['--max-old-space-size=8000', o.drive, 'check', params]);
    let answer; try { answer = JSON.parse(got.stdout.trim().split('\n').at(-1)); } catch { answer = { bad: `no answer: ${got.stderr.slice(-200)}` }; }
    const short = answer.bad ?? answer.failed ?? (answer.unreadable ? `opens, everything promised is there, but can't be read: ${JSON.stringify(answer.unreadable)}` : 'right');
    say(`${name}, ${word}: ${short.slice(0, 400)}`);
    if ((cut || CLEAN.includes(name)) && short !== 'right') { red++; say(`${name}: NOT RIGHT, ${word}`); }
    gone(path);
  }
}
say(red ? `\n${red} findings in capitals or cuts that didn't help` : '\nno promised data missing, and the cut helped wherever it applies');
process.exitCode = red ? 1 : 0;
