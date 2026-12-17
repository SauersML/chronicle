// NAME MODULE STORE ITEMS: opens it, registers the field indexes as a host does at every start, reads the end, writes one item, closes.
const [, , name, mod, path, items] = process.argv, { JsStore } = require(mod), n = Number(items);
let t = performance.now(); const lap = () => { const x = (performance.now() - t).toFixed(0) + ' ms'; t = performance.now(); return x; };
const s = JsStore.open({ path }), opened = lap();
s.registerStateFieldIndex('messages', '/timestamp', 'number'); s.registerStateFieldIndex('messages', '/metadata/channelId', 'string'); const registered = lap();
const got = s.getStateLen('messages'), last = s.getStateItemJson('messages', n - 1);
console.log(name, 'opened in', opened + ', registered in', registered + ':', got, 'items; last', JSON.stringify(last).slice(0, 80));
if (got !== n || last.timestamp !== n - 1) process.exit(1);
s.appendToStateJson('messages', { timestamp: n, metadata: { channelId: 'after' }, text: name }); s.sync(); s.close();
