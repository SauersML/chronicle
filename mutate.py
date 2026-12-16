import subprocess, re
R='src/adaptive/kv-unified-receipts.ts'; A='src/strategies/autobiographical.ts'
M=[('as it is',None,None,None),
('a kept chain never forgets a replaced base',A,"this.kvUnifiedReceipts.forgetPersistedBase();","void 0;"),
('a replaced base refuses the store',A,"if (!(error instanceof LeafBaseMismatchError)) throw error;","throw error;"),
('base slot not registered',A,"        id: this.kvUnifiedLeafBaseStateId,\n","        id: `${this.kvUnifiedLeafBaseStateId}-x`,\n"),
('base slot not in derivationManifest',A,"        `${ns}/kvunified:presentation-leaf-base`,\n",""),
('receipt written before a new base',R,"    write('base', { format: 3, receiptHash, leafRuns });\n","    write('receipt', this.serializeV3(receiptHash, []));\n    write('base', { format: 3, receiptHash, leafRuns });\n"),
('no use of a base at the head',R,"} else if (base.receiptHash === (head?.receiptHash ?? null)) {","} else if (false) {"),
('never compacts',R,"if (deltas.length >= MAX_PERSISTED_LEAF_DELTAS || deltaBytes * deltas.length > 2 * base.bytes) {","if (false) {"),
('compacts on every write',R,"if (deltas.length >= MAX_PERSISTED_LEAF_DELTAS || deltaBytes * deltas.length > 2 * base.bytes) {","if (true) {"),
('state advances before the write',R,"    write('receipt', this.serializeV3(base.receiptHash, deltas));\n    this.persistedDeltas = deltas;\n    this.persistedDeltaBytes = deltaBytes;\n    this.unpersistedDeltas = [];\n","    this.persistedDeltas = deltas;\n    this.persistedDeltaBytes = deltaBytes;\n    this.unpersistedDeltas = [];\n    write('receipt', this.serializeV3(base.receiptHash, deltas));\n"),
('restore forgets the lists it read',R,"    chain.persistedDeltas = deltas;\n",""),
('restore drops the settled ids',R,"    chain.settled = new Set(settled.filter((id): id is string => typeof id === 'string').slice(-SETTLED_RETAINED));\n    chain.persistedBase","    chain.persistedBase"),
('empty lists pushed again',R,"if (changes.length > 0) this.unpersistedDeltas.push(changes);","this.unpersistedDeltas.push(changes);"),
('no bound on the built table',R,"if (leaves.size > MAX_DECODED_LEAVES) {\n    throw new Error(`kv-unified receipt: leaf deltas","if (false) {\n    throw new Error(`kv-unified receipt: leaf deltas"),
('lists on their own head accepted',R,"if (head !== null && baseRef.receiptHash === head.receiptHash && changing) {","if (false) {"),
]
T=['adaptive/kv-unified-receipts','kv-unified-strategy-integration','state-registration-errors','derive']
for name,f,a,b in M:
    if f:
        s=open(f).read()
        if a not in s: print('RESULT mutation |',name,': TEXT NOT FOUND',flush=True); continue
        open(f,'w').write(s.replace(a,b,1))
    c=subprocess.run(['npx','tsc'],capture_output=True,text=True)
    o=subprocess.run(['node','--test','--test-timeout=120000']+[f'dist/test/{t}.test.js' for t in T],capture_output=True,text=True).stdout
    n=lambda k:(re.search(rf'^# {k} (\d+)',o,re.M) or [0,'?'])[1]
    bad=[re.sub(r'^\s*not ok \d+ - ','',l)[:110] for l in o.splitlines() if re.match(r'\s*not ok',l) and not l.strip().endswith('.test.js')]
    print('RESULT mutation |',name,': pass',n('pass'),'fail',n('fail'),'tsc',c.returncode,bad[:2],flush=True)
    if f: open(f,'w').write(s)
