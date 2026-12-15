// new release: leave a store with large state files behind, as a killed host does
const { JsStore } = require('../../index.js');
const dir = process.argv[2];
const s = JsStore.openOrCreate({ path: dir });
s.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 1000 });
s.registerStateFieldIndex('messages', '/timestamp', 'number');
const item = (i, c) => ({ timestamp: i, metadata: { channelId: c }, text: 'x' });
for (let i = 0; i < 60000; i++) s.appendToStateJson('messages', item(i, 'c' + (i % 7)));
s.sync();
const fs = require('fs'), size = () => ['state.bin', 'state-indexes.bin'].map((f) => fs.statSync(dir + '/' + f)).map((x) => x.ino + ':' + x.size).join(' ');
const bytes = ['state.bin', 'state-indexes.bin'].reduce((n, f) => n + fs.statSync(dir + '/' + f).size, 0);
if (bytes < 1 << 20) throw new Error('state files too small to defer: ' + bytes);
const before = size();
for (let i = 0; i < 40; i++) { s.appendToStateJson('messages', item(60000 + i, 'late')); s.sync(); }
if (size() !== before) throw new Error('state files were rewritten: ' + before + ' -> ' + size());
console.log('new release:', bytes, 'bytes of state files left alone over 40 syncs; exiting without close');
process.kill(process.pid, 'SIGKILL');
