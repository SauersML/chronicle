"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one still passes, doesn't compile,
or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

LONG = "store::tests::a_long_list_reads_the_tables_of_the_blocks_it_is_asked_for"
TWIN = "every_moment_on_every_branch_reads_as_its_twin"

MUTANTS = [
    ("one item loads every table",
     "src/state/cache.rs",
     "        let unread = chunks.filter(|&i| self.chunks[i].items.get().is_none());\n",
     "        let unread = (chunks.start.min(0)..self.chunks.len()).filter(|&i| self.chunks[i].items.get().is_none());\n",
     LONG, "lib"),
    ("a copy reads every table",
     "src/state/places.rs",
     "    for table in items.tables() {\n",
     "    let _ = items.entries(0, items.len())?;\n    for table in items.tables() {\n",
     LONG, "lib"),
    ("a changed block keeps its old table",
     "src/state/cache.rs",
     "        chunk.table.take();\n",
     "",
     TWIN, "list_places"),
    ("a block is changed before its table is read",
     "src/state/cache.rs",
     "        self.load(chunk..chunk + 1)?;\n",
     "",
     LONG, "lib"),
    ("the last block is read as a full one",
     "src/state/cache.rs",
     "CHUNK.min(self.len - i * CHUNK)",
     "CHUNK",
     LONG, "lib"),
    ("blocks behind a part of a block become chunks",
     "src/state/cache.rs",
     "        if self.len % CHUNK != 0 {\n            let log",
     "        if false {\n            let log",
     "a_store_goes_to_patches_and_back_with_every_moment_and_byte", "convert"),
]

bad = 0
for what, name, old, new, test, file in MUTANTS:
    path = Path(name)
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        print(f"NOT FOUND ({text.count(old)} times): {what}")
        bad += 1
        continue
    path.write_text(text.replace(old, new), encoding="utf-8")
    try:
        where = ["--lib"] if file == "lib" else ["--test", file]
        run = subprocess.run(["cargo", "test", *where, "--", "--exact", test], capture_output=True, text=True)
    finally:
        path.write_text(text, encoding="utf-8")
    out = run.stdout + run.stderr
    if f"test {test} ... FAILED" in out:
        why = re.search(r"panicked at [^\n]*\n[^\n]*", out)
        print(f"red, as it should be: {what}: {why.group(0) if why else ''}"[:400])
    else:
        bad += 1
        print(f"NOT CAUGHT: {what} ({test})\n{out[-1500:]}")
sys.exit(bool(bad))
