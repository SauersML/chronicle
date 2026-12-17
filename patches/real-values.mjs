// Do numbers that the released packages store themselves come back different after a restart? Made-up data.
// Run where @animalabs/agent-framework, context-manager, membrane and chronicle are installed: node real-values.mjs PATH_OF_MOCK_MEMBRANE
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as cmLib from '@animalabs/context-manager';
import { AgentFramework } from '@animalabs/agent-framework';
import { Membrane, MockAdapter, NativeFormatter } from '@animalabs/membrane';
const root = mkdtempSync(join(tmpdir(), 'real-'));
const { createMockResponse, MockMembrane } = await import(pathToFileURL(resolve(process.argv[2])).href);
const version = (p) => { try { return createRequire(import.meta.url)(`${p}/package.json`).version; } catch { return '?'; } };
const say = console.log;
say(['agent-framework', 'context-manager', 'membrane', 'chronicle'].map((p) => `${p} ${version(`@animalabs/${p}`)}`).join(', '));
console.warn = console.error = console.info = () => {};
let seed = 99;
const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
const part = async (what, run) => { try { await run(); } catch (error) { say(`${what}: FAILED ${String(error?.stack ?? error).split('\n').slice(0, 4).join(' | ')}`); } };
const report = (what, differ, total) => say(`${what}: ${differ.length} of ${total} restarts give another number${differ.length ? `, for example ${differ.slice(0, 3).map(([a, b]) => `${a} -> ${b}`).join('; ')}` : ''}`);

await part('multiplier', async () => {
  const differ = [];
  let before = null, disk = '';
  const RESTARTS = 200;
  for (let i = 0; i <= RESTARTS; i++) {
    const strategy = new cmLib.AutobiographicalStrategy({ targetChunkTokens: 5_000, recentWindowTokens: 50_000, compressionModel: 'mock', adaptiveResolution: true });
    const manager = await cmLib.ContextManager.open({ path: join(root, 'calibration'), strategy, membrane: new Membrane(new MockAdapter({}), { formatter: new NativeFormatter() }) });
    if (i === 0) for (let m = 0; m < 6; m++) manager.addMessage(m % 2 ? 'Claude' : 'User', [{ type: 'text', text: `turn ${m} ${'lorem ipsum '.repeat(120)}` }]);
    await manager.compile({ maxTokens: 100_000, reserveForResponse: 2_000 });
    if (before !== null && strategy._calibration !== before) differ.push([before, strategy._calibration, disk]);
    // What a provider would count: a whole number of tokens near the estimate.
    strategy.reportRealInputTokens(Math.round(strategy._lastCompileEstimate * (0.85 + random() * 0.3)), { system: 'Be precise.' });
    before = strategy._calibration;
    disk = manager.getStore().getState(strategy.calibrationStateId)?.toString() ?? '';
    await manager.close();
  }
  report('calibration multiplier (context-manager)', differ, RESTARTS);
  if (differ[0]) say(`  in the store it still stands right: ${differ[0][2].slice(0, 120)}`);
});

await part('cost', async () => {
  const differ = [];
  let before = null;
  const RESTARTS = 120;
  for (let i = 0; i <= RESTARTS; i++) {
    const membrane = new MockMembrane();
    const framework = await AgentFramework.create({ storePath: join(root, 'framework'), membrane: membrane.asMembrane(), agents: [], modules: [], syncIntervalMs: 0 });
    const held = framework.getSessionUsage().totals.estimatedCost?.total;
    if (before !== null && held !== before) differ.push([before, held]);
    framework.start();
    const response = createMockResponse([{ type: 'text', text: 'Done.' }]);
    const [input, output] = [1000 + Math.floor(random() * 90_000), 50 + Math.floor(random() * 4000)];
    const cost = { input: (input * 5) / 1e6, output: (output * 25) / 1e6 }; // 5 and 25 dollars a million tokens
    const usage = { inputTokens: input, outputTokens: output, cacheCreationTokens: 0, cacheReadTokens: 0, estimatedCost: { ...cost, total: cost.input + cost.output, currency: 'USD' } };
    response.usage = usage;
    if (response.details) response.details.usage = usage;
    membrane.pushResponse(response);
    const { agent, contextManager } = await framework.createEphemeralAgent({ name: `job-${i}`, model: 'test-model', systemPrompt: 'Do the task.', allowedTools: 'all' });
    contextManager.addMessage('user', [{ type: 'text', text: 'Run once.' }]);
    await framework.runEphemeralToCompletion(agent, contextManager);
    before = framework.getSessionUsage().totals.estimatedCost?.total;
    await framework.stop();
  }
  report('summed cost in dollars (agent-framework)', differ, RESTARTS);
  say(`  last sum: ${before}`);
});

await part('tool call', async () => {
  const COUNT = 2000;
  const path = join(root, 'messages');
  const open = async () => { const strategy = new cmLib.PassthroughStrategy(); return cmLib.ContextManager.open({ path, strategy }); };
  let manager = await open();
  const scales = Array.from({ length: COUNT }, () => (1 + Math.floor(random() * 2000)) / (1 + Math.floor(random() * 2000)));
  scales.forEach((scale, i) => {
    manager.addMessage('Claude', [{ type: 'tool_use', id: `t${i}`, name: 'resize', input: { file: `image-${i}.png`, scale } }]);
    manager.addMessage('User', [{ type: 'tool_result', toolUseId: `t${i}`, content: 'done' }]);
  });
  const window = async (m) => (await m.compile({ maxTokens: 10_000_000, reserveForResponse: 2_000 })).messages.map((x) => JSON.stringify(x));
  const inputs = (m) => m.getAllMessages().flatMap((x) => x.content).filter((b) => b.type === 'tool_use').map((b) => b.input.scale);
  const sent = await window(manager);
  const now = inputs(manager);
  await manager.close();
  manager = await open();
  const then = inputs(manager);
  const off = scales.map((s, i) => [s, then[i]]).filter(([a, b]) => a !== b);
  say(`a number in a stored tool call, width / width (context-manager): ${scales.filter((s, i) => now[i] !== s).length} of ${COUNT} differ before a restart, ${off.length} after it${off.length ? `, for example ${off.slice(0, 3).map(([a, b]) => `${a} -> ${b}`).join('; ')}` : ''}`);
  const after = await window(manager);
  const first = sent.findIndex((m, i) => m !== after[i]);
  say(`  the window compiled before and after the restart: ${sent.filter((m, i) => m !== after[i]).length} of ${sent.length} messages differ, the first is number ${first}`);
  if (first >= 0) { say(`    ${sent[first].slice(0, 230)}`); say(`    ${after[first].slice(0, 230)}`); }
  const [was, is] = [sent, after].map((messages) => Buffer.from(`{"messages":[${messages.join(',')}]}`));
  let at = 0;
  while (at < was.length && was[at] === is[at]) at++;
  say(`  same history, request before and after the restart: ${was.length} and ${is.length} bytes, ${was.equals(is) ? 'equal' : `first difference at byte ${at}`}`);
  await manager.close();
});
process.exit(0);
