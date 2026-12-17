// One made-up life: yields each turn's last request sent, and how many bytes of it were new. Nothing in it is real.
export function* life({ turns, full = 1_500_000, fold = 200_000, movingStart = false, images = false, marks = true, seed = 0, empty = false }) {
  let s = 20260101n;
  const next = () => {
    s ^= (s << 13n) & 0xffffffffffffffffn; s ^= s >> 7n; s ^= (s << 17n) & 0xffffffffffffffffn;
    return Number(s % 1_000_003n) / 1_000_003;
  };
  const pick = (chars, n) => Array.from({ length: n }, () => chars[Math.floor(next() * chars.length)]).join('');
  const words = Array.from({ length: 4000 }, () => pick('abcdefghijklmnopqrstuvwxyz', 2 + Math.floor(next() * 8)));
  const text = (bytes) => { let out = ''; while (out.length < bytes) out += words[Math.floor(next() * words.length)] + (next() < 0.1 ? '.\n' : ' '); return out.slice(0, bytes); };
  const base64 = (bytes) => { const b = Buffer.alloc(Math.floor(bytes * 3 / 4)); for (let i = 0; i < b.length; i++) b[i] = Math.floor(next() * 256); return b.toString('base64'); };

  const system = text(20_000);
  const tools = Array.from({ length: 40 }, (_, i) => ({ name: `tool_${i}`, description: text(1_000), input_schema: { type: 'object', properties: { a: { type: 'string', description: text(300) } } } }));
  // The same system prompt and tools for every seed; what is said differs.
  s ^= BigInt(seed) * 0x9e3779b97f4a7c15n & 0xffffffffffffffffn;
  let rows = [], summaries = [], fresh = 0, day = 1;
  const add = (role, block) => { const row = { role, block, bytes: JSON.stringify(block).length }; fresh += row.bytes; return row; };
  const size = () => summaries.concat(rows).reduce((n, row) => n + row.bytes, 0);
  const turn = (i) => {
    rows.push(add('user', { type: 'text', text: text(800) }));
    if (images && i % 5 === 0) rows.push(add('user', { type: 'image', source: { type: 'base64', media_type: 'image/png', data: base64(200_000) } }));
    for (let round = Math.floor(next() * 4); round > 0; round--) {
      const id = `toolu_${pick('0123456789abcdef', 24)}`;
      rows.push(add('assistant', { type: 'tool_use', id, name: `tool_${Math.floor(next() * tools.length)}`, input: { a: text(200) } }));
      rows.push(add('user', { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: text(500 + Math.floor(next() * 6_000)) }] }));
    }
    rows.push(add('assistant', { type: 'text', text: text(900) }));
  };
  if (!empty) for (let i = 1; size() < full - fold; i++) turn(i);

  const MARK = { cache_control: { type: 'ephemeral', ttl: '1h' } };
  for (let i = 0; i < turns; i++) {
    fresh = 0;
    if (movingStart && i % 10 === 0) day++;
    if (movingStart && i % 40 === 39) tools[7].description = text(1_000);
    turn(i);
    const note = `[context: ${text(600)}]`, front = movingStart ? `Today is day ${day}.\n${system}` : system;
    fresh += note.length;
    const all = summaries.concat(rows.slice(0, -1));
    const at = new Set(marks ? [summaries.length, all.length - 12, all.length - 1] : []);
    const sent = {
      model: 'm', max_tokens: 8192, stream: true, system: [{ type: 'text', text: front, ...MARK }], tools,
      messages: all.map((row, k) => ({ role: row.role, content: [{ ...row.block, ...(at.has(k) ? MARK : {}) }] })).concat({ role: 'user', content: [{ type: 'text', text: note }] }),
    };
    yield { body: Buffer.from(JSON.stringify(sent)), fresh };
    if (size() >= full) {
      for (let taken = 0; taken < fold;) taken += rows.shift().bytes;
      summaries.push(add('assistant', { type: 'text', text: text(4_000) }));
    }
  }
}
