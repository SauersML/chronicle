// The new build leaves a store as a killed host does: 40 synced appends after the last save, then SIGKILL.
const { JsStore } = require(process.argv[3]);
const s = JsStore.openOrCreate({ path: process.argv[2] });
s.registerState({ id: 'messages', strategy: 'append_log', deltaSnapshotEvery: 50, fullSnapshotEvery: 1000 });
s.registerStateFieldIndex('messages', '/timestamp', 'number');
s.registerStateFieldIndex('messages', '/metadata/channelId', 'string');
const item = (i, c) => ({ timestamp: i, metadata: { channelId: c }, text: 'x'.repeat(200) });
for (let i = 0; i < 60000; i++) s.appendToStateJson('messages', item(i, 'c' + (i % 7)));
s.sync();
for (let i = 0; i < 40; i++) { s.appendToStateJson('messages', item(60000 + i, 'late')); s.sync(); }
console.log('left 60040 items, the last 40 synced one by one; killing myself');
process.kill(process.pid, 'SIGKILL');
