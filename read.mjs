// read.mjs PACKAGE/index.js STORE     everything a program sees in the store through chronicle, as JSON (no times)
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
const [, , pkg, path] = process.argv, { JsStore } = createRequire(import.meta.url)(pkg)
const st = JsStore.open({ path }), sha = (b) => b && createHash('sha256').update(b).digest('hex')
const out = { branches: st.listBranches().map((b) => [b.id, b.name, b.head, b.parentId ?? null, b.branchPoint ?? null]).sort(), values: {}, found: {} }
for (const [, name] of out.branches) {
  st.switchBranch(name)
  for (const s of st.listStates().map((x) => x.id).sort()) {
    const v = s === 'files' ? Buffer.from(JSON.stringify(st.treeList(s, null))) : st.getState(s)
    out.values[`${name}/${s}`] = [v?.length ?? null, sha(v), st.getStateLen(s) ?? null]
  }
  for (const v of ['v-3-9999-abcdefghijklmnop', 'v-3-10299-abcdefghijklmnop']) out.found[`${name}/${v}`] = st.queryStateIndexEq('messages', '/f3', v, {}) ?? null
}
st.switchBranch('main')
out.notes = st.query({ types: ['note'], limit: 1000 }).map((r) => [r.id, r.sequence, sha(r.payload)])
out.recovery = st.recovery() ? 'something was repaired' : 'nothing to repair'
console.log(JSON.stringify(out))
st.close()
