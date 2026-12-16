import subprocess, re
R='src/adaptive/kv-unified-receipts.ts'; A='src/strategies/autobiographical.ts'
M=[('as it is',None,None,None),
('state advances before the write',R,"    write('receipt', this.serializeV3(base.receiptHash, deltas));\n    this.persistedDeltas = deltas;\n    this.persistedDeltaBytes = deltaBytes;\n    this.unpersistedDeltas = [];\n","    this.persistedDeltas = deltas;\n    this.persistedDeltaBytes = deltaBytes;\n    this.unpersistedDeltas = [];\n    write('receipt', this.serializeV3(base.receiptHash, deltas));\n"),
('restore forgets the lists it read',R,"    chain.persistedDeltas = deltas;\n",""),
('restore drops the settled ids',R,"    chain.settled = new Set(settled.filter((id): id is string => typeof id === 'string').slice(-SETTLED_RETAINED));\n    chain.persistedBase","    chain.persistedBase"),
]
T=['adaptive/kv-unified-receipts','kv-unified-strategy-integration','state-registration-errors','derive']
open('test/adaptive/kv-unified-receipts.test.ts','a').write(open('../../probe/carried.test.txt').read())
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
