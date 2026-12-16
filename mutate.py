# mutate.py 511|518: break the source on purpose, one way at a time, and see whether that PR's own tests notice.
import subprocess, re, sys
R='src/adaptive/kv-unified-receipts.ts'; A='src/strategies/autobiographical.ts'; C='src/context-manager.ts'
M={'511':[('as it is',None,None,None),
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
('bytes of the earlier lists not counted',R,"JSON.stringify(runs).length, this.persistedDeltaBytes);","JSON.stringify(runs).length, 0);"),
],'518':[('as it is',None,None,None),
('replaceSystemPrompt ignores an empty value',C,"this.systemPrompt = text && text.length > 0 ? text : undefined;","if (text && text.length > 0) this.systemPrompt = text;"),
('replaceSystemPrompt only clears',C,"this.systemPrompt = text && text.length > 0 ? text : undefined;","this.systemPrompt = undefined;"),
('replaceSystemPrompt does nothing',C,"this.systemPrompt = text && text.length > 0 ? text : undefined;","void text;"),
('setSystemPrompt clears on an empty value',C,"if (text && text.length > 0) this.systemPrompt = text;","this.systemPrompt = text || undefined;"),
('split-stitch pieces read the live prompt',A,"...(request.system ? { system: request.system } : {}),","...(ctx.systemPrompt ? { system: ctx.systemPrompt } : {}),"),
],'518k':[('as it is',None,None,None),
('L1: the key stays when the prompt is cleared',A,'      ...(ctx.systemPrompt ? { system: ctx.systemPrompt } : {}),\n      // EXPLICIT image-loss opt-in','      system: ctx.systemPrompt,\n      // EXPLICIT image-loss opt-in'),
('L1: no key at all',A,'      ...(ctx.systemPrompt ? { system: ctx.systemPrompt } : {}),\n      // EXPLICIT image-loss opt-in','      \n      // EXPLICIT image-loss opt-in'),
('source-only fallback: the key stays when the prompt is cleared',A,'      sourceOnlyFallbackRequest = {\n        ...(ctx.systemPrompt ? { system: ctx.systemPrompt } : {}),\n','      sourceOnlyFallbackRequest = {\n        system: ctx.systemPrompt,\n'),
('source-only fallback: no key at all',A,'      sourceOnlyFallbackRequest = {\n        ...(ctx.systemPrompt ? { system: ctx.systemPrompt } : {}),\n','      sourceOnlyFallbackRequest = {\n        \n'),
]}[sys.argv[1]]
T={'511':['adaptive/kv-unified-receipts','kv-unified-strategy-integration','state-registration-errors','derive'],'518':['mint-system-prompt','source-only-l1','split-stitch-l1'],'518k':['mint-system-prompt','source-only-l1','split-stitch-l1']}[sys.argv[1]]
for name,f,a,b in M:
    if f:
        s=open(f).read()
        if a not in s: print('RESULT mutation',sys.argv[1],'|',name,': TEXT NOT FOUND',flush=True); continue
        open(f,'w').write(s.replace(a,b,1))
    c=subprocess.run(['npx','tsc'],capture_output=True,text=True)
    o=subprocess.run(['node','--test','--test-timeout=120000']+[f'dist/test/{t}.test.js' for t in T],capture_output=True,text=True).stdout
    n=lambda k:(re.search(rf'^# {k} (\d+)',o,re.M) or [0,'?'])[1]
    bad=[re.sub(r'^\s*not ok \d+ - ','',l)[:110] for l in o.splitlines() if re.match(r'\s*not ok',l) and not l.strip().endswith('.test.js')]
    print('RESULT mutation',sys.argv[1],'|',name,': pass',n('pass'),'fail',n('fail'),'tsc',c.returncode,bad[:2],flush=True)
    if f: open(f,'w').write(s)
