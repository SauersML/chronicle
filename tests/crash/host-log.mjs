// What a killed connectome-host leaves in its request log, and what the next start and the call ledger make of it:
// bun host-log.mjs --patched=<dir> --stock=<dir> --half=<dir> --wrong=<dir>, each a built checkout. Every host here is
// one this script started, on a store of its own, against the fake provider below.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.GITHUB_ACTIONS) throw new Error('this kills hosts, so it runs on a GitHub runner only');
const me = fileURLToPath(import.meta.url);
const sleep = ms => new Promise(done => setTimeout(done, ms));
const isLog = name => /^llm-calls\..*\.jsonl$/.test(name);

if (process.argv[2] === '--ledger') {
  const { CallLedger } = await import(join(process.argv[3], 'src/call-ledger.ts'));
  console.log(JSON.stringify(new CallLedger({ dataDir: process.argv[4], defaultTtl: '5m' }).snapshot().rows));
  process.exit(0);
}
if (process.argv[2] === '--writer') {
  // Calls through the host's own wrapper, every other one refused, with a request of about 6 MB. It says when each returned.
  const { LoggingProviderAdapter } = await import(join(process.argv[3], 'src/logging-provider-wrapper.ts'));
  const content = 'zz words '.repeat(700_000);
  const inner = { name: 'fake', usageCacheConvention: 'cache-excluded', requiresNativeResponsesInput: false, supportsModel: () => true,
    complete: async ({ n }) => { if (n % 2) throw new Error(`refused-${n}.`); return { content: [{ type: 'text', text: `answer-${n}.` }], stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 2 }, raw: { id: `answer-${n}.` } }; } };
  const adapter = new LoggingProviderAdapter(inner, join(process.argv[4], 'llm-calls.2026-01-01T00-00-00-000Z.jsonl'));
  writeSync(1, 'ready\n');
  for (let n = 1; n <= 9; n++) {
    try { await adapter.complete({ model: 'zz-model', maxTokens: 16, messages: [{ role: 'user', content }], n }); } catch { /* the refusal is the point */ }
    writeSync(1, `${n}\n`);
  }
  await sleep(60_000);
}

const roots = Object.fromEntries(['patched', 'stock', 'half', 'wrong'].map(who => [who, resolve(process.argv.find(one => one.startsWith(`--${who}=`)).slice(who.length + 3))]));
const base = mkdtempSync(join(tmpdir(), 'hl-'));
process.on('exit', () => rmSync(base, { recursive: true, force: true }));
const tally = {};
const problems = [];
const note = (name, detail = '') => { tally[name] = (tally[name] ?? 0) + 1; if (name.startsWith('BAD') && problems.length < 40) problems.push(`${name}: ${detail}`); };

// The provider: it answers or refuses every call as `refuse` says, and each call has its own number.
const served = [];
let refuse = false;
let last = 0;
let onRefused = null;
const server = createServer((request, response) => {
  let body = '';
  request.on('data', part => { body += part; });
  request.on('end', () => {
    const n = served.length + 1;
    served.push({ n, refused: refuse });
    last = Date.now();
    if (refuse) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `refused-${n}.`, type: 'invalid_request_error', code: 'zz' } }), () => onRefused?.());
      return;
    }
    const chunk = (delta, end, extra = {}) => ({ id: `answer-${n}.`, object: 'chat.completion.chunk', created: 1, model: 'zz-model', choices: [{ index: 0, delta, finish_reason: end }], ...extra });
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    if (JSON.parse(body).stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end([chunk({ role: 'assistant', content: `answer-${n}.` }, null), chunk({}, 'stop', { usage })].map(one => `data: ${JSON.stringify(one)}\n\n`).join('') + 'data: [DONE]\n\n');
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: `answer-${n}.`, object: 'chat.completion', created: 1, model: 'zz-model', choices: [{ index: 0, message: { role: 'assistant', content: `answer-${n}.` }, finish_reason: 'stop' }], usage }));
    }
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const recipe = join(base, 'recipe.json');
writeFileSync(recipe, JSON.stringify({ name: 'Log test', agent: { name: 'agent', provider: 'openai-compatible', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: 'zz-model', systemPrompt: 'made-up words '.repeat(3000) },
  modules: { subagents: false, lessons: false, retrieval: false, wake: false, workspace: false } }));

const until = async (what, check, limit = 60_000) => { for (const end = Date.now() + limit; Date.now() < end; await sleep(20)) { const got = await check(); if (got) return got; } throw new Error(`timed out: ${what}`); };

/** Starts a real host from its source on `data`, and connects to it. */
async function start(root, data) {
  mkdirSync(data, { recursive: true });
  const said = join(data, '..', `${data.split('/').at(-1)}.out`);
  const out = openSync(said, 'a');
  const child = spawn('bun', [join(root, 'src/index.ts'), recipe, '--headless'], { cwd: base, stdio: ['ignore', out, out], env: { PATH: process.env.PATH, HOME: base, DATA_DIR: data } });
  let ended = null;
  const gone = new Promise(done => child.on('exit', (code, signal) => { ended = signal ?? code; done(ended); }));
  let socket = null;
  try {
    await until('the host starts', async () => {
      if (ended !== null) throw new Error(`the host ended with ${ended}`);
      if (!existsSync(join(data, 'ipc.sock'))) return false;
      socket = await new Promise(done => { const one = connect(join(data, 'ipc.sock'), () => done(one)); one.on('error', () => done(null)); });
      return socket !== null;
    });
  } catch (error) { child.kill('SIGKILL'); await gone; throw new Error(`${error.message}: ${readFileSync(said, 'utf8').slice(-500)}`); }
  socket.on('data', () => {}).on('error', () => {});
  const kill = async () => { child.kill('SIGKILL'); const how = await gone; socket.destroy(); rmSync(join(data, 'ipc.sock'), { force: true }); return how; };
  const say = text => socket.write(`${JSON.stringify({ type: 'text', content: text })}\n`);
  /** Says something, and waits for the calls it leads to and for a second without one. */
  const turn = async refused => {
    refuse = refused;
    const before = served.length;
    say(`made-up message ${before + 1}`);
    await until('a call', () => served.length > before);
    await until('quiet', () => Date.now() - last > 1000);
    return served.slice(before);
  };
  return { kill, say, turn };
}

const logs = data => readdirSync(data).filter(isLog).sort();
const sum = path => createHash('sha256').update(readFileSync(path)).digest('hex');
/** Each piece of a log between newlines, whether it ends with one, and what it holds if it is a whole record. */
const pieces = path => {
  const parts = readFileSync(path, 'utf8').split('\n');
  return parts.map((text, i) => { let record = null; try { record = JSON.parse(text); } catch { /* half a line */ } return { text, ended: i < parts.length - 1, record }; }).filter(one => one.text);
};
const all = data => logs(data).flatMap(name => pieces(join(data, name)));
/** Whether a whole record is this call's: by its answer or its error, since a kept request repeats the earlier answers. */
const holds = (one, { n, refused }) => {
  if (!one.record) return false;
  const { requestSummary, rawRequest, ...own } = one.record;
  return JSON.stringify(own).includes(`${refused ? 'refused' : 'answer'}-${n}.`);
};
const ledger = (root, data) => {
  const { status, stdout, stderr } = spawnSync('bun', [me, '--ledger', root, data], { encoding: 'utf8', timeout: 60_000, maxBuffer: 1 << 28 });
  if (status !== 0) throw new Error(`the ledger failed: ${stderr.slice(-300)}`);
  return JSON.parse(stdout);
};

/** The ledger must show every whole record, and every call must have one, but for `cut`, which a kill or a cut took. */
function judge(where, root, data, calls, cut = null) {
  const records = all(data);
  const torn = records.filter(one => !one.record);
  if (torn.some(one => one.ended)) note('BAD something was written after a half line', where);
  for (const call of calls) {
    const found = records.filter(one => holds(one, call));
    if (found.length !== 1 && !(call === cut && found.length === 0)) note('BAD a call is not in the log once', `${where}: call ${call.n}, ${found.length} times`);
  }
  const rows = ledger(root, data).map(one => one.timestamp).sort();
  const want = records.filter(one => one.record?.requestSummary).map(one => one.record.timestamp).sort();
  if (JSON.stringify(rows) !== JSON.stringify(want)) note('BAD the ledger shows other calls than the log holds', `${where}: ${rows.length} rows for ${want.length} records`);
  else note('ok, the ledger shows every whole record', where);
  return { records, torn };
}

const copyOf = (from, name) => { const to = join(base, name); rmSync(to, { recursive: true, force: true }); cpSync(from, to, { recursive: true }); return to; };
const firstRun = {};
for (const who of ['patched', 'stock', 'half']) try {
  const data = join(base, `first-${who}`);
  const host = await start(roots[who], data);
  const calls = [...await host.turn(false), ...await host.turn(true)];
  const how = await host.kill();
  if (how !== 'SIGKILL') note('BAD the kill never came', who);
  const { records } = judge(`${who}, killed after its calls`, roots[who], data, calls);
  const [good, bad] = [false, true].map(refused => records.find(one => calls.some(call => call.refused === refused && holds(one, call))));
  if (!good || !bad) throw new Error('premise: one answered and one refused call');
  note(`${who}: a successful call ${good.record.rawRequest ? 'keeps' : 'leaves out'} its request (${good.text.length} bytes), a refused one ${bad.record.rawRequest ? 'keeps' : 'leaves out'} it (${bad.text.length} bytes)`);
  if (!bad.record.rawRequest || Boolean(good.record.rawRequest) !== (who !== 'patched')) note('BAD the wrong calls keep their request', who);
  firstRun[who] = { data, calls };
} catch (error) { note('BAD the first run failed', `${who}: ${error.message.slice(0, 600)}`); }

/** Cuts the last line of the first run's log, starts `next` on it, makes one more call, and judges. */
async function goOn(who, next, share) {
  const { data: from, calls } = firstRun[who];
  const data = copyOf(from, 'next');
  const [name] = logs(data).slice(-1);
  const path = join(data, name);
  const line = pieces(path).at(-1);
  const bytes = Buffer.byteLength(line.text) + 1;
  // A share of 1 leaves the line whole, and 'newline' takes only its last byte, which leaves a whole record.
  const keep = share === 1 ? bytes : share === 'newline' ? bytes - 1 : share === 'brace' ? bytes - 2 : Math.max(1, Math.floor(bytes * share));
  truncateSync(path, statSync(path).size - bytes + keep);
  const where = `${who}, its last line cut to ${keep} of ${bytes} bytes, then started by ${next}`;
  try {
    const left = sum(path);
    const host = await start(roots[next], data);
    const more = await host.turn(false);
    await host.kill();
    const whole = share === 1 || share === 'newline';
    const { torn } = judge(where, roots[next], data, [...calls, ...more], whole ? null : calls.find(call => holds(line, call)));
    if (torn.length !== (whole ? 0 : 1)) note('BAD premise: the cut leaves half a line', where);
    if (sum(path) !== left) note('BAD the next start wrote to the old log', where);
    else if (logs(data).length !== 2) note('BAD the next start has no log of its own', `${where}: ${logs(data).length}`);
    else note(`ok, ${who} then ${next}: the new call is in a log of its own and the old log is untouched`, where);
  } catch (error) { note('BAD the next start failed', `${where}: ${error.message.slice(0, 600)}`); }
}
const CUTS = [0, 0.25, 0.5, 0.9, 'brace', 'newline', 1];
for (const [who, next] of [['patched', 'patched'], ['stock', 'stock'], ['patched', 'stock'], ['stock', 'half'], ['half', 'patched']]) if (firstRun[who]) for (const share of CUTS) await goOn(who, next, share);

// A real host killed within 25 ms of the provider's refusal, which is when it writes the long line.
for (const who of ['patched', 'stock']) for (let round = 0; round < 10; round++) try {
  const data = join(base, `random-${who}-${round}`);
  const host = await start(roots[who], data);
  const calls = await host.turn(false);
  const before = served.length;
  refuse = true;
  const refused = new Promise(done => { onRefused = done; });
  host.say('made-up message, refused');
  await refused;
  onRefused = null;
  await sleep(Math.random() * 25);
  await host.kill();
  const cut = served[before];
  const late = served.slice(before + 1);
  const found = all(data).filter(one => holds(one, cut));
  note(`a host killed near its write, ${who}: the refused call's line is ${found[0]?.record ? 'whole' : all(data).some(one => !one.record) ? 'half there' : 'not there'}`);
  const next = await start(roots[who], data);
  const more = await next.turn(false);
  await next.kill();
  if (late.length) note('a round near the write not judged: the host called again before the kill');
  else judge(`${who}, killed near its write, round ${round}`, roots[who], data, [...calls, cut, ...more], cut);
} catch (error) { onRefused = null; note('BAD a round near the write failed', `${who} ${round}: ${error.message.slice(0, 600)}`); }

// The wrapper alone, killed at random while it writes lines of about 6 MB, so that many kills land inside one.
const inside = { patched: 0, stock: 0 };
for (const who of ['patched', 'stock']) for (let round = 0; round < 60 || (inside[who] < 5 && round < 300); round++) {
  const data = join(base, 'writer');
  rmSync(data, { recursive: true, force: true });
  mkdirSync(data);
  const child = spawn('bun', [me, '--writer', roots[who], data], { stdio: ['ignore', 'pipe', 'ignore'] });
  let said = '';
  child.stdout.on('data', part => { said += part; });
  const gone = new Promise(done => child.on('close', (code, signal) => done(signal ?? code)));
  await until('the writer', () => said.startsWith('ready'));
  await sleep(Math.random() * 350);
  child.kill('SIGKILL');
  if (await gone !== 'SIGKILL') { note('BAD the kill never came', `writer ${who} ${round}`); continue; }
  const returned = said.split('\n').slice(1).filter(Boolean).map(Number);
  if (!logs(data).length) { note(`the wrapper killed, ${who}: before its first line`); continue; }
  const { torn } = judge(`the wrapper, ${who}, round ${round}`, roots[who], data, returned.map(n => ({ n, refused: n % 2 === 1 })));
  if (torn.length) inside[who]++;
  note(`the wrapper killed, ${who}: ${torn.length ? 'inside a line' : 'between lines'}`);
}
for (const who of ['patched', 'stock']) if (inside[who] < 5) note('BAD too few kills landed inside a line, so little was tested', `${who}: ${inside[who]}`);

// The two files put in place in the wrong order: the wrapper asks for a name the old adapter doesn't export.
try { const host = await start(roots.wrong, join(base, 'wrong')); await host.kill(); note('only the new wrapper in place: the host starts'); } catch (error) { note(`only the new wrapper in place: the host does not start (${/[^\n]*(?:export|envFlag)[^\n]*/.exec(error.message)?.[0].trim().slice(0, 160) ?? error.message.slice(0, 160)})`); }

for (const [name, n] of Object.entries(tally)) console.log(`${String(n).padStart(6)}  ${name}`);
for (const one of problems) console.log(one);
process.exit(problems.length ? 1 : 0);
