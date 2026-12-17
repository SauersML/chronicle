// What the inference log writes to blobs/, through agent-framework's own logInference. Everything is made up.
//   main     two whole bodies a turn: the compiled request, and the response with the last request sent in it
//   #1114    one whole body a turn: the last request sent
//   pieces   #1114 with this change
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { AgentFramework } from './dist/src/index.js';
import { MockMembrane } from './dist/test/helpers/mock-membrane.js';

const TURNS = Number(process.env.TURNS ?? 100);
const FULL = 1_500_000, FOLD = 200_000;
const HOME = process.env.WORK_DIR;

function source(seed) {
  let s = BigInt(seed);
  return () => {
    s ^= (s << 13n) & 0xffffffffffffffffn; s ^= s >> 7n; s ^= (s << 17n) & 0xffffffffffffffffn;
    return Number(s % 1_000_003n) / 1_000_003;
  };
}

/** One made-up life: yields each turn's compiled request and the last request sent. */
function* life({ folds = true, movingStart = false, images = false, short = false }) {
  const next = source(20260101);
  const pick = (chars, n) => Array.from({ length: n }, () => chars[Math.floor(next() * chars.length)]).join('');
  const words = Array.from({ length: 4000 }, () => pick('abcdefghijklmnopqrstuvwxyz', 2 + Math.floor(next() * 8)));
  const text = (bytes) => { let out = ''; while (out.length < bytes) out += words[Math.floor(next() * words.length)] + (next() < 0.1 ? '.\n' : ' '); return out.slice(0, bytes); };
  const base64 = (bytes) => { const b = Buffer.alloc(Math.floor(bytes * 3 / 4)); for (let i = 0; i < b.length; i++) b[i] = Math.floor(next() * 256); return b.toString('base64'); };
  let system = text(short ? 2_000 : 20_000), day = 1;
  const tools = Array.from({ length: short ? 4 : 40 }, (_, i) => ({ name: `tool_${i}`, description: text(1_000), schema: { type: 'object', properties: { a: { type: 'string', description: text(300) } } } }));
  let summaries = [], rows = [];
  const add = (role, block, bytes) => rows.push({ role, block, bytes });
  const size = () => summaries.concat(rows).reduce((n, r) => n + r.bytes, 0);
  const turn = (i) => {
    add('user', { kind: 'text', text: text(800) }, 800);
    if (images && i % 5 === 0) add('user', { kind: 'image', data: base64(200_000) }, 200_000);
    for (let round = Math.floor(next() * 4); round > 0; round--) {
      const id = `toolu_${pick('0123456789abcdef', 24)}`, bytes = 500 + Math.floor(next() * 6_000);
      add('assistant', { kind: 'use', id, name: `tool_${Math.floor(next() * tools.length)}`, input: { a: text(200) } }, 300);
      add('user', { kind: 'result', id, text: text(bytes) }, bytes);
    }
    add('assistant', { kind: 'text', text: text(900) }, 900);
  };
  if (!short) for (let i = 1; size() < FULL - FOLD; i++) turn(i);
  const block = (b, sent) => b.kind === 'text' ? { type: 'text', text: b.text }
    : b.kind === 'use' ? { type: 'tool_use', id: b.id, name: b.name, input: b.input }
    : b.kind === 'image' ? { type: 'image', source: sent ? { type: 'base64', media_type: 'image/png', data: b.data } : { type: 'base64', mediaType: 'image/png', data: b.data } }
    : { type: 'tool_result', [sent ? 'tool_use_id' : 'toolUseId']: b.id, content: [{ type: 'text', text: b.text }] };
  const MARK = { cache_control: { type: 'ephemeral', ttl: '1h' } };
  for (let i = 0; i < TURNS; i++) {
    if (short) { rows = []; summaries = []; for (let k = 0; k < 4; k++) turn(1); }
    if (movingStart && i % 10 === 0) day++;
    if (movingStart && i % 40 === 39) tools[7].description = text(1_000);
    const start = rows.length, note = `[context: ${text(600)}]`;
    turn(i);
    const front = movingStart ? `Today is day ${day}.\n${system}` : system;
    const before = summaries.concat(rows.slice(0, start + 1)), all = summaries.concat(rows.slice(0, -1));
    const at = new Set([summaries.length, all.length - 12, all.length - 1]);
    yield {
      compiled: {
        messages: before.map((r) => ({ participant: r.role === 'user' ? 'someone' : 'agent', content: [block(r.block, false)] })).concat({ participant: 'someone', content: [{ type: 'text', text: note }] }),
        system: front, tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.schema })), config: { model: 'm', maxTokens: 8192 }, promptCaching: true,
      },
      sent: {
        model: 'm', max_tokens: 8192, stream: true, system: [{ type: 'text', text: front, ...MARK }],
        tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.schema })),
        messages: all.map((r, k) => ({ role: r.role, content: [{ ...block(r.block, true), ...(at.has(k) ? MARK : {}) }] })).concat({ role: 'user', content: [{ type: 'text', text: note }] }),
      },
      reply: { id: `msg_${i}`, content: [{ type: 'text', text: rows.at(-1).block.text }], stop_reason: 'end_turn' },
    };
    if (folds && !short && size() >= FULL) {
      for (let taken = 0; taken < FOLD;) taken += rows.shift().bytes;
      summaries.push({ role: 'assistant', block: { kind: 'text', text: text(4_000) }, bytes: 4_000 });
    }
  }
}

const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
function blobs(dir) {
  let bytes = 0, blocks = 0, count = 0;
  for (const file of files(join(dir, 'blobs'))) { const n = statSync(file).size; bytes += n; blocks += Math.ceil(n / 4096) * 4096; count++; }
  return { bytes, blocks, count };
}
const open = (storePath) => AgentFramework.create({ storePath, membrane: new MockMembrane().asMembrane(), agents: [], modules: [], syncIntervalMs: 0 });
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const kb = (n) => (n / 1e3).toFixed(1).padStart(9);

const LIVES = {
  'long history, nothing folded': { folds: false },
  'with summaries': {},
  'and a start that changes': { movingStart: true },
  'and images': { movingStart: true, images: true },
  'short one-off requests': { short: true },
};
console.log(`${typeof Bun === 'undefined' ? `Node ${process.version}` : `Bun ${Bun.version}`}, ${TURNS} turns each, after the first: kB a turn, kB on 4 KiB blocks, files a turn, thread held (ms, median; network disk)`);
for (const [name, options] of Object.entries(LIVES)) {
  console.log(`\n${name}`);
  for (const way of ['main', '#1114', 'pieces']) {
    const dir = mkdtempSync(join(HOME, 'store-'));
    let framework = await open(dir);
    const store = framework.getStore();
    if (way !== 'pieces') store.storeBlobAsync = undefined;   // the path of a store without pieces: whole bodies
    const settle = () => way === 'pieces' ? store.storeBlobAsync(Buffer.from('last'), 'text/plain') : undefined;
    const held = [], sums = [];
    let first, body = 0;
    for (const { compiled, sent, reply } of life(options)) {
      const entry = { timestamp: 0, agentName: 'a', requestId: 'r', success: true, durationMs: 1,
        ...(way === 'main' ? { request: compiled, response: { response: reply, request: sent } } : { request: sent, response: { response: reply } }) };
      const began = performance.now();
      framework.logInference(entry);
      held.push(performance.now() - began);
      await settle();
      first ??= blobs(dir);
      body += JSON.stringify(sent).length;
      sums.push(entry);
    }
    const all = blobs(dir), more = TURNS - 1;
    await framework.stop();
    framework = await open(dir);
    sums.forEach((entry, i) => {
      const back = framework.getInferenceLog(i).entry;
      assert.deepEqual([back.request, back.response], [entry.request, entry.response], `turn ${i} reads back`);
    });
    await framework.stop();
    console.log(`  ${way.padEnd(7)}${kb((all.bytes - first.bytes) / more)}${kb((all.blocks - first.blocks) / more)}${((all.count - first.count) / more).toFixed(1).padStart(8)}${middle(held).toFixed(1).padStart(8)}   body ${(body / TURNS / 1e6).toFixed(2)} MB, first turn ${kb(first.bytes).trim()} kB, all ${TURNS} read back after a restart`);
  }
}
