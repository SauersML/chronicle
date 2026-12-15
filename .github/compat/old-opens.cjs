// the published 0.6.0, the release to roll back to
const { JsStore } = require('@animalabs/chronicle');
const s = JsStore.open({ path: process.argv[2] });
const n = s.getStateLen('messages'), last = s.getStateItemJson('messages', 60039);
console.log('0.6.0 opened it:', n, 'items; last', JSON.stringify(last));
if (n !== 60040 || last.metadata.channelId !== 'late') process.exit(1);
s.close();
