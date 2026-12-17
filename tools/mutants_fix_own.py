"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one still passes, doesn't compile,
or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

MUTANTS = [
    ('a sync that leaves state.bin leaves branches.bin too',
     'src/store.rs',
     '            self.log.sync()?;\n            self.branches.save()?;\n',
     '            self.log.sync()?;\n',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
    ("a state change isn't noted",
     'src/store.rs',
     '        self.branches.set_unsaved_update(Some((branch.id, next_seq)));\n',
     '',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
    ("a saved state.bin doesn't clear the name",
     'src/store.rs',
     '        self.branches.set_unsaved_update(None);\n',
     '',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
    ("the name isn't read",
     'src/branches/manager.rs',
     'if let [branch, sequence] = rest[..] {',
     'if let [branch, sequence, _] = rest[..] {',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
    ('an older branches.bin refuses',
     'src/branches/manager.rs',
     '.copied() < Some(sequence)',
     '.copied() != Some(sequence)',
     'the_name_in_an_older_branches_bin_never_refuses_a_whole_log'),
    ('the newest state change counts as lost',
     'src/branches/manager.rs',
     '.copied() < Some(sequence)',
     '.copied() <= Some(sequence)',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
    ("the open doesn't ask",
     'src/store.rs',
     '        branches.validate_unsaved_update(log.max_sequences())?;\n',
     '',
     'an_open_refuses_without_a_state_change_that_a_sync_left_to_the_log'),
]

bad = 0
for what, name, old, new, test, *file in MUTANTS:
    if sys.argv[1:] and not any(words in what for words in sys.argv[1:]):
        continue
    file = (file or ['sync_skips_unchanged_metadata'])[0]
    path = Path(name)
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        print(f"NOT FOUND ({text.count(old)} times): {what}")
        bad += 1
        continue
    path.write_text(text.replace(old, new), encoding="utf-8")
    try:
        where = ["--lib"] if file == "lib" else ["--test", file]
        run = subprocess.run(["cargo", "test", *where, "--", "--exact", test],
                             capture_output=True, text=True)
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
