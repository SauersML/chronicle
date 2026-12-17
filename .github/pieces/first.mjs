// How long the first body takes, which shares nothing yet, and what a stop right after it costs the main thread.
// Then: do replies share anything with the requests after them? Everything is made up.
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { AgentFramework } from './dist/src/index.js';
import { MockMembrane } from './dist/test/helpers/mock-membrane.js';

const HOME = process.env.WORK_DIR;
let seed = 88172645463325252n;
const random = () => {
  seed ^= (seed << 13n) & 0xffffffffffffffffn; seed ^= seed >> 7n; seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return Number(seed % 1_000_003n) / 1_000_003;
};
const words = Array.from({ length: 4000 }, () => Math.floor(random() * 36 ** 6).toString(36));
const text = (bytes) => { let out = ''; while (out.length < bytes) out += words[Math.floor(random() * words.length)] + ' '; return out.slice(0, bytes); };
const row = (bytes) => ({ role: 'user', content: [{ type: 'text', text: text(bytes) }] });
const files = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => statSync(join(e.parentPath, e.name)).size);
const open = () => {
  const storePath = mkdtempSync(join(HOME, 'store-'));
  return AgentFramework.create({ storePath, membrane: new MockMembrane().asMembrane(), agents: [], modules: [], syncIntervalMs: 0 })
    .then((framework) => ({ framework, blobs: () => files(join(storePath, 'blobs')) }));
};
const log = (framework, bodies) => framework.logInference({ timestamp: 0, agentName: 'a', requestId: 'r', success: true, durationMs: 1, ...bodies });
const under = (framework) => Promise.all(framework.logBodiesUnderWay.values());
const middle = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
const ms = (list) => `${middle(list).toFixed(1)} ms (${Math.min(...list).toFixed(1)} to ${Math.max(...list).toFixed(1)})`;

console.log(`${process.platform} ${process.arch}, Node ${process.version}, a request of 1.56 MB, five stores, median (range)`);
const took = { whole: [], held: [], first: [], second: [], stop: [], blocked: [] };
let count;
for (let round = 0; round < 5; round++) {
  const messages = Array.from({ length: 780 }, () => row(1_950));
  const later = [...messages, row(1_950)];
  {
    const { framework } = await open();
    const bytes = Buffer.from(JSON.stringify({ messages }));
    const began = performance.now();
    framework.getStore().storeBlob(bytes, 'application/json');
    took.whole.push(performance.now() - began);
    await framework.stop();
  }
  {
    const { framework, blobs } = await open();
    const began = performance.now();
    log(framework, { request: { messages } });
    took.held.push(performance.now() - began);
    await under(framework);
    took.first.push(performance.now() - began);
    count = blobs().length;
    const again = performance.now();
    log(framework, { request: { messages: later } });
    await under(framework);
    took.second.push(performance.now() - again);
    await framework.stop();
  }
  {
    const { framework } = await open();
    log(framework, { request: { messages } });
    const began = performance.now();
    let last = began, longest = 0;
    const tick = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
    await framework.stop();
    longest = Math.max(longest, performance.now() - last);
    clearInterval(tick);
    took.stop.push(performance.now() - began);
    took.blocked.push(longest);
  }
}
console.log(`  whole, as before: the main thread waits ${ms(took.whole)}`);
console.log(`  in pieces: the main thread waits ${ms(took.held)}`);
console.log(`  the first body is stored after ${ms(took.first)}, in ${count} files`);
console.log(`  the second, with one row more, after ${ms(took.second)}`);
console.log(`  a stop right after the first takes ${ms(took.stop)}, and holds the main thread at most ${ms(took.blocked)} at a time`);

console.log('\nreplies that the next request repeats, 30 turns: kB and files a turn');
for (const size of [12_000, 30_000, 100_000]) {
  for (const way of ['whole', 'in pieces']) {
    const { framework, blobs } = await open();
    const store = framework.getStore(), native = store.storeBlobAsync.bind(store);
    if (way === 'whole') store.storeBlobAsync = (bytes, type, options) => native(bytes, type, { chunked: options.chunked && !bytes.subarray(0, 12).equals(Buffer.from('{"response":')) });
    const messages = Array.from({ length: 100 }, () => row(1_950));
    log(framework, { request: { messages } });
    await under(framework);
    const before = blobs();
    for (let turn = 0; turn < 30; turn++) {
      const content = [{ type: 'text', text: text(size) }];
      log(framework, { request: { messages }, response: { response: { id: `m${turn}`, content, stop_reason: 'end_turn' } } });
      messages.push({ role: 'assistant', content }, row(800));
      await under(framework);
    }
    const after = blobs(), sum = (list) => list.reduce((a, b) => a + b, 0);
    console.log(`  replies of ${size / 1e3} kB ${way.padEnd(9)} ${((sum(after) - sum(before)) / 30e3).toFixed(1).padStart(7)} kB ${((after.length - before.length) / 30).toFixed(1).padStart(6)} files`);
    await framework.stop();
  }
}
