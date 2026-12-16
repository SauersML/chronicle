# Copied unchanged from context-manager 9ed415b0, probe/apply538.py.
# apply538.py <variant>: edits this checkout's src at 5a07c389. Variant letters: E a full last run closes at once;
# R a run with a call still waiting for its result doesn't close; W the open run shares recentWindowTokens with the window.
import sys
V = sys.argv[1]
K, A = 'src/strategies/knowledge.ts', 'src/strategies/autobiographical.ts'

def edit(path, *pairs):
    s = open(path).read()
    for a, b, n in pairs:
        assert s.count(a) == n, (path, s.count(a), a[:90])
        s = s.replace(a, b)
    open(path, 'w').write(s)

if 'E' in V:
    guard = '!this.awaitsResult(currentChunk)' if 'R' in V else '!this.lastMessageContainsToolUse(currentChunk)'
    edit(K, ('''    if (currentChunk.some((m) => coveredBy.has(m.id))) closeAt(messagesToChunk.length);
''', f'''    // A full one closes now, where the next message would close it: raw, it
    // could push the recent window over the budget.
    const full = currentChunk.length >= 2 && currentTokens >= this.getMaxChunkTokens(currentPhase!)
      && {guard};
    if (full || currentChunk.some((m) => coveredBy.has(m.id))) closeAt(messagesToChunk.length);
''', 1))
if 'R' in V:
    edit(K, ('''        (phaseChanged || sizeExceeded) &&
        !this.lastMessageContainsToolUse(currentChunk);
''', '''        (phaseChanged || sizeExceeded) &&
        !this.awaitsResult(currentChunk);
''', 1), ('''  /**
   * Get the maximum chunk token size for a given phase.
''', '''  /**
   * Whether a call in the run has no result there yet, and its agent has said
   * nothing since. A chunk that ended here would part the two: pairing repair
   * leaves a raw result out when its call is only in a summary.
   */
  private awaitsResult(run: readonly StoredMessage[]): boolean {
    const waiting = new Set<string>();
    let agent: string | undefined;
    for (const msg of run) {
      if (msg.participant === agent && !this.hasToolUse(msg)) waiting.clear();
      for (const block of msg.content) {
        if (block.type === 'tool_use') {
          waiting.add(block.id);
          agent = msg.participant;
        } else if (block.type === 'tool_result') waiting.delete(block.toolUseId);
      }
    }
    return waiting.size > 0;
  }

  /**
   * Get the maximum chunk token size for a given phase.
''', 1))
if 'W' in V:
    edit(A, ('if (tokens > this.config.recentWindowTokens) {', 'if (tokens > this.recentWindowLimit()) {', 1),
         ('if (tokens * 2 < this.config.recentWindowTokens) return boundary;', 'if (tokens * 2 < this.recentWindowLimit()) return boundary;', 1),
         ('''  protected getUnheldRecentWindowStart(store: MessageStoreView): number {
''', '''  protected getUnheldRecentWindowStart(store: MessageStoreView): number {
''', 1), ('''  private anchorRecentToCoverage(''', '''  protected recentWindowLimit(): number {
    return this.config.recentWindowTokens;
  }

  private anchorRecentToCoverage(''', 1))
    edit(K, ('''  protected heldBackChunks(): Set<number> {
''', '''  /** The open last run goes out raw beside the recent window, so the two share recentWindowTokens. */
  protected recentWindowLimit(): number {
    const window = this.config.recentWindowTokens;
    const run = Math.max(...(['research', 'subagent', 'synthesis', 'lesson'] as const).map((phase) => this.getMaxChunkTokens(phase)));
    return Math.max(window / 2, window - run);
  }

  protected heldBackChunks(): Set<number> {
''', 1))
print('applied', V)
