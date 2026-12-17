// Kills a real connectome-host while it starts, while it works and while it compresses, several times in a row, and
// checks after every kill that no message the host had shown to the model is missing or there twice:
//   bun host-start.mjs --host=<a built checkout> --dir=<where stores may lie> --cycles=12 --seed=1
//   bun host-start.mjs --host=<...> --dir=<...> --watchdog=300 --gib=4 --slow=10
// The second form fills the log first and limits how fast the host can read it, so that its first big read is still
// going on when a watchdog that waits 300 s for an answer kills it. It then counts how long the next starts take.
//   bun host-start.mjs --host=<...> --dir=<...> --empty
// The third form asks whether a host starts on a store whose last record stops in its head, with zeros behind it, as a power
// cut can leave it: once for every journal that the framework loads, and first with the zeros alone, which must not matter.
// Every host here is one this script started, on a made-up store of its own, against the fake provider below.
import { spawn, spawnSync } from 'node:child_process';
import { constants, copyFileSync, truncateSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.GITHUB_ACTIONS) throw new Error('this kills hosts, so it runs on a GitHub runner only');
const me = fileURLToPath(import.meta.url);
const sleep = ms => new Promise(done => setTimeout(done, ms));
const chronicleOf = root => createRequire(join(root, 'package.json'))('@animalabs/chronicle').JsStore;
const TOKEN = /(?:made-up message|answer)-(\d+)\./g;

if (process.argv[2] === '--read') {
  // Every message of a store, by the marks in its text, and the lists of the memories. It opens a copy: opening repairs.
  const store = chronicleOf(process.argv[3]).open({ path: process.argv[4] });
  const ids = store.listStates().map(one => one.id);
  const messages = ids.filter(id => /(^|\/)messages$/.test(id)).map(id => (store.getStateJson(id) ?? []).map(item => [...new Set(JSON.stringify(item).match(TOKEN) ?? [])]));
  const lists = name => ids.filter(id => id.endsWith(`autobio:${name}`)).map(id => store.getStateJson(id) ?? []);
  const slim = one => ({ id: one.id, level: one.level, sourceIds: one.sourceIds, parentId: one.parentId, mergedInto: one.mergedInto, summaryId: one.summaryId });
  console.log(JSON.stringify({ ids, messages, summaries: lists('summaries').map(list => list.map(slim)), chunks: lists('chunks').map(list => list.map(slim)) }));
  store.close();
  process.exit(0);
}
if (process.argv[2] === '--half') {
  // One more record that nobody syncs, and then the process is gone, as if the power had failed.
  const store = chronicleOf(process.argv[3]).open({ path: process.argv[4] });
  store.sync();
  console.log(statSync(join(process.argv[4], 'records.log')).size);
  store.appendJson(process.argv[5], { made: 'up' });
  process.kill(process.pid, 'SIGKILL');
}
if (process.argv[2] === '--fill') {
  const store = chronicleOf(process.argv[3]).open({ path: process.argv[4] });
  const pad = 'z'.repeat(32_000);
  for (let left = Number(process.argv[5]) * 2 ** 30, f = 0; left > 0; left -= 32_060, f++) { store.appendJson('zz-filler', { f, pad }); if (f % 5000 === 0) store.sync(); }
  store.close();
  process.exit(0);
}

const option = (name, other) => process.argv.find(one => one.startsWith(`--${name}=`))?.slice(name.length + 3) ?? other;
if (!option('dir') || !option('host')) throw new Error('--host and --dir must name folders');
const root = resolve(option('host'));
const base = mkdtempSync(join(realpathSync(option('dir')), 'hs-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
let state = Number(option('seed', '1')) * 7919;
const random = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const tally = {};
const problems = [];
const said = text => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
const note = (name, detail = '') => { tally[name] = (tally[name] ?? 0) + 1; if (name.startsWith('BAD') && problems.length < 40) problems.push(`${name}: ${detail}`); };

// The provider. Chat calls carry the agent's model and compression calls their own, so it can tell them apart. What a chat
// request holds, the host has written to its store before: these marks are the promise that the store is checked against.
const known = new Set();
let served = 0, chats = 0, folds = 0, last = 0, onFold = null, onChat = null;
const server = createServer((request, response) => {
  let body = '';
  request.on('data', part => { body += part; });
  request.on('end', () => {
    const asked = JSON.parse(body);
    const fold = asked.model === 'zz-summary';
    const n = ++served;
    last = Date.now();
    if (fold) { folds++; onFold?.(); } else { chats++; for (const mark of JSON.stringify(asked.messages).match(TOKEN) ?? []) known.add(mark); onChat?.(); }
    const content = fold ? `summary-${n}. ${'mem '.repeat(80)}` : `answer-${n}. ${'word '.repeat(60)}`;
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    const chunk = (delta, end, extra = {}) => ({ id: `r${n}`, object: 'chat.completion.chunk', created: 1, model: asked.model, choices: [{ index: 0, delta, finish_reason: end }], ...extra });
    if (asked.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([chunk({ role: 'assistant', content }, null), chunk({}, 'stop', { usage })].map(one => `data: ${JSON.stringify(one)}\n\n`).join('') + 'data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: `r${n}`, object: 'chat.completion', created: 1, model: asked.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage }));
    }
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const recipe = join(base, 'recipe.json');
writeFileSync(recipe, JSON.stringify({ name: 'Start test', agent: { name: 'agent', provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'zz-model', systemPrompt: 'made-up words', maxTokens: 1000, contextBudgetTokens: 20_000,
  strategy: { type: 'autobiographical', compressionModel: 'zz-summary', headWindowTokens: 0, recentWindowTokens: 600, targetChunkTokens: 200, mergeThreshold: 3 } },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: process.argv.includes('--empty') } }));

const until = async (what, check, limit = 60_000) => { for (const end = Date.now() + limit; Date.now() < end; await sleep(10)) { const got = await check(); if (got) return got; } throw new Error(`timed out: ${what}`); };
const running = new Set();
process.on('exit', () => { for (const child of running) child.kill('SIGKILL'); });

/** Starts a real host from its source. It may be killed at any time; `answers` resolves once it can be talked to. */
function launch(data, slow = false) {
  mkdirSync(data, { recursive: true });
  const out = openSync(`${data}.out`, 'a');
  const began = Date.now();
  const child = spawn('bun', [join(root, 'src/index.ts'), recipe, '--headless'], { cwd: base, stdio: ['ignore', out, out], env: { PATH: process.env.PATH, HOME: base, DATA_DIR: data } });
  running.add(child);
  if (slow) { const { status, stderr } = spawnSync('sudo', ['tee', '/sys/fs/cgroup/slow/cgroup.procs'], { input: `${child.pid}\n`, encoding: 'utf8' }); if (status !== 0) throw new Error(`the host is not slowed down: ${stderr}`); }
  let ended = null;
  const gone = new Promise(done => child.on('exit', (code, signal) => { ended = signal ?? code; running.delete(child); done(ended); }));
  let socket = null;
  const tailOf = () => readFileSync(`${data}.out`, 'utf8').slice(-600);
  const answers = async (limit = 120_000) => {
    // The socket file of a killed host stays behind, and nobody listens there: only a connection counts.
    await until('the host answers', async () => {
      if (ended !== null) throw new Error(`the host ended with ${ended}: ${tailOf()}`);
      socket = existsSync(join(data, 'ipc.sock')) ? await new Promise(done => { const one = connect(join(data, 'ipc.sock'), () => done(one)); one.on('error', () => done(null)); }) : null;
      return socket !== null;
    }, limit);
    socket.on('data', () => {}).on('error', () => {});
    return Date.now() - began;
  };
  const say = () => { const mark = `made-up message-${++spoken}.`; socket.write(`${JSON.stringify({ type: 'text', content: `${mark} ${'word '.repeat(60)}` })}\n`); return mark; };
  /** One message and its answer. The call must hold the message. */
  const turn = async () => { const before = chats; const mark = say(); await until(`a chat call with ${mark}`, () => chats > before && known.has(mark)); await until('quiet', () => Date.now() - last > 120); };
  const kill = async () => { child.kill('SIGKILL'); const how = await gone; socket?.destroy(); return how; };
  const stop = async () => { socket.write(`${JSON.stringify({ type: 'shutdown' })}\n`); const how = await Promise.race([gone, sleep(60_000).then(() => 'nothing after 60 s')]); if (how !== 0) { note('BAD a clean stop did not end well', String(how)); await kill(); } socket.destroy(); };
  return { answers, say, turn, kill, stop, pid: child.pid };
}
let spoken = 0;

const storeOf = data => { const at = join(data, 'sessions'); const all = readdirSync(at).filter(one => existsSync(join(at, one, 'records.log'))); if (all.length !== 1) throw new Error(`premise: one session, not ${all}`); return join(at, all[0]); };
/** A copy that shares its blocks with the original where the disk can do that. */
function clone(from, to) {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  for (const one of readdirSync(from, { withFileTypes: true })) one.isDirectory() ? clone(join(from, one.name), join(to, one.name)) : one.isFile() && copyFileSync(join(from, one.name), join(to, one.name), constants.COPYFILE_FICLONE);
  return to;
}
const read = store => { const { status, signal, stdout, stderr } = spawnSync('bun', [me, '--read', root, clone(store, join(base, 'as-left'))], { encoding: 'utf8', maxBuffer: 1 << 29, timeout: 1_200_000 }); if (status !== 0) throw new Error(`the store does not open (${signal ?? status}): ${stderr.slice(-400)}`); return JSON.parse(stdout); };

/** What is wrong with the messages of a store that must hold all of `marks`. */
function wrongWith({ messages }, marks) {
  const list = messages.filter(one => one.some(item => item.length)).sort((a, b) => b.length - a.length)[0] ?? [];
  const count = new Map();
  for (const item of list) for (const mark of item) count.set(mark, (count.get(mark) ?? 0) + 1);
  const missing = [...marks].filter(mark => !count.has(mark));
  const twice = [...count].filter(([, n]) => n > 1).map(([mark]) => mark);
  return [missing.length && `${missing.length} missing, first ${missing[0]}`, twice.length && `${twice.length} there twice, first ${twice[0]}`].filter(Boolean).join('; ');
}
/** Memories that disagree: a link to nothing, a row covered twice, a chunk and its summary over different rows. */
function faults({ summaries, chunks }) {
  const found = [];
  summaries.forEach((list, i) => {
    const byId = new Map(list.map(one => [one.id, one]));
    if (byId.size !== list.length) found.push('a summary is stored twice');
    for (const one of list) {
      if (one.level > 1) for (const id of one.sourceIds) if (!byId.has(id)) found.push(`${one.id} is made of ${id}, which is gone`);
      const parent = one.parentId ?? one.mergedInto;
      if (parent && !byId.get(parent)?.sourceIds.includes(one.id)) found.push(`${one.id} names parent ${parent}, which doesn't hold it`);
    }
    const covered = new Set();
    for (const one of chunks[i] ?? []) {
      if (one.summaryId && String(byId.get(one.summaryId)?.sourceIds) !== String(one.sourceIds)) found.push(`${one.id} and ${one.summaryId} cover different rows`);
      for (const id of one.sourceIds) { if (covered.has(id)) found.push(`row ${id} is in two chunks`); covered.add(id); }
    }
  });
  return found;
}
function judge(data, where, { whole = false } = {}) {
  let got;
  try { got = read(storeOf(data)); } catch (error) { note('BAD the store does not open after it', `${where}: ${error.message.slice(0, 500)}`); return null; }
  const wrong = wrongWith(got, known);
  if (wrong) note('BAD messages are missing or doubled', `${where}: ${wrong}`); else note(`ok, all messages, ${where.replace(/ \(.*/, '')}`);
  if (whole) { const bad = faults(got); if (bad.length) note('BAD the memories disagree after a clean stop', `${where}: ${bad.length}, ${bad.slice(0, 3).join('; ')}`); else note('ok, the memories agree after a clean stop'); }
  return got;
}

if (process.argv.includes('--empty')) {
  const data = join(base, 'data');
  let host = launch(data);
  said(`a new host answers after ${await host.answers()} ms`);
  for (let i = 0; i < 4; i++) await host.turn();
  await sleep(1500);
  await host.stop();
  const dist = join(root, 'node_modules/@animalabs/agent-framework/dist/src');
  const types = readdirSync(dist, { recursive: true }).filter(name => name.endsWith('.js')).flatMap(name => [...readFileSync(join(dist, name), 'utf8').matchAll(/const \w+_RECORD_TYPE = ['"]([^'"]+)['"]/g)].map(one => one[1]));
  if (types.length < 3) throw new Error(`premise: the framework's journals were not found: ${types}`);
  said(`the framework's journals: ${types.join(', ')}`);
  let n = 0;
  for (const type of [null, ...types]) {
    const own = join(base, `own-${n++}`), name = type ?? 'zeros alone, the control';
    clone(data, own);
    const store = storeOf(own), log = join(store, 'records.log');
    const { signal, stdout, stderr } = spawnSync('bun', [me, '--half', root, store, type ?? 'made-up/journal'], { encoding: 'utf8' });
    if (signal !== 'SIGKILL') throw new Error(`premise: the last write: ${stderr.slice(-400)}`);
    const synced = Number(stdout.trim()), size = statSync(log).size, bytes = readFileSync(log);
    if (bytes.toString('latin1', synced, synced + 4) !== 'REC\0' || size <= synced) throw new Error(`premise: one record behind byte ${synced} of ${size}`);
    truncateSync(log, type ? synced + 40 + bytes.readUInt16LE(synced + 38) : synced);
    truncateSync(log, size + 5000);
    host = launch(own);
    const what = {};
    try { what.starts = `answers after ${await host.answers(90_000)} ms`; } catch (error) { what.starts = `DOES NOT START: ${error.message.slice(-900)}`; }
    if (what.starts.startsWith('answers')) try { await host.turn(); what.model = 'a message reaches the model and is answered'; } catch (error) { what.model = `NO MODEL CALL: ${error.message.slice(0, 200)}`; }
    await host.kill();
    said(`${name}: ${what.starts}; ${what.model ?? 'no message was tried'}`);
    const words = readFileSync(`${own}.out`, 'utf8').split('\n').filter(line => /JSON|journal|error|unreadable|refus/i.test(line)).slice(0, 12);
    for (const line of words) said(`    it says: ${line.slice(0, 400)}`);
    if (!type && !what.model?.startsWith('a message')) { said('CONTROL FAILED: with zeros alone it has to start and to answer'); process.exit(1); }
  }
  process.exit(0);
}

const data = join(base, 'data');
const WATCHDOG = Number(option('watchdog', '0'));

if (!WATCHDOG) {
  // A host that nobody kills, for the usual time of a start and to show that the checks find nothing in it.
  let host = launch(data);
  const usual = await host.answers();
  for (let i = 0; i < 14; i++) await host.turn();
  await sleep(1500);
  await host.stop();
  if (!folds) note('BAD premise: the host compresses', `${chats} chat calls, no compression call`);
  const calm = judge(data, 'a host that nobody killed', { whole: true });
  const early = clone(storeOf(data), join(base, 'early'));
  said(`a start takes ${usual} ms; ${chats} chat calls, ${folds} compression calls, ${calm?.summaries.map(one => one.length)} summaries, states: ${calm?.ids.length}`);

  for (let cycle = 0; cycle < Number(option('cycles', '12')); cycle++) try {
    // Killed while it starts, up to four times in a row, at any point of the start.
    const times = Math.floor(random() * 5);
    for (let k = 0; k < times; k++) {
      host = launch(data);
      const at = Math.floor(random() * usual * 1.3);
      await sleep(at);
      if (await host.kill() !== 'SIGKILL') note('BAD the host ended by itself while it started', readFileSync(`${data}.out`, 'utf8').slice(-400));
      note('kills while it started');
    }
    if (times) judge(data, `after ${times} kills in a row while it started (cycle ${cycle})`.replace(`${times} kills`, 'kills'));

    // Killed while it works: a few ms after the provider had the call, or after the message went out.
    host = launch(data);
    await host.answers();
    for (let i = Math.floor(random() * 3); i > 0; i--) await host.turn();
    const heard = random() < 0.7 ? new Promise(done => { onChat = done; }) : null;
    host.say();
    if (heard) await Promise.race([heard, sleep(20_000)]);
    onChat = null;
    await sleep(random() * 60);
    await host.kill();
    note('kills while it worked');
    judge(data, `after a kill while it worked (cycle ${cycle})`);

    // Killed while it compresses.
    host = launch(data);
    await host.answers();
    let folding = false;
    onFold = () => { folding = true; };
    for (let i = 0; i < 25 && !folding; i++) { const before = chats; host.say(); await until('a chat or a compression call', () => folding || chats > before); if (!folding) await sleep(60); }
    onFold = null;
    if (folding) { await sleep(random() * 80); note('kills while it compressed'); } else note('no compression came within 25 messages');
    await host.kill();
    judge(data, `after a kill while it compressed (cycle ${cycle})`);

    // The next start serves, goes on, and a clean stop leaves memories that agree.
    host = launch(data);
    const took = await host.answers();
    note('starts after a hard stop that answered');
    if (took > usual * 5 + 5000) note('BAD a start took far longer than usual', `cycle ${cycle}: ${took} ms`);
    await host.turn();
    await host.turn();
    await sleep(500);
    await host.stop();
    judge(data, `after a clean stop (cycle ${cycle})`, { whole: true });
  } catch (error) { onChat = onFold = null; await host.kill(); note('BAD the host does not start or work', `cycle ${cycle}: ${error.message.slice(0, 700)}`); }
  said(`${spoken} messages, ${chats} chat calls, ${folds} compression calls, ${known.size} marks that the store must hold`);
  // Broken on purpose: the store from before the kills lacks what came after, and the check must say so.
  const wrong = wrongWith(read(early), known);
  note(/missing/.test(wrong) ? 'control, a store that lacks the later messages: caught' : 'BAD the control was not caught', wrong);
} else try {
  let host = launch(data);
  await host.answers();
  for (let i = 0; i < 12; i++) await host.turn();
  await host.stop();
  const { status, stderr } = spawnSync('bun', [me, '--fill', root, storeOf(data), option('gib', '4')], { encoding: 'utf8', timeout: 1_200_000 });
  if (status !== 0) throw new Error(`premise: the log is filled: ${stderr.slice(-400)}`);
  const sizes = () => readdirSync(storeOf(data)).filter(one => /\.(log|bin|idx)$/.test(one)).map(one => `${one} ${statSync(join(storeOf(data), one)).size}`).join(', ');
  // The filling left a saved index where the build has one. A store that an older build wrote has none, as on the day of the change.
  rmSync(join(storeOf(data), 'records.idx'), { force: true });
  said(`filled: ${sizes()}`);
  const drop = () => { const { status: how } = spawnSync('sudo', ['tee', '/proc/sys/vm/drop_caches'], { input: '3\n' }); if (how !== 0) throw new Error('the disk cache is not emptied'); };
  const readBy = pid => { try { return Number(/^read_bytes: (\d+)/m.exec(readFileSync(`/proc/${pid}/io`, 'utf8'))[1]); } catch { return null; } };
  const series = [];
  for (let n = 1; n <= 4; n++) {
    // 1: killed by the watchdog if it hasn't answered in time. 2: the start after that, which gets as long as it needs, then a
    // hard stop while it works. 3: the start after that. 4: once more after a clean stop.
    drop();
    host = launch(data, true);
    const limit = n === 1 ? WATCHDOG * 1000 : 3_000_000;
    try {
      const took = await host.answers(limit);
      series.push(`start ${n} answered after ${Math.round(took / 1000)} s`);
      said(`${series.at(-1)}; ${sizes()}`);
      await host.turn();
      await host.turn();
      if (n === 3) { await host.stop(); said(`clean stop; ${sizes()}`); } else { await host.kill(); note('kills while it worked'); }
    } catch (error) {
      if (n !== 1 || !/timed out: the host answers/.test(error.message)) throw error;
      const got = readBy(host.pid);
      await host.kill();
      if (!got) throw new Error('premise: the host was reading when the watchdog killed it');
      note(`killed by the watchdog after ${WATCHDOG} s without an answer, while it read`);
      series.push(`start 1 killed at ${WATCHDOG} s with ${(got / 1e9).toFixed(2)} GB read`);
      said(`${series.at(-1)}; ${sizes()}`);
    }
    judge(data, `after start ${n}`);
  }
  note(`the series: ${series.join(', ')}`);
} catch (error) { note('BAD the series stopped', error.message.slice(0, 900)); }

for (const [name, n] of Object.entries(tally)) console.log(`${String(n).padStart(6)}  ${name}`);
for (const one of problems) console.log(one);
process.exit(problems.length ? 1 : 0);
