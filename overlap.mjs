// Subagent-shaped sessions under the knowledge strategy: does the overlap guard refuse chunks, and what stays unsummarized?
//   overlap.mjs run <build>            whole sessions with one build
//   overlap.mjs four <build>           instant summaries and ones a message late, screenshots too, with a second count of what a request lacks
//   overlap.mjs sizes <build>          failed turns by tool-result size, results per round and budget
//   overlap.mjs lists <build>          results stored as lists of text blocks, summaries instant to three messages late
//   overlap.mjs late <build>           a run that builds its request at the start and once more after an interruption, at rounds 1 to 160
//   overlap.mjs live <build>           runs that compile as rarely as a live subagent: how many end in a refusal
//   (run, sizes and carry compile before every round: a refusal there is a moment at which a compile would be refused, not a live turn that fails)
//   overlap.mjs carry <from> <to>      half a session with one build, stopped as it stands, the rest with the other
import { load, heard, out } from './lib.mjs';
const [what, first, second] = process.argv.slice(2);
const seedsFor = (lag) => lag === 2 || lag === 'varied' ? 20 : 12, LAGS = [2, 'varied'], ROUNDS = 90, T = process.env.RUNNER_TEMP;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The host's settings for a subagent.
const settings = { headWindowTokens: 2000, recentWindowTokens: 80000, compressionModel: 'stub', autoTickOnNewMessage: true, maxMessageTokens: 10000, summaryParticipant: 'scout' };
const TOOLS = ['files:read', 'web:search', 'mcpl:query', 'lessons:create'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
const random = (seed) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

/** A summarizer whose answer comes `lag` messages after it was asked; at 0 it answers at once. 'varied': 1 to 5, about 2 on average. */
function summarizer(lag) {
  let now = 0, n = 0, asked = 0, input = 0; const waiting = [], rnd = random(77), takes = () => lag !== 'varied' ? lag : [1, 1, 1, 1, 2, 2, 2, 3, 3, 5][Math.floor(rnd() * 10)];
  const answer = () => { const text = `Memory ${++n}: ` + 'we looked and found a thing worth keeping. '.repeat(20); return { content: [{ type: 'text', text }], rawAssistantText: text, toolCalls: [], toolResults: [], stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 100 }, details: {}, raw: { response: {} } }; };
  return {
    waiting, calls: () => n,
    asked: () => asked, input: () => Math.round(input),
    membrane: { complete: async (r) => (asked++, input += JSON.stringify([r.system, r.messages, r.tools]).length / 4, lag === 0) ? answer() : new Promise((go) => waiting.push({ due: now + takes(), go: () => go(answer()) })) },
    step(all = false) { now++; for (const w of waiting.splice(0)) if (all || now >= w.due) w.go(); else waiting.push(w); },
  };
}
async function open(L, path, lag) {
  const s = new L.cm.KnowledgeStrategy(settings), z = summarizer(lag);
  const m = await L.cm.ContextManager.open({ path, strategy: s, membrane: z.membrane });
  m.setToolDefinitions(TOOLS);
  return { m, s, z };
}
const words = (tag, tokens) => `<${tag}> ` + 'lorem ip '.repeat(Math.ceil(tokens * 4 / 9));
let turnsRefused = {};
const SHOT = { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AAAA' } };
const said = (b) => typeof b.content === 'string' ? b.content : (b.content ?? []).map((x) => x.text ?? '').join('');
/** What a request lacks, by walking its blocks: every stored block must be in it raw, or its row under a summary that is itself in it. */
let lacks = { requests: 0, turnsMissingResults: 0, results: 0, calls: 0, texts: 0, resultsWithoutTheirCall: 0, summaryNotSent: 0, sentTwice: 0, rawThoughSummarized: 0 };
function walk(a, messages) {
  const results = new Map(), calls = new Set(), texts = [], byId = new Map(a.s.summaries.map((x) => [x.id, x])), above = new Map();
  let parted = 0, lost = 0;
  for (const m of messages) for (const b of m.content) {
    if (b.type === 'tool_result') { results.set(b.toolUseId, said(b)); if (!calls.has(b.toolUseId)) parted++; } else if (b.type === 'tool_use') calls.add(b.id); else if (b.type === 'text') texts.push(b.text);
  }
  const text = texts.join('\n'), tags = new Set(text.match(/<\w+>|Memory \d+:/g)), tag = (t) => t.match(/^<\w+>/)?.[0] ?? t.slice(0, 40);
  for (const x of a.s.summaries) if (x.level === 1) {
    let up = x, there = false;
    for (let i = 0; up && i < 20 && !there; i++) { const t = up.content.match(/Memory \d+:/)?.[0]; there = t !== undefined && tags.has(t); up = byId.get(up.parentId ?? up.mergedInto); }
    for (const id of x.sourceIds) above.set(id, there || above.get(id) === true);
  }
  for (const x of a.m.getAllMessages()) {
    // Sent raw and in a summary that is in the request too, or raw although a summary (not in the request) covers it.
    if (above.has(x.id) && x.content.some((b) => b.type === 'tool_result' ? results.get(b.toolUseId)?.includes(tag(said(b))) : b.type === 'tool_use' ? calls.has(b.id) : b.type === 'text' && tags.has(tag(b.text))))
      lacks[above.get(x.id) ? 'sentTwice' : 'rawThoughSummarized']++;
    if (above.get(x.id) === true) continue;
    for (const b of x.content) {
      const kind = { tool_result: 'results', tool_use: 'calls', text: 'texts' }[b.type]; if (!kind) continue;
      if (kind === 'results' ? results.get(b.toolUseId)?.includes(tag(said(b))) : kind === 'calls' ? calls.has(b.id) : tags.has(tag(b.text))) continue;
      if (above.has(x.id)) lacks.summaryNotSent++; else { lacks[kind]++; if (kind === 'results') lost++; }
    }
  }
  lacks.requests++; lacks.resultsWithoutTheirCall += parted; if (lost) lacks.turnsMissingResults++;
}
/** What fills a request that was refused, in tokens: the head, the recent window, live summaries, chunks still waiting, and messages in no chunk before the window. */
function filling(a) {
  const store = a.m.createStrategyContext().messageStore, all = store.getAll(), start = a.s.getUnheldRecentWindowStart(store), size = (x) => store.estimateTokens(x);
  const covered = new Set(a.s.summaries.flatMap((x) => x.level === 1 ? x.sourceIds : [])), waiting = new Set(a.s.chunks.flatMap((c) => c.compressed ? [] : c.messages.map((x) => x.id)));
  const middle = new Set(a.s.getCompressibleMessages(store).map((x) => x.id)), t = { head: 0, recent: 0, summaries: 0, waitingChunks: 0, openRun: 0, openRunMessages: 0 };
  all.forEach((x, i) => { if (i >= start) t.recent += size(x); else if (!middle.has(x.id)) t.head += size(x); else if (covered.has(x.id)) return; else if (waiting.has(x.id)) t.waitingChunks += size(x); else { t.openRun += size(x); t.openRunMessages++; } });
  for (const x of a.s.summaries) if (!x.mergedInto) t.summaries += x.tokens;
  return t;
}
let fillings = [], missingTurns = 0, missingMost = 0;
const averages = () => fillings.length ? { failedTurns: fillings.length, ...Object.fromEntries(Object.keys(fillings[0]).map((k) => [k, `${Math.round(fillings.reduce((n, f) => n + f[k], 0) / fillings.length)} (at most ${Math.max(...fillings.map((f) => f[k]))})`])) } : undefined;
/** One round as a subagent makes it. Shapes: how a round's results are stored, and whether a message comes in between. */
async function round(a, shape, rnd, n, { most = 5000, budget, failed, ask = true } = {}) {
  const lists = shape.endsWith(' as lists'); shape = shape.replace(' as lists', '');
  const add = async (who, content) => { a.m.addMessage(who, content); await sleep(1); a.z.step(); await sleep(1); };
  // The request this round answers. A subagent sets no budget, so it gets the default: 100,000 tokens, 4,000 kept for the answer.
  let sent, asked;
  try { if (ask) { asked = (await a.m.compile(budget)).messages; sent = JSON.stringify(asked); } } catch (e) { turnsRefused[e.name] = (turnsRefused[e.name] ?? 0) + 1; try { fillings.push(filling(a)); } catch (x) { out('no breakdown', x.message.slice(0, 120)); } failed?.(e); }
  if (asked && (what === 'four' || what === 'lists' || what === 'carry')) walk(a, asked);
  // Results that are neither in the request just built nor under a summary (the author's count).
  if (sent) {
    const covered = new Set(a.s.summaries.flatMap((x) => x.level === 1 ? x.sourceIds : []));
    const lost = a.m.getAllMessages().filter((x) => !covered.has(x.id) && x.content.some((b) => b.type === 'tool_result' && !sent.includes(said(b).match(/^<\w+>/)[0]))).length;
    if (lost) { missingTurns++; missingMost = Math.max(missingMost, lost); }
  }
  const count = shape === 'one call' || shape === 'screenshots' ? 1 : 1 + Math.floor(rnd() * 3);
  const calls = Array.from({ length: count }, (_, i) => ({ type: 'tool_use', id: `t${n}_${i}`, name: TOOLS[rnd() < 0.85 ? Math.floor(rnd() * 2) : 2 + Math.floor(rnd() * 2)].name, input: { q: `<c${n}_${i}>` } }));
  await add('scout', [{ type: 'text', text: words(`a${n}`, 50 + rnd() * 600) }, ...calls]);
  if (shape === 'a message in between' && rnd() < 0.2) await add('user', [{ type: 'text', text: words(`u${n}`, 40) }]);
  const results = calls.map((c, i) => ({ type: 'tool_result', toolUseId: c.id, content: shape.startsWith('screenshots') ? [{ type: 'text', text: words(`r${n}_${i}`, 20 + rnd() * 60) }, SHOT] : lists ? [{ type: 'text', text: words(`r${n}_${i}`, 200 + rnd() * most) }] : words(`r${n}_${i}`, 200 + rnd() * most) }));
  if (shape === 'results apart') for (const r of results) await add('user', [r]); else await add('user', results);
}
async function settle(a) { for (let i = 0, quiet = 0; i < 600 && quiet < 8; i++) { a.z.step(true); await sleep(1); quiet = a.z.waiting.length || a.s.pendingCompression ? 0 : quiet + 1; } }
/** What a resident's wait does: summarize chunk after chunk until none is left to do. */
async function drain(a) { for (let i = 0; i < 100 && !a.m.isReady(); i++) { a.m.tick().catch(() => {}); await settle(a); } }
async function look(a) {
  const listing = a.m.getAllMessages(), at = new Map(listing.map((x, i) => [x.id, i])), cover = new Map();
  for (const x of a.s.summaries) if (x.level === 1) for (const id of x.sourceIds) cover.set(id, (cover.get(id) ?? 0) + 1);
  const range = a.s.getCompressibleMessages(a.m.createStrategyContext().messageStore), last = range.reduce((n, x) => cover.has(x.id) ? Math.max(n, at.get(x.id)) : n, -1);
  const stuck = a.s.chunks.filter((c) => !c.compressed && c.messages.some((x) => cover.has(x.id)));
  const sent = JSON.stringify((await a.m.compile({ maxTokens: 900000, reserveForResponse: 0 })).messages), tagOf = (x) => x.content.map((b) => (b.type === 'tool_result' ? said(b) : b.text ?? '').match(/^<\w+>/)?.[0]).filter(Boolean);
  const kind = (x) => x.content.map((b) => ({ tool_use: 'call', tool_result: 'result' })[b.type] ?? 'text').join('+');
  const start = a.s.getUnheldRecentWindowStart(a.m.createStrategyContext().messageStore), inAChunk = new Set(a.s.chunks.flatMap((c) => c.messages.map((x) => x.id)));
  // A missing result's call: under a summary, in the request, or neither.
  const callOf = (x) => { const id = x.content.find((b) => b.type === 'tool_result')?.toolUseId, at = id === undefined ? undefined : listing.find((y) => y.content.some((b) => b.type === 'tool_use' && b.id === id));
    return at === undefined ? '' : `, its call ${cover.has(at.id) ? 'under a summary' : tagOf(at).every((t) => sent.includes(t)) ? 'sent raw' : 'missing too'}`; };
  const missing = listing.flatMap((x, i) => !cover.has(x.id) && tagOf(x).some((t) => !sent.includes(t))
    ? [`${kind(x)} after ${kind(listing[i - 1])}, ${i - start} from the recent window's start, ${inAChunk.has(x.id) ? 'in' : 'in no'} chunk${callOf(x)}`] : []);
  return {
    missing,
    refusedChunks: stuck.length, neverSummarized: stuck.reduce((n, c) => n + c.messages.filter((x) => !cover.has(x.id)).length, 0),
    holes: range.filter((x) => !cover.has(x.id) && at.get(x.id) < last).length, summarizedTwice: [...cover.values()].filter((n) => n > 1).length,
    neitherSentNorSummarized: listing.filter((x) => !cover.has(x.id) && tagOf(x).some((t) => !sent.includes(t))).length,
    summaries: a.s.summaries.filter((x) => x.level === 1).length, calls: a.z.calls(), summaryCalls: a.z.asked(), summaryInputTokens: a.z.input(), messages: listing.length,
    endsAtACall: a.s.summaries.filter((x) => x.level === 1 && listing[at.get(x.sourceIds.at(-1))]?.content.some((b) => b.type === 'tool_use')).length,
  };
}
const refusals = (from) => heard.slice(from).filter((l) => l.includes('OVERLAP GUARD')).map((l) => l.match(/(\d+\/\d+) of its/)?.[1] ?? '?');

function drops(from) {
  const lines = heard.slice(from).filter((l) => l.includes('recent-window eviction dropped')), n = lines.map((l) => Number(l.match(/dropped (\d+) message/)?.[1])).sort((a, b) => a - b);
  return { lines: n.length, least: n[0], median: n[n.length >> 1], most: n.at(-1), withNoSummaryAtAll: lines.filter((l) => l.includes('store has NO summaries')).length };
}
async function sessions(label, shape, lag, run, seeds = seedsFor(lag), rounds = ROUNDS) {
  const sum = {}, ratios = {}, firsts = {}, missed = {}; let withRefusals = 0, left = 0, lines = 0, evicting = 0, evictingUnrefused = 0; const failed = [], start = heard.length; lacks = Object.fromEntries(Object.keys(lacks).map((k) => [k, 0])); turnsRefused = {}; fillings = []; missingTurns = 0; missingMost = 0;
  for (let seed = 1; seed <= seeds; seed++) {
    const from = heard.length;
    try {
      let seen = {}, thrown; try { seen = await run(seed); } catch (e) { thrown = e; }
      const said = refusals(from);
      const evicted = heard.slice(from).some((l) => l.includes('recent-window eviction dropped'));
      if (evicted) { evicting++; if (!said.length) evictingUnrefused++; }
      if (said.length) firsts[said[0]] = (firsts[said[0]] ?? 0) + 1;
      lines += said.length; if (said.length) withRefusals++; if (seen.refusedChunks) left++;
      for (const r of said) ratios[r] = (ratios[r] ?? 0) + 1;
      for (const m of seen.missing ?? []) missed[m] = (missed[m] ?? 0) + 1; delete seen.missing;
      for (const [k, v] of Object.entries(seen)) sum[k] = (sum[k] ?? 0) + v;
      if (thrown) throw thrown;
    } catch (e) { failed.push(`${seed} at line ${e.stack?.match(/overlap\.mjs:(\d+)/)?.[1]}: ${e.message.slice(0, 60)}`); }
  }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([r, n]) => `${r} x${n}`).join(', ');
  out(`${label} | ${shape} | summary takes ${lag} messages`, { sessions: seeds, withRefusals, refusals: lines, stillRefusedAtTheEnd: left, ...sum, firstRefusal: top(firsts), allRefusals: top(ratios), messagesDropped: drops(start), sessionsEvicting: evicting, ofThoseWithoutARefusal: evictingUnrefused, turnsRefused: top(turnsRefused), missing: top(missed), turns: seeds * rounds, turnsMissingAResult: missingTurns, atMost: missingMost, ...(what === 'four' || what === 'lists' || what === 'carry' ? { lacks } : {}), whenATurnFails: averages(), ...(failed.length ? { failed } : {}) });
}
let serial = 0;
const SHAPES = ['one call', 'results together', 'results apart', 'a message in between'];
if (what === 'run') {
  const L = await load(first);
  for (const shape of SHAPES) for (const lag of LAGS) await sessions(`overlap ${first}`, shape, lag, async (seed) => {
    const a = await open(L, `${T}/ov-${first}-${serial++}`, lag), rnd = random(seed);
    a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
    for (let n = 0; n < ROUNDS; n++) await round(a, shape, rnd, n);
    await settle(a); const seen = await look(a); a.m.close(); return seen;
  });
  // The same with a parent's budget: connectome-host's smaller default, 300,000, with 16,384 kept for the answer. Long enough to fill it.
  for (const shape of SHAPES) await sessions(`overlap ${first} | budget 300,000`, shape, 'varied', async (seed) => {
    const a = await open(L, `${T}/ov-${first}-${serial++}`, 'varied'), rnd = random(seed);
    a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
    for (let n = 0; n < ROUNDS * 2; n++) await round(a, shape, rnd, n, { budget: { maxTokens: 300000, reserveForResponse: 16384 } });
    await settle(a); const seen = await look(a); a.m.close(); return seen;
  }, 10, ROUNDS * 2);
} else if (what === 'four') {
  const L = await load(first);
  for (const [shape, rounds] of [['one call', ROUNDS], ['results together', ROUNDS], ['a message in between', ROUNDS], ['one call as lists', ROUNDS], ['results together as lists', ROUNDS], ['screenshots', ROUNDS * 3], ['screenshots together', 150]])
    for (const lag of [0, 1]) await sessions(`four ${first}`, shape, lag, async (seed) => {
      const a = await open(L, `${T}/fo-${first}-${serial++}`, lag), rnd = random(seed);
      a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
      for (let n = 0; n < rounds; n++) await round(a, shape, rnd, n);
      await settle(a); const seen = await look(a); a.m.close(); return seen;
    }, 12, rounds);
} else if (what === 'lists') {
  const L = await load(first);
  for (const shape of ['one call as lists', 'results together as lists']) for (const lag of [0, 1, 2, 3]) await sessions(`lists ${first}`, shape, lag, async (seed) => {
    const a = await open(L, `${T}/li-${first}-${serial++}`, lag), rnd = random(seed);
    a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
    for (let n = 0; n < ROUNDS; n++) await round(a, shape, rnd, n);
    await settle(a); const seen = await look(a); a.m.close(); return seen;
  }, 12, ROUNDS);
} else if (what === 'late') {
  // As most real runs look in the logs: requests are built at the start, and at most once or twice again after something interrupted the run.
  const L = await load(first), LONGEST = 160;
  for (const [name, budget] of [['100,000', undefined], ['300,000', { maxTokens: 300000, reserveForResponse: 16384 }]])
    for (const shape of ['one call', 'results together', 'a message in between', 'results together as lists']) {
      // The two rows the verdict on #538 rests on (rule fixed before this ran) get one run for every round.
      const RUNS = budget === undefined && (shape === 'one call' || shape === 'results together') ? LONGEST : 60, refusedRuns = { atOnce: [], afterTheOneInFlight: [], afterAResidentsWait: [] };
      const bands = [40, 80, 120, 160].map((to) => ({ interruptedAt: `${to - 39} to ${to}`, runs: 0, summaryCalls: 0, summaryInputTokens: 0, refused: 0, afterTheOneInFlight: 0, afterAResidentsWait: 0 })); turnsRefused = {}; let entries = 0; const start = heard.length;
      for (let i = 1; i <= RUNS; i++) {
        const a = await open(L, `${T}/la-${first}-${serial++}`, 'varied'), rnd = random(i), at = Math.ceil((i - 0.5) / RUNS * LONGEST), band = bands[Math.ceil(at / 40) - 1];
        const ask = async () => { try { entries = Math.max(entries, (await a.m.compile(budget)).messages.length); return true; } catch (e) { turnsRefused[e.name] = (turnsRefused[e.name] ?? 0) + 1; return false; } };
        a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
        await ask();
        for (let n = 1; n <= at; n++) await round(a, shape, rnd, n, { ask: false });
        band.runs++; band.summaryCalls += a.z.asked(); band.summaryInputTokens += a.z.input();
        if (!await ask()) { band.refused++; refusedRuns.atOnce.push(i); await settle(a); if (!await ask()) { band.afterTheOneInFlight++; refusedRuns.afterTheOneInFlight.push(i); await drain(a); if (!await ask()) { band.afterAResidentsWait++; refusedRuns.afterAResidentsWait.push(i); } } }
        await settle(a); a.m.close();
      }
      out(`late ${first} | budget ${name} | ${shape}`, { sessions: RUNS, bands, refusedRuns, largestRequest: entries, messagesDropped: drops(start), kinds: turnsRefused });
    }
} else if (what === 'live') {
  // agent-framework compiles when a turn starts. Tool rounds are appended to that request, until the turn's uncached input passes
  // maxStreamTokens (500,000 for a subagent); then it compiles again. How soon that is depends on what the provider's cache holds:
  // the request as it was compiled, or nothing. (With membrane's floating marker each round's new part is cached too, and the limit is never reached.)
  const L = await load(first), LIMIT = 500000, LONGEST = 180, RUNS = 40;
  for (const [name, budget] of [['100,000', undefined], ['300,000', { maxTokens: 300000, reserveForResponse: 16384 }]])
    for (const shape of SHAPES) for (const cached of ['the compiled request', 'nothing']) {
      const refused = [], landed = [], ended = []; let again = 0, summaryCalls = 0, summaryInputTokens = 0, rounds = 0; turnsRefused = {}; const from = heard.length;
      for (let seed = 1; seed <= RUNS; seed++) {
        const a = await open(L, `${T}/lv-${first}-${serial++}`, 'varied'), rnd = random(seed), chars = (x) => JSON.stringify(x).length / 4;
        const ask = async () => chars((await a.m.compile(budget)).messages);
        a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
        let start = await ask(), seen = a.m.getAllMessages().length, grown = 0, fresh = 0; const hit = new Set(), note = (list) => { if (!hit.has(list)) list.push(n); hit.add(list); }; let n;
        for (n = 1; n <= LONGEST; n++) {
          fresh += grown + (cached === 'nothing' ? start : 0);
          await round(a, shape, rnd, n, { ask: false });
          const all = a.m.getAllMessages(); for (const x of all.slice(seen)) grown += chars(x.content); seen = all.length;
          if (fresh <= LIMIT) continue;
          again++;
          try { start = await ask(); } catch (e) {
            turnsRefused[e.name] = (turnsRefused[e.name] ?? 0) + 1;
            // A subagent gets two more tries within 3 seconds, then its run ends. `refused` assumes no summary comes in by then,
            // `landed` that the one in flight does. `ended` is with a resident's wait: every queued chunk is summarized first.
            note(refused); await settle(a);
            try { start = await ask(); } catch {
              note(landed); await drain(a);
              try { start = await ask(); } catch { note(ended); break; }
            }
          }
          grown = 0; fresh = 0;
        }
        summaryCalls += a.z.asked(); summaryInputTokens += a.z.input(); rounds += Math.min(n, LONGEST);
        a.m.close();
      }
      const by = (l) => Object.fromEntries([45, 90, LONGEST].map((r) => [`by round ${r}`, l.filter((n) => n <= r).length]));
      out(`live ${first} | budget ${name} | ${shape} | cached: ${cached}`, { sessions: RUNS, endIfNoSummaryComesInTime: by(refused), endIfTheOneInFlightDoes: by(landed), endWithAResidentsWait: by(ended), recompilesPerRun: +(again / RUNS).toFixed(1), rounds, summaryCalls, summaryInputTokens, kinds: turnsRefused, overlapRefusals: refusals(from).length });
    }
} else if (what === 'sizes') {
  // About 300,000 tokens a session whatever the sizes, summaries that take a varying 1 to 5 messages.
  const L = await load(first);
  for (const [name, budget] of [['100,000', undefined], ['150,000', { maxTokens: 150000, reserveForResponse: 4000 }]])
    for (const shape of ['one call', 'results together']) for (const most of [1000, 2500, 5000, 9000]) {
      const rounds = Math.ceil(300000 / (400 + (shape === 'one call' ? 1 : 2) * (200 + most / 2)));
      let turns = 0, bad = 0, sessionsHit = 0, example; turnsRefused = {}; fillings = []; missingTurns = 0; missingMost = 0; const from = heard.length, earliest = [];
      for (let seed = 1; seed <= 8; seed++) {
        const a = await open(L, `${T}/sz-${first}-${serial++}`, 'varied'), rnd = random(seed); let hit = 0, n = 0;
        a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
        const failed = (e) => { if (!hit++) earliest.push(n); bad++; example ??= e.message.slice(0, 420); };
        for (; n < rounds; n++) { turns++; await round(a, shape, rnd, n, { most, budget, failed }); }
        if (hit) sessionsHit++;
        a.m.close();
      }
      out(`sizes ${first} | budget ${name} | ${shape} | results up to ${200 + most} tokens`, { sessions: 8, sessionsHit, turns, failedTurns: bad, kinds: turnsRefused, firstFailedRound: Math.min(...earliest), ofRounds: rounds, overlapRefusals: refusals(from).length, turnsMissingAResult: missingTurns, atMost: missingMost, whenATurnFails: averages(), example });
    }
} else {
  const [A, B] = [await load(first), await load(second)];
  let before = {}, after = {};
  for (const shape of ['one call', 'results together', 'a message in between', 'results together as lists']) for (const lag of [1, 'varied']) await sessions(`overlap ${first} then ${second}`, shape, lag, async (seed) => {
    const path = `${T}/ov-${first}-${second}-${serial++}`, rnd = random(seed), half = 30 + 3 * seed; let a = await open(A, path, lag);
    a.m.addMessage('user', [{ type: 'text', text: words('task', 1500) }]);
    for (let n = 0; n < half; n++) await round(a, shape, rnd, n);
    before = { ...lacks };
    a.m.close(); a = await open(B, path, lag);
    for (let n = half; n < ROUNDS; n++) await round(a, shape, rnd, n);
    for (const k in lacks) after[k] = (after[k] ?? 0) + lacks[k] - before[k];
    await settle(a); const seen = await look(a); a.m.close(); return seen;
  }, 12).then(() => { out(`after the restart ${first} then ${second} | ${shape} | summary takes ${lag} messages`, after); after = {}; });
}
process.exit(0);
