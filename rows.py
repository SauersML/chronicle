# The change, with the checks before a merge reading only the rows they compare.
import sys
path = sys.argv[1] + '/src/strategies/autobiographical.ts'
text = open(path).read()
def put(old, new):
    global text
    assert text.count(old) == 1, old
    text = text.replace(old, new)
put("""    if (view?.lineage !== undefined) return view.lineage;
""", """    if (view?.lineage !== undefined) return view.lineage;
    if (this.heldList(this.summariesStateId, this.summaries)) {
      const places = new Map(this.summaries.map((summary, place) => [summary.id, place] as const));
      const rows = { has: (id: string) => places.has(id), get: (id: string) => this.storedSummaryAt(places.get(id) ?? -1) } as never;
      if (view) view.lineage = rows;
      return rows;
    }
""")
put("""    const held = parented.size;
    const stored = this.readPersistedSummariesShared();
""", """    const held = parented.size;
    const stored = this.heldList(this.summariesStateId, this.summaries)
      ? sources.map((source) => this.storedSummaryAt(this.summaries.findIndex((summary) => summary.id === source.id)))
      : this.readPersistedSummariesShared();
""")
put("""  private readStoredSummaries(): unknown {
""", """  private storedSummaryAt(place: number): SummaryEntry | undefined {
    return place < 0 ? undefined : this.store!.getStateItemJson(this.summariesStateId, place) as SummaryEntry;
  }

  private readStoredSummaries(): unknown {
""")
open(path, 'w').write(text)
