"""Change A on #538, run in its worktree: the last run is a chunk as soon as it is full, by the loop's own test."""
P = 'src/strategies/knowledge.ts'
s = open(P).read()
old = "    if (currentChunk.some((m) => coveredBy.has(m.id))) closeAt(messagesToChunk.length);\n"
assert s.count(old) == 1
open(P, 'w').write(s.replace(old, """    const full = currentChunk.length >= 2 && currentTokens >= this.getMaxChunkTokens(currentPhase!)
      && !this.lastMessageContainsToolUse(currentChunk);
    if (full || currentChunk.some((m) => coveredBy.has(m.id))) closeAt(messagesToChunk.length);
"""))
