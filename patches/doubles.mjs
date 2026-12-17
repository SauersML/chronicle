// A summary stored twice with different texts: which text does each version keep when it opens the store? Made-up data only.
// node doubles.mjs WITH WITHOUT VERSION...   (WITH, WITHOUT: built context-managers with and without the change; VERSION: released ones)
// The store is written once by each of the two builds. The second copy comes from another writer, before or after the merge, behind or in front.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const S = 'default/autobio:summaries';
const [withDir, withoutDir, ...versions] = process.argv.slice(2);
const root = mkdtempSync(join(tmpdir(), 'cm-doubles-'));
const load = (dir) => import(pathToFileURL(join(resolve(dir), 'dist/src/index.js')).href);
const native = join(resolve(withDir), 'node_modules/@animalabs/chronicle');
const chronicle = JSON.parse(execFileSync('node', ['-p', 'JSON.stringify(require("@animalabs/chronicle/package.json").version)'], { cwd: resolve(withDir), encoding: 'utf8' }));

function install(version) {
  const dir = join(root, `v${version}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies: { '@animalabs/context-manager': version, '@animalabs/chronicle': chronicle }, overrides: { '@animalabs/chronicle': '$@animalabs/chronicle' } }));
  execFileSync('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'inherit' });
  cpSync(native, join(dir, 'node_modules/@animalabs/chronicle'), { recursive: true, force: true, dereference: true });
  return join(dir, 'node_modules/@animalabs/context-manager');
}

const real = [console.error, console.warn];
async function open(cm, path) {
  console.error = console.warn = () => {};
  try {
    const strategy = new cm.AutobiographicalStrategy({ autoTickOnNewMessage: false, speculativeProduction: false });
    const manager = await cm.ContextManager.open({ path, strategy });
    return { strategy, manager, store: manager.getStore() };
  } finally { [console.error, console.warn] = real; }
}

const MERGED = 'the text that was merged', OTHER = 'another text';
async function write(cm, path, when, where) {
  const { strategy, manager, store } = await open(cm, path);
  const ids = Array.from({ length: 4 }, (_, i) => manager.addMessage('user', [{ type: 'text', text: `message ${i}` }]));
  const entry = (id, level, sourceIds, first, last, content) => ({ id, level, content, tokens: 10, sourceLevel: level - 1, sourceIds, sourceRange: { first, last }, created: 0 });
  const one = (content) => entry('L1-0', 1, ids.slice(0, 2), ids[0], ids[1], content);
  const second = () => {
    if (where === 'behind') store.appendToStateJson(S, one(OTHER));
    else store.setStateJson(S, [one(OTHER), ...store.getStateJson(S)]);
  };
  strategy.pushSummary(one(MERGED));
  strategy.pushSummary(entry('L1-1', 1, ids.slice(2), ids[2], ids[3], 'its neighbour'));
  if (when === 'before') second();
  const sources = [...strategy.summaries];
  strategy.pushSummary(entry('L2-2', 2, ['L1-0', 'L1-1'], ids[0], ids[3], 'the merge'));
  for (const source of sources) strategy.setMergedInto(source, 'L2-2');
  if (when === 'after') second();
  const rows = store.getStateJson(S).map((s) => `${s.id}${s.id === 'L1-0' ? (s.content === MERGED ? ' merged text' : ' other text') : ''}${s.mergedInto ? ' names its parent' : ''}`);
  await manager.close();
  return rows;
}

const said = (strategy) => {
  const kept = strategy.summaries.filter((s) => s.id === 'L1-0');
  const parent = kept[0] && (kept[0].parentId ?? kept[0].mergedInto);
  const text = kept.length === 0 ? 'gone' : kept.length > 1 ? `${kept.length} copies` : kept[0].content === MERGED ? 'right text' : kept[0].content === OTHER ? 'OTHER TEXT' : 'ODD TEXT';
  return `${text}${parent === 'L2-2' ? '' : `, parent ${parent ?? 'none'}`}${strategy.summaries.some((s) => s.id === 'L2-2') ? '' : ', merge gone'}`;
};

const builds = { new: await load(withDir), '#532': await load(withoutDir) };
const readers = { ...builds };
for (const version of versions) {
  try { readers[version] = await load(install(version)); } catch (error) { console.log(`${version}: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`); }
}
let [n, differs, worse] = [0, 0, 0];
for (const when of ['before', 'after']) for (const where of ['behind', 'in front']) {
  const answers = {};
  for (const [writer, cm] of Object.entries(builds)) {
    const path = join(root, `store-${n++}`);
    const rows = await write(cm, path, when, where);
    console.log(`\nsecond copy ${when} the merge, ${where}; written by ${writer}: ${rows.join(' | ')}`);
    for (const [name, reader] of Object.entries(readers)) {
      const copy = join(root, `copy-${n++}`);
      cpSync(path, copy, { recursive: true });
      try {
        const first = await open(reader, copy); const got = said(first.strategy); await first.manager.close();
        const back = await open(builds.new, copy); const later = said(back.strategy); await back.manager.close();
        (answers[name] ??= {})[writer] = got;
        console.log(`  ${name}: ${got}${later === got ? '' : `; back in the new version: ${later}`}`);
      } catch (error) { console.log(`  ${name}: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`); (answers[name] ??= {})[writer] = 'error'; }
    }
  }
  for (const [name, a] of Object.entries(answers)) {
    if (a.new !== answers.new.new) { differs++; console.log(`DIFFERS from the new version: ${name}: ${a.new}`); }
    if (a.new !== a['#532']) { worse++; console.log(`DIFFERS from a store #532 wrote: ${name}: ${a.new}, there ${a['#532']}`); }
  }
}
console.log(`\nDOUBLES: ${differs} answers differ from the new version's, ${worse} from the same store written by #532`);
