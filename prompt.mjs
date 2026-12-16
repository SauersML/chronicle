// The system prompt slot of #518: replaced, cleared, changed under a call in flight, and after a reopen.
import { rmSync } from 'node:fs';
import { load, out, say, drain } from './lib.mjs';
const L = await load('p518');
const dir = `${process.env.RUNNER_TEMP}/prompt`;
const kind = (r) => r.messages.some((m) => m.content.some((b) => b.type === 'text' && b.text.includes('You will soon form a new memory'))) ? 'L1' : 'merge';
async function open(path, during, store) {
  const calls = [], strategy = new L.cm.AutobiographicalStrategy({ compressionModel: 'stub', targetChunkTokens: 80, headWindowTokens: 0, recentWindowTokens: 200, mergeThreshold: 2, autoTickOnNewMessage: false, minChunkCharsForLLM: 0, compressionSourceOnlyFallback: true, compressionRefusalCurveFallbacks: 0, compressionSplitFallback: true });
  const box = {};
  const membrane = { complete: async (r) => {
    const at = { kind: kind(r), system: 'system' in r ? r.system : 'NONE', n: calls.length }; calls.push(at);
    const answer = await during?.(box.m, at, calls); at.slot = box.m?.systemPrompt ?? 'NONE';
    if (answer === 'refuse') return { content: [], stopReason: 'refusal', usage: { inputTokens: 1, outputTokens: 0 }, raw: { response: { stop_details: { category: 'bio' } } } };
    const text = `Memory ${calls.length}: ` + 'word '.repeat(30);
    return { content: [{ type: 'text', text }], rawAssistantText: text, toolCalls: [], toolResults: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, details: {}, raw: { response: {} } };
  } };
  box.m = await L.cm.ContextManager.open({ path, strategy, membrane }); return { m: box.m, s: strategy, calls };
}
async function talk(m, from, to) { for (let n = from; n < to; n++) { m.addMessage(n % 2 ? 'Claude' : 'User', say('p', n)); await drain(m); } }
const tally = (calls) => calls.reduce((o, c) => { const k = `${c.kind} sent ${JSON.stringify(c.system)}`; o[k] = (o[k] ?? 0) + 1; return o; }, {});
const fresh = () => rmSync(dir, { recursive: true, force: true });
{ fresh(); const a = await open(dir); a.m.setSystemPrompt('one'); await talk(a.m, 0, 14); const i = a.calls.length; a.m.replaceSystemPrompt('two'); await talk(a.m, 14, 28); const j = a.calls.length; a.m.replaceSystemPrompt(''); await talk(a.m, 28, 42); const k = a.calls.length; a.m.replaceSystemPrompt('three'); a.m.replaceSystemPrompt(undefined); a.m.setSystemPrompt(''); await talk(a.m, 42, 56);
  out('prompt | set one', tally(a.calls.slice(0, i))); out('prompt | replaced by two', tally(a.calls.slice(i, j))); out('prompt | cleared with an empty text', tally(a.calls.slice(j, k))); out('prompt | cleared with undefined, then an empty set', tally(a.calls.slice(k)));
  a.m.replaceSystemPrompt('kept?'); a.m.close();
  const b = await open(dir); await talk(b.m, 56, 66); const n = b.calls.length; b.m.replaceSystemPrompt('after reopen'); await talk(b.m, 66, 80);
  out('prompt | reopened, host has set nothing', tally(b.calls.slice(0, n))); out('prompt | reopened, then set', tally(b.calls.slice(n))); b.m.close(); }
{ // The slot changes while each call is in flight; the call after it must carry what was in force when its own memory began.
  fresh(); let v = 0; const a = await open(dir, async (m) => { await new Promise((r) => setTimeout(r, 1)); m.replaceSystemPrompt(++v % 3 ? `v${v}` : undefined); }); a.m.setSystemPrompt('v0'); await talk(a.m, 0, 50);
  let bad = 0; for (let i = 1; i < a.calls.length; i++) if (a.calls[i].system !== a.calls[i - 1].slot) bad++;
  out('prompt | changed during every call', { calls: a.calls.length, merges: a.calls.filter((c) => c.kind === 'merge').length, callsNotCarryingTheLatest: bad }); a.m.close(); }
{ // Every whole-chunk call is refused, so one memory takes several calls: canonical, source-only, then pieces.
  fresh(); let v = 0; const a = await open(dir, async (m, at) => { m.replaceSystemPrompt(++v % 2 ? undefined : `w${v}`); return at.kind === 'L1' && at.n < 2 ? 'refuse' : undefined; }); a.m.setSystemPrompt('w-start'); await talk(a.m, 0, 6);
  out('prompt | first memory refused twice, slot changed each time', a.calls.slice(0, 6).map((c) => `${c.kind}:${c.system}`)); out('prompt | memories made', a.s.summaries.length); a.m.close(); }
