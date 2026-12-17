// Real old releases against stores this build writes. They refuse one with places and a journal and change
// none of its files, and they read and continue one without. Made-up data only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const OLD = ['0.8.1', '0.6.0'];
const me = fileURLToPath(import.meta.url);
const packageOf = (version) => (version === 'new' ? root : join(root, 'old', version, 'node_modules/@animalabs/chronicle'));

const item = (n) => ({ n, text: `entry ${n} `.repeat(20) });
const appendLog = { id: 'notes', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 10 };

function fill(store, registration) {
  store.registerState(registration);
  store.registerState({ id: 'table', strategy: 'snapshot' });
  for (let n = 0; n < 200; n++) store.appendToStateJson('notes', item(n));
  store.setStateJson('table', { a: 1, b: [1, 2, 3] });
  store.sync();
  store.createBranch('side');
  store.switchBranch('side');
  store.editStateItem('notes', 7, Buffer.from(JSON.stringify(item(1007))));
  store.setStateJson('table', { a: 2 });
  store.switchBranch('main');
  store.compactState('notes');
  store.appendToStateJson('notes', item(200));
  store.sync();
}

const actions = {
  lists: (JsStore, path) => {
    const store = JsStore.create({ path });
    fill(store, { id: 'notes', strategy: 'list' });
    store.close();
  },
  'lists, killed': (JsStore, path) => {
    fill(JsStore.create({ path }), { id: 'notes', strategy: 'list' });
    process.kill(process.pid, 'SIGKILL');
  },
  plain: (JsStore, path) => {
    const store = JsStore.create({ path });
    fill(store, appendLog);
    store.close();
  },
  values: (JsStore, path) => {
    const store = JsStore.open({ path });
    const found = {};
    for (const { name } of store.listBranches()) {
      store.switchBranch(name);
      found[name] = { notes: store.getStateJson('notes'), table: store.getStateJson('table') };
    }
    store.switchBranch('main');
    store.close();
    return found;
  },
  add: (JsStore, path) => {
    const store = JsStore.open({ path });
    store.appendToStateJson('notes', item(5000));
    store.setStateJson('table', { a: 'later' });
    store.close();
  },
  open: (JsStore, path) => JsStore.open({ path }).close(),
  openOrCreate: (JsStore, path) => JsStore.openOrCreate({ path }).close(),
  create: (JsStore, path) => JsStore.create({ path }).close(),
};

if (process.argv[2]) {
  const [version, action, path] = process.argv.slice(2);
  const { JsStore } = createRequire(import.meta.url)(packageOf(version));
  let result;
  try {
    result = { value: actions[action](JsStore, path) ?? null };
  } catch (error) {
    result = { error: String(error.message ?? error) };
  }
  process.stdout.write(JSON.stringify(result));
  process.exit(0);
}

function run(version, action, path) {
  const child = spawnSync(process.execPath, [me, version, action, path], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (action === 'lists, killed') return assert.equal(child.signal, 'SIGKILL', child.stdout + child.stderr);
  assert.equal(child.status, 0, `${version} ${action}: ${child.signal ?? child.status}\n${child.stderr}`);
  return JSON.parse(child.stdout);
}

function done(version, action, path) {
  const result = run(version, action, path);
  assert.ok(!result.error, `${version} ${action}: ${result.error}`);
  return result.value;
}

// Every entry with its kind, mode, size, times, inode and content.
function files(dir) {
  const found = {};
  const walk = (at) => {
    const { mode, size, mtimeNs, ctimeNs, ino } = lstatSync(at, { bigint: true });
    const isFile = lstatSync(at).isFile();
    const content = isFile ? createHash('sha256').update(readFileSync(at)).digest('hex') : null;
    found[relative(dir, at) || '.'] = [mode, size, mtimeNs, ctimeNs, ino].map(String).concat(content);
    if (lstatSync(at).isDirectory()) readdirSync(at).sort().forEach((name) => walk(join(at, name)));
  };
  walk(dir);
  return found;
}

const features = (path) => {
  const manifest = readFileSync(join(path, 'MANIFEST'));
  return manifest[4] === 2 ? manifest.readBigUInt64LE(5) : 0n;
};
const dir = mkdtempSync(join(tmpdir(), 'chronicle-old-releases-'));

for (const version of OLD) {
  const found = JSON.parse(readFileSync(join(packageOf(version), 'package.json'), 'utf8')).version;
  assert.equal(found, version, 'the premise: this is the release it is called');
}

for (const kind of ['lists', 'lists, killed']) {
  const path = join(dir, kind.replace(', ', '-'));
  run('new', kind, path);
  assert.equal(features(path) & 24n, 24n, `the premise: ${kind}: the store names places and the journal`);
  assert.ok(existsSync(join(path, 'state.journal')), `the premise: ${kind}: the store has a journal`);
  const copy = `${path}-read`;
  cpSync(path, copy, { recursive: true });
  const values = done('new', 'values', copy);
  assert.equal(values.main.notes.length, 201);
  assert.deepEqual(values.side.notes[7], item(1007));
  for (const version of OLD) {
    for (const action of ['open', 'openOrCreate', 'create']) {
      const before = files(path);
      const { error } = run(version, action, path);
      assert.ok(error, `${version} ${action} took a store with ${kind}`);
      assert.match(error, action === 'create' ? /./ : /format features/, `${version} ${action}`);
      assert.deepEqual(files(path), before, `${version} ${action} changed the store as it refused`);
      console.log(`ok: ${kind}: ${version} ${action} refuses, ${Object.keys(before).length} entries unchanged: ${error}`);
    }
  }
  assert.deepEqual(done('new', 'values', path), values, `${kind}: this build reads it as before the refusals`);
  console.log(`ok: ${kind}: this build reads every value as before the refusals`);
}

const plain = join(dir, 'plain');
run('new', 'plain', plain);
assert.equal(features(plain), 0n, 'the premise: a store without lists names no feature');
assert.ok(!existsSync(join(plain, 'state.journal')), 'the premise: and has no journal');
const values = done('new', 'values', plain);
for (const version of OLD) {
  const copy = join(dir, `plain-${version}`);
  cpSync(plain, copy, { recursive: true });
  assert.deepEqual(done(version, 'values', copy), values, `${version} reads a store without lists`);
  done(version, 'add', copy);
  const later = done(version, 'values', copy);
  assert.deepEqual(later.main.notes.at(-1), item(5000));
  assert.deepEqual(done('new', 'values', copy), later, `this build reads what ${version} added`);
  done('new', 'add', copy);
  assert.deepEqual(done(version, 'values', copy), done('new', 'values', copy), `${version} goes on after this build`);
  console.log(`ok: without lists: ${version} reads it, adds to it, and this build goes on from there, and back`);
}
