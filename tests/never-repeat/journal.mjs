// Cases made on purpose for a store that keeps a journal beside state.bin. Linux, with failsync.c loaded:
//   SYNCLOG=/tmp/synclog FAILSYNC=/tmp/failsync LD_PRELOAD=/tmp/failsync.so node journal.mjs <package> <folder>
// Each line says what happened. BAD means that something synced is gone, or changed, and nothing says so.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
const { JsStore } = createRequire(import.meta.url)(process.argv[2]);
mkdirSync(process.argv[3], { recursive: true });
const DIR = mkdtempSync(join(process.argv[3], 'journal-'));
let bad = 0;
const say = (title, text) => { if (text.startsWith('BAD')) bad++; console.log(`${title}: ${text}`); };
const fresh = name => { const path = join(DIR, name), store = JsStore.openOrCreate({ path }); store.registerState({ id: 'list', strategy: 'list' }); store.registerState({ id: 'table', strategy: 'snapshot' }); return [path, store]; };
const go = (store, n, word) => { for (let i = 0; i < n; i++) { store.appendToStateJson('list', { word, i, pad: 'x'.repeat(300) }); store.setStateJson('table', { word, i }); } };
// A sync saves the small files only once the log has grown by a lot. A registration saves them at once.
let marks = 0;
const save = store => store.registerState({ id: `mark-${marks++}`, strategy: 'snapshot' });
const copy = (path, name) => { const to = join(DIR, name); cpSync(path, to, { recursive: true }); return to; };
const attempt = work => { try { return { value: work() }; } catch (error) { return { error: error.message.split('\n')[0].slice(0, 260) }; } };
const seen = path => attempt(() => { const store = JsStore.open({ path }); try { return JSON.stringify({ states: store.listStates().map(({ id, strategy }) => `${id} ${strategy}`).sort(), branches: store.listBranches().map(({ name }) => name).sort(), values: Object.fromEntries(store.listBranches().map(({ name }) => [name, store.listStates().map(({ id }) => { return store.view(name).getStateJson(id); }).map(value => JSON.stringify(value)?.length ?? null)])) }); } finally { store.close(); } });
const journal = path => join(path, 'state.journal');
/** Where each line of the journal starts, and the end. */
const lines = path => { const bytes = readFileSync(journal(path)), at = []; for (let i = 21; i < bytes.length; i += 12 + bytes.readUInt32LE(i + 4)) { if (bytes.toString('latin1', i, i + 4) !== 'LNE\0') throw new Error(`premise: a line at ${i}`); at.push(i); } return [...at, bytes.length]; };
const flip = (file, at) => { const bytes = readFileSync(file); bytes[at] ^= 0x20; writeFileSync(file, bytes); };
const judge = (title, path, want) => { const got = seen(path); say(title, got.error ? `refuses: ${got.error}` : got.value === want ? 'opens, and everything is there' : `BAD opens without a word, and it isn't the same: ${got.value.slice(0, 400)} and not ${want.slice(0, 400)}`); };

// ---- a store whose last journal lines hold what the log doesn't ----
const [path, store] = fresh('store');
go(store, 30, 'first'); save(store); go(store, 10, 'second'); save(store);
const before = copy(path, 'before-registration');
store.registerState({ id: 'late', strategy: 'list' }); store.appendToStateJson('late', { only: 'here' }); store.sync();
const registered = copy(path, 'registered');
store.updateStateStrategy({ id: 'table', strategy: 'append_log', deltaSnapshotEvery: 5, fullSnapshotEvery: 5 }); store.sync();
const changed = copy(path, 'changed');
store.createBranch('side', 'main'); store.sync();
const branched = copy(path, 'branched');
store.close();
if (!existsSync(journal(registered))) throw new Error('premise: the store keeps a journal');
console.log(`the journal has ${lines(before).length - 1}, ${lines(registered).length - 1}, ${lines(changed).length - 1} and ${lines(branched).length - 1} lines`);
for (const [name, from] of [['a new state', registered], ['a new strategy', changed], ['a new branch', branched]]) {
  const want = seen(copy(from, `want-${name}`)).value;
  const hurt = copy(from, `hurt-${name}`), at = lines(hurt);
  flip(journal(hurt), at.at(-2) + 20);
  judge(`1. the last line rots after it was synced; it held ${name}`, hurt, want);
  const middle = copy(from, `middle-${name}`);
  if (at.length > 2) { flip(journal(middle), at.at(-3) + 20); judge(`2. the line before the last rots (${name})`, middle, want); }
  const gone = copy(from, `gone-${name}`);
  rmSync(journal(gone));
  judge(`3. state.journal is gone (${name})`, gone, want);
  const old = copy(from, `old-${name}`);
  cpSync(journal(before), journal(old));
  judge(`4. state.journal is an older copy (${name})`, old, want);
  const state = copy(from, `state-${name}`);
  flip(join(state, 'state.bin'), statSync(join(state, 'state.bin')).size >> 1);
  judge(`5. state.bin rots (${name})`, state, want);
}

// ---- syncs that fail ----
const { SYNCLOG, FAILSYNC } = process.env;
if (SYNCLOG && FAILSYNC) for (const file of ['records.log', 'state.journal', 'branches.bin']) {
  const [at, one] = fresh(`fail-${file}`);
  go(one, 20, 'before'); save(one);
  const synced = () => (existsSync(SYNCLOG) ? readFileSync(SYNCLOG, 'utf8').split('\n').filter(line => line.includes(at)).map(line => `${line.split(' ')[0]} ${line.split('/').at(-1)}`) : []);
  go(one, 5, 'then');
  writeFileSync(FAILSYNC, file);
  const act = file === 'records.log' ? () => one.sync() : () => save(one);
  const first = attempt(act), second = attempt(act);
  const third = attempt(() => one.sync());
  writeFileSync(FAILSYNC, '');
  const n = synced().length, mended = attempt(() => one.sync()), after = synced().slice(n);
  const m = synced().length, idle = attempt(() => one.sync()), nothing = synced().slice(m);
  const reports = what => (what.error ? `throws (${what.error.slice(0, 90)})` : 'says nothing');
  const tried = synced().some(line => line.startsWith('failed'));
  say(`6. the sync of ${file} fails`, `${!tried ? 'never tried' : first.error && second.error && (file !== 'records.log' || third.error) ? 'ok' : 'BAD'} first ${reports(first)}, the same again ${reports(second)}, a plain sync ${reports(third)}; once the disk works: ${reports(mended)}, synced ${after.join(', ') || 'nothing'}; a sync with nothing new ${reports(idle)}, synced ${nothing.join(', ') || 'nothing'}`);
  if (file === 'records.log' && !after.includes('synced records.log')) say('6. the log after a failed sync', 'BAD the next good sync never synced it');
  const dead = copy(at, `dead-${file}`), want = JSON.stringify(one.getStateJson('table'));
  one.close();
  const open = attempt(() => { const again = JsStore.open({ path: dead }); try { return JSON.stringify(again.getStateJson('table')); } finally { again.close(); } });
  say(`6. killed after that (${file})`, open.value === want ? 'opens, and everything is there' : `BAD ${open.error ?? open.value}`);
}
console.log(bad ? `J: ${bad} BAD` : 'J: nothing synced went missing without a word');
process.exitCode = bad ? 1 : 0;
