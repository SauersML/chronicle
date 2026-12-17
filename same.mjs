// Do the new bytes of a logged request body already stand in records.log? The released agent-framework, context-manager, membrane and chronicle
// on a made-up conversation; only the server that answers in the provider's place is written here. node same.mjs TURNS
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { AnthropicAdapter, AnthropicXmlFormatter, Membrane, NativeFormatter } from '@animalabs/membrane';
import { JsStore } from '@animalabs/chronicle';
const { AgentFramework, AutobiographicalStrategy } = await import('@animalabs/agent-framework');

const TURNS = Number(process.argv[2] ?? 300), XML = process.argv[3] === 'xml';
let seed = Number(process.argv[4] ?? 11); const begun = Date.now();
const random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
const below = n => Math.floor(random() * n);
const pick = list => list[below(list.length)];
const words = Array.from({ length: 3000 }, () => Array.from({ length: 2 + below(8) }, () => String.fromCharCode(97 + below(26))).join(''));
const special = ['größer', 'Übung', 'naïve', '"so"', "it's", '🙂', '👩‍💻', '日本語', '—', 'C:\\temp\\x', '<b>', '&amp;', '50 %'];
const line = n => { let s = ''; while (s.length < n) s += (random() < 0.06 ? pick(special) : pick(words)) + (random() < 0.1 ? '. ' : ' '); return s.trim(); };
const prose = n => { let s = ''; while (s.length < n) s += line(80 + below(300)) + pick(['\n', '\n\n', '\n- ', ' ']); return s; };
const code = n => { let s = ''; while (s.length < n) s += `${'\t'.repeat(below(4))}const ${pick(words)} = ${pick(words)}("${pick(words)}\\n", { ${pick(words)}: ${below(9999)} }); // ${line(20)}\n`; return s; };
const shell = n => { let s = ''; while (s.length < n) s += `\u001b[3${below(8)}m${pick(words)}\u001b[0m ${line(40)}\r\n`; return s; };
const image = () => { // a real PNG of noise
  const side = 120, raw = Buffer.alloc((side * 3 + 1) * side); for (let i = 0; i < raw.length; i++) raw[i] = i % (side * 3 + 1) ? below(256) : 0;
  const part = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(8 + data.length + 4); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), 8 + data.length); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(side, 0); head.writeUInt32BE(side, 4); head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', deflateSync(raw)), part('IEND', Buffer.alloc(0))]).toString('base64');
};

// The server in the provider's place.
let rounds = 0, chats = 0, folds = 0, calls = 0;
const server = createServer((request, response) => {
  const parts = []; request.on('data', x => parts.push(x)); request.on('end', () => {
    const text = Buffer.concat(parts).toString(), asked = JSON.parse(text || '{}');
    const json = body => { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
    if (request.url.includes('count_tokens')) return json({ input_tokens: Math.ceil(text.length / 4) });
    const content = [], stops = [];
    const thoughts = () => { if (!XML && asked.thinking && random() < 0.7) content.push({ type: 'thinking', thinking: prose(200 + below(1500)), signature: Buffer.from(Array.from({ length: 200 + below(500) }, () => below(256))).toString('base64') }); };
    if (asked.model === 'zz-summary') { folds++; content.push({ type: 'text', text: prose(900 + below(900)) }); }
    else {
      chats++; thoughts();
      if (rounds > 0) {
        rounds--; const asks = [];
        content.push({ type: 'text', text: line(40 + below(200)) });
        for (let k = 0; k <= below(2); k++) asks.push({ type: 'tool_use', id: `toolu_${String(++calls).padStart(24, '0')}`, name: asked.tools?.[below(2)]?.name ?? 'desk--read',
          input: random() < 0.5 ? { path: `/src/${pick(words)}/${pick(words)}.ts`, from: below(900), exact: random() < 0.5, note: line(60 + below(200)) } : { path: `/doc/${pick(words)}.md`, text: pick([prose, code])(300 + below(1500)), options: { zoom: 1.5, after: [1, 2, below(99)], 'a b': null } } });
        if (!XML) content.push(...asks);
        else { content.at(-1).text += `\n\n<function_calls>\n${asks.map(a => `<invoke name="${pick(['desk--read', 'desk--write'])}">\n${Object.entries(a.input).map(([k, v]) => `<parameter name="${k}">${typeof v === 'string' ? v : JSON.stringify(v)}</parameter>`).join('\n')}\n</invoke>`).join('\n')}\n`; stops.push('</function_calls>'); }
      } else content.push({ type: 'text', text: prose(150 + below(2200)) });
    }
    const usage = { input_tokens: Math.ceil(text.length / 4), output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    const stop = stops.length ? 'stop_sequence' : content.some(x => x.type === 'tool_use') ? 'tool_use' : 'end_turn', message = { id: `msg_${chats}_${folds}`, type: 'message', role: 'assistant', model: asked.model, stop_sequence: null };
    if (!asked.stream) return json({ ...message, content, stop_reason: stop, usage });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = data => response.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
    send({ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage } });
    content.forEach((block, index) => {
      send({ type: 'content_block_start', index, content_block: block.type === 'text' ? { type: 'text', text: '' } : block.type === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { ...block, input: {} } });
      const all = block.text ?? block.thinking ?? JSON.stringify(block.input), letters = [...all];
      for (let i = 0; i < letters.length; i += 400) { const piece = letters.slice(i, i + 400).join(''); send({ type: 'content_block_delta', index, delta: block.type === 'text' ? { type: 'text_delta', text: piece } : block.type === 'thinking' ? { type: 'thinking_delta', thinking: piece } : { type: 'input_json_delta', partial_json: piece } }); }
      if (block.type === 'thinking') send({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } });
      send({ type: 'content_block_stop', index });
    });
    send({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: stops[0] ?? null }, usage: { output_tokens: 50 } }); send({ type: 'message_stop' }); response.end();
  });
});
await new Promise(done => server.listen(0, '127.0.0.1', done));

const schema = more => ({ type: 'object', properties: { path: { type: 'string' }, ...more } });
const definitions = [[line(200), schema({ from: { type: 'number' }, exact: { type: 'boolean' }, note: { type: 'string' } })], [line(300), schema({ text: { type: 'string' }, options: { type: 'object' } })]]; let ran = 0;
const desk = {
  name: 'desk', async start() {}, async stop() {},
  getTools: () => definitions.map(([description, inputSchema], i) => ({ name: ['read', 'write'][i], description, inputSchema })),
  async handleToolCall() { ran++; const n = pick([200, 800, 2000, 5000, 9000]), kind = below(10); return { success: true, data: kind < 4 ? code(n) : kind < 7 ? prose(n) : kind < 8 ? shell(n) : { ok: true, rows: Array.from({ length: Math.ceil(n / 300) }, () => ({ id: below(1e9), text: line(250) })) } }; },
  async onProcess(event) { return event.type === 'external-message' ? { addMessages: [{ participant: event.metadata.who, content: event.content }], requestInference: true } : {}; },
};
const dir = mkdtempSync(join(tmpdir(), 'same-')), storePath = join(dir, 'store');
const membrane = new Membrane(new AnthropicAdapter({ apiKey: 'made-up', baseURL: `http://127.0.0.1:${server.address().port}`, cacheKeepalive: { enabled: false } }), { formatter: XML ? new AnthropicXmlFormatter() : new NativeFormatter(), assistantParticipant: 'agent' });
const framework = await AgentFramework.create({ storePath, membrane, modules: [desk], agents: [{ name: 'agent', model: 'claude-sonnet-4-5', systemPrompt: prose(8000), maxTokens: 4000, contextBudgetTokens: 90_000, ...(XML ? {} : { thinking: { enabled: true, budgetTokens: 1500 } }),
  strategy: new AutobiographicalStrategy({ compressionModel: 'zz-summary', headWindowTokens: 2000, recentWindowTokens: 25_000, targetChunkTokens: 3000, mergeThreshold: 6 }) }] });
for (let t = 0; t < TURNS; t++) {
  rounds = pick([0, 0, 1, 1, 2, 3]);
  const content = [{ type: 'text', text: pick([line, prose, prose, code])(20 + below(1500)) }];
  if (t === Math.floor(TURNS / 2)) content.push({ type: 'image', source: { type: 'base64', mediaType: 'image/png', data: image() } });
  framework.pushEvent({ type: 'external-message', source: 'made-up', content, metadata: { who: pick(['Nora', 'Ben', 'user']) } });
  await framework.runUntilIdle();
}
await framework.stop(); server.close();
console.log(`${TURNS} turns, ${chats} chat calls, ${folds} summary calls, ${ran} tool calls run, ${XML ? 'XML' : 'native'} form, ${Math.round((Date.now() - begun) / 1000)} s`);

// The log as it lies on the disk, and which record is whose.
const log = readFileSync(join(storePath, 'records.log')), records = [];
for (let at = 0; at < log.length;) {
  const start = at; if (log.toString('latin1', at, at + 3) !== 'REC') throw new Error(`no record at ${at}`);
  at += 38; const type = log.toString('utf8', at + 2, at + 2 + log.readUInt16LE(at)); at += 2 + log.readUInt16LE(at) + 1;
  const size = log.readUInt32LE(at); at += 4; const from = at; at += size;
  at += 2 + 8 * log.readUInt16LE(at); at += 2 + 8 * log.readUInt16LE(at); at += 4;
  let name = type, op = '';
  if (type === 'state_update') {
    const key = log.indexOf('state_id', from); if (key < 0 || key > from + 200) throw new Error(`no state's name: ${log.toString('latin1', from, from + 80)}`);
    const p = key + 8, c = log[p], short = (c & 0xe0) === 0xa0; if (!short && c !== 0xd9) throw new Error(`a name that starts with ${c}`);
    name = short ? log.toString('utf8', p + 1, p + 1 + (c & 31)) : log.toString('utf8', p + 2, p + 2 + log[p + 1]);
    const o = log.indexOf('operation', p) + 9; if (o < p || o > p + 200 || log[o] !== 0x81) throw new Error(`no operation: ${log.toString('latin1', from, from + 200)}`);
    op = log.toString('utf8', o + 2, o + 2 + (log[o + 1] & 31));
  }
  records.push({ start, from, end: from + size, name, op });
}
const store = JsStore.open({ path: storePath });
const entries = store.getStateJson('framework/inference-log');
const bodies = { wire: [], compiled: [] };
for (const entry of entries) {
  if (!entry.response?.blobId || !entry.request?.blobId) continue;
  const at = log.indexOf(entry.response.blobId); if (at < 0) throw new Error('an entry is not found in the log');
  const sent = JSON.parse(store.getBlob(entry.response.blobId).toString()).request;
  bodies.wire.push([at, Buffer.from(JSON.stringify(sent))]); bodies.compiled.push([at, store.getBlob(entry.request.blobId)]);
}
store.close();
const byState = {}; for (const r of records) (byState[r.name] ??= [0, 0]).forEach((_, i, a) => { a[i] += i ? r.end - r.from : 1; });
console.log(`log ${log.length} bytes, ${records.length} records, ${entries.length} log entries, ${bodies.wire.length} bodies in blobs`);
console.log('states:', Object.entries(byState).sort((a, b) => b[1][1] - a[1][1]).slice(0, 14).map(([k, [n, b]]) => `${k} ${n} x, ${b} B`).join('; '));
// What the inference log itself holds of small requests and answers must not count as found.
const kept = {}, blank = {};
for (const r of records) { const raw = r.name !== 'framework/inference-log' && ['Append', 'AppendMany', 'Edit'].includes(r.op), into = raw ? kept : blank; into[`${r.name} ${r.op}`] = (into[`${r.name} ${r.op}`] ?? 0) + r.end - r.from; if (!raw) log.fill(0, r.from, r.end); }
const top = o => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 9).map(([k, n]) => `${k} ${n}`).join('; ');
console.log('looked in:', top(kept)); console.log('left out: ', top(blank));

const recordAt = place => { let a = 0, b = records.length; while (b - a > 1) { const m = (a + b) >> 1; if (records[m].start <= place) a = m; else b = m; } return a; };
const kinds = [[/\/(thinking|signature)$/, 'thinking'], [/^\/system/, 'system prompt'], [/^\/tools/, 'tool definitions'], [/cache_control|cacheControl/, 'cache marks'], [/\/source\/data$|\/data$/, 'image'], [/\/input$/, 'tool input'], [/\/content\/\*\/content(\/\*\/text)?$/, 'tool result'], [/^\/messages\/\*\/content(\/\*\/text)?$/, 'text']];
function spans(b) { // where each string stands in the JSON, and what it is
  const out = []; let i = 0;
  const skip = () => { for (i++; b[i] !== 34; i++) if (b[i] === 92) i++; i++; };
  const value = path => {
    const s = i, whole = /\/input$|cache_?[cC]ontrol$/.test(path);
    if (b[i] === 123 || b[i] === 91) { const close = b[i] === 123 ? 125 : 93; i++; while (b[i] !== close) { let key = '*'; if (close === 125) { const k = i; skip(); key = b.toString('utf8', k + 1, i - 1); i++; } value(whole ? `${path}/.` : `${path}/${key}`); if (b[i] === 44) i++; } i++; if (whole) out.push([s, i, path]); }
    else { if (b[i] === 34) skip(); else while (![44, 93, 125].includes(b[i])) i++; if (!path.endsWith('/.')) out.push([s, i, path]); }
  };
  value(''); return out.filter(x => kinds.some(([k]) => k.test(x[2]))).map(([s, e, p]) => [s, e, kinds.find(([k]) => k.test(p))[1]]).sort((a, b) => a[0] - b[0]);
}
for (const [form, list] of Object.entries(bodies)) {
  const work = join(dir, form); mkdirSync(work); writeFileSync(join(work, 'log'), log);
  writeFileSync(join(work, 'list'), list.map(([at], k) => `${at} ${k}`).join('\n')); list.forEach(([, b], k) => writeFileSync(join(work, String(k)), b));
  for (const [least, whole] of form === 'wire' ? [[64], [256], [64, 'whole']] : [[64]]) {
    const found = execFileSync('./same', [work, String(least), whole ?? 'new'], { maxBuffer: 1 << 30 }).toString().trim().split('\n').map(x => x.split(' ').map(Number));
    const tally = {}, from = {}, samples = {}; const total = [0, 0, 0], back = [0, 0, 0, 0, 0], used = new Set(); let copies = 0;
    const where = list.map(([, b]) => spans(b));
    for (const [k, s, e, kind, place] of found) {
      total[kind] += e - s; if (kind === 0) { copies++; const r = records[recordAt(place)]; used.add(`${k} ${r.start}`); const far = list[k][0] - place; back[[2 ** 16, 2 ** 18, 2 ** 20, 2 ** 22, Infinity].findIndex(x => far <= x)] += e - s; const w = `${r.name} ${r.op}`; from[w] = (from[w] ?? 0) + e - s; }
      let left = e - s;
      for (const [a, z, what] of where[k]) { const n = Math.min(e, z) - Math.max(s, a); if (n > 0) { (tally[what] ??= [0, 0, 0])[kind] += n; left -= n; if (kind === 2 && what !== 'image' && n > 3) (samples[what] ??= []).push([n, list[k][1].toString('utf8', Math.max(0, s - 25), Math.min(e, s + 70) + 15)]); } }
      if (left) (tally['JSON around'] ??= [0, 0, 0])[kind] += left;
    }
    const sum = total[0] + total[1] + total[2], count = new Set(found.map(x => x[0])).size, size = [...new Set(found.map(x => x[0]))].reduce((a, k) => a + list[k][1].length, 0);
    console.log(`\n== ${form} body, ${whole ? 'ALL bytes of every 20th body' : 'bytes new against the body before'}, runs of at least ${least}: ${count} bodies of ${Math.round(size / count)} B, ${Math.round(sum / count)} B a body looked for`);
    console.log(`in the log before the body's entry ${(100 * total[0] / sum).toFixed(1)} %, only later ${(100 * total[1] / sum).toFixed(1)} %, nowhere ${(100 * total[2] / sum).toFixed(1)} %; without the image ${(100 * total[0] / (sum - (tally.image?.reduce((a, b) => a + b) ?? 0))).toFixed(1)} %; ${(copies / count).toFixed(1)} copies a body out of ${(used.size / count).toFixed(1)} records; left over ${Math.round((total[1] + total[2]) / count)} B a body`);
    console.log(`  how far back, share of the found bytes: ${back.map(n => (100 * n / total[0]).toFixed(1)).join(' %, ')} % (steps 64 KiB, 256 KiB, 1 MiB, 4 MiB, more)`);
    for (const [what, t] of Object.entries(tally).sort((a, b) => b[1].reduce((x, y) => x + y) - a[1].reduce((x, y) => x + y))) console.log(`  ${what.padEnd(18)} before ${t[0]}, later ${t[1]}, nowhere ${t[2]}`);
    console.log('  found in:', Object.entries(from).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, n]) => `${k} ${n}`).join('; '));
    if (least === 64 && !whole) for (const [what, s] of Object.entries(samples)) { s.sort((a, b) => b[0] - a[0]); console.log(`  not found, ${what}: ${s.length} places; largest:`); for (const [n, x] of [...s.slice(0, 4), ...s.slice(Math.floor(s.length / 2), Math.floor(s.length / 2) + 3)]) console.log(`    ${n} B ${JSON.stringify(x)}`); }
  }
}
