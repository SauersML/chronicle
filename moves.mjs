// moves.mjs <build> <dir> <label>: with wren open on main, go to the side branch, come back, and cut a branch at an old message.
import { load, openOn, out, memory } from './lib.mjs';
const [build, dir, label] = process.argv.slice(2);
const L = await load(build);
const store = L.JsStore.openOrCreate({ path: dir });
store.switchBranch('main');
const a = await openOn(L, store, 'agents/wren');
const ids = a.m.getAllMessages().map((x) => x.id);
const step = async (what, f) => { try { await f(); out(`${label} | ${build} ${what}`, { ok: true, on: store.currentBranch().name, seq: a.s.kvUnifiedReceipts.head?.sequence ?? null }); } catch (e) { out(`${label} | ${build} ${what}`, `REFUSED ${e.name}: ${e.message.slice(0, 400)}`); } };
await step('switches to side', () => a.m.switchBranch('side'));
await step('switches back to main', () => a.m.switchBranch('main'));
await step('forks here and now', () => a.m.fork('fork-now'));
await step('switches back to main', () => a.m.switchBranch('main'));
a.m.branchAt(ids[ids.length - 12], 'cut-old');
await step('switches to a branch cut at an older message', () => a.m.switchBranch('cut-old'));
await step('switches back to main', () => a.m.switchBranch('main'));
const R = 'agents/wren/kvunified:presentation-receipt', cut = store.listBranches().find((b) => b.name === 'cut-old');
store.switchBranch('cut-old'); out(`${label} | receipt format on the branch cut at an older message`, String(store.getStateJson(R)?.format)); store.setStateJson(R, null); store.switchBranch('main');
await step('switches to that branch once its own slot is null', () => a.m.switchBranch('cut-old'));
await step('switches back to main', () => a.m.switchBranch('main'));
const { strategy } = await import('./lib.mjs');
try { const c = await a.m.derive({ branch: 'child-old', atSequence: Number(cut.branchPoint), strategy: strategy(L.cm) }); out(`${label} | ${build} derives a child at that older point`, { ok: true, messages: c.getAllMessages().length }); c.close(); } catch (e) { out(`${label} | ${build} derives a child at that older point`, `REFUSED ${e.name}: ${e.message.slice(0, 300)}`); }
try { const c = await a.m.derive({ branch: 'child-now', strategy: (await import('./lib.mjs')).strategy(L.cm) }); out(`${label} | ${build} derives a child`, { ok: true, messages: c.getAllMessages().length }); c.close(); } catch (e) { out(`${label} | ${build} derives a child`, `REFUSED ${e.name}: ${e.message.slice(0, 300)}`); }
a.m.close(); store.sync(); store.close();
