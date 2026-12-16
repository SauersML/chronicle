// af.mjs <framework build> <dir> <write|open> <label>: an operator rollback through agent-framework itself.
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readFileSync, writeFileSync } from 'node:fs';
import { ROOT, strategy, membrane, turn, out, RECEIPT, sha } from './lib.mjs';
const [build, dir, what, label] = process.argv.slice(2);
const at = `${ROOT}/b/${build}`, req = createRequire(`${at}/package.json`);
const { AgentFramework } = await import(pathToFileURL(`${at}/dist/src/index.js`));
const { MockMembrane } = await import(pathToFileURL(`${at}/dist/test/helpers/mock-membrane.js`));
const cmLib = await import(pathToFileURL(req.resolve('@animalabs/context-manager')));
const mm = new MockMembrane().asMembrane(); mm.complete = membrane().complete;
const s = strategy(cmLib);
let fw;
try { fw = await AgentFramework.create({ storePath: dir, membrane: mm, agents: [{ name: 'scout', model: 'test-model', systemPrompt: 'You are scout.', strategy: s }], modules: [] }); }
catch (e) { out(label, `the framework does not start: ${e.name}: ${e.message.slice(0, 300)}`); process.exit(0); }
const m = fw.getAgent('scout').getContextManager();
const add = m.addMessage.bind(m), ids = [];
m.addMessage = (p, c) => { const id = add(p, c); m.presentRows([id]); ids.push(id); return id; };
const state = () => ({ branch: m.currentBranch().name, messages: m.getAllMessages().length, seq: s.kvUnifiedReceipts.head?.sequence ?? null, receipt: m.getStore().getStateJson('agents/scout' + RECEIPT)?.format ?? null });
const roll = async (name, id) => { try { const r = await fw.rollbackToMessage('scout', { messageId: id }); out(`${label} | rollback to ${name}`, { ok: true, removed: r.messagesRemoved, ...state() }); } catch (e) { out(`${label} | rollback to ${name}`, `REFUSED ${e.name}: ${e.message.slice(0, 420)}`); out(`${label} | after that refusal`, state()); } };
if (what === 'write') { for (let n = 0; n < 26; n++) await turn({ m, s }, 'a', n); writeFileSync(`${dir}.ids`, JSON.stringify(ids)); out(label, state()); }
else {
  const old = JSON.parse(readFileSync(`${dir}.ids`, 'utf8'));
  out(`${label} | started`, state());
  await roll('a message from before the move', old[old.length - 9]);
  for (let n = 40; n < 44; n++) await turn({ m, s }, 'b', n);
  out(`${label} | four turns later`, state());
  await roll('a message from after the move', ids[ids.length - 4]);
}
await fw.stop(); process.exit(0);
