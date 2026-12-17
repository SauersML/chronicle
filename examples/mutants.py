"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one
still passes, doesn't compile, or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

MUTANTS = [
    ('a copy with a longer log is refused', 'src/store.rs',
     '.filter(|fix| fix.old_head > fix.new_head)',
     '.filter(|fix| fix.old_head != fix.new_head)',
     'a_copy_of_a_store_in_use_is_whole_if_its_log_was_copied_last'),
    ('the log is cut before the check', 'src/store.rs',
     '        let mut lost = Self::lost_records(',
     '        log.cut_torn_tail()?;\n        let mut lost = Self::lost_records(',
     'a_log_without_records_that_were_synced_is_refused'),
    ('an open goes on without saved records', 'src/store.rs',
     '            if !without_lost {',
     '            if false && !without_lost {',
     'a_log_without_records_that_were_synced_is_refused'),
    ("the damaged end isn't kept", 'src/store.rs',
     '        std::io::copy(&mut log, &mut end)?;\n',
     '',
     'a_store_opens_up_to_its_last_whole_record'),
    ("a fork's copy of a lost change isn't recognized", 'src/store.rs',
     'holders.iter().find_map(|branch| own.get(branch))',
     'holders.last().and_then(|branch| own.get(branch))',
     'a_store_opens_up_to_its_last_whole_record'),
    ("the snapshots' count is off by one", 'src/store.rs',
     'state.insert_head_for_branch(branch, &state_id, head.clone());',
     'let mut head = head.clone();\n                        head.ops_since_delta_snapshot += 1;\n                        state.insert_head_for_branch(branch, &state_id, head);',
     'a_store_opens_up_to_its_last_whole_record'),
    ('a state keeps the first change it lost', 'src/store.rs',
     '                state.remove_head(branch, &state_id);\n',
     '                let _ = branch;\n',
     'a_store_opens_up_to_its_last_whole_record'),
    ('an index keeps the missing item', 'src/store.rs',
     '        state.prune_field_indexes();\n',
     '',
     'a_store_opens_up_to_its_last_whole_record'),
    ("the store isn't saved without them", 'src/store.rs',
     '            branches.save()?;\n        }\n',
     '        }\n',
     'a_store_opens_up_to_its_last_whole_record'),
    ("a fork's value before is guessed", 'src/store.rs',
     'if newest.contains_key(&state_id) && live',
     'if false && live',
     'a_missing_first_change_since_a_fork_is_refused_either_way'),
]

bad = 0
for what, name, old, new, test, *file in MUTANTS:
    if sys.argv[1:] and not any(words in what for words in sys.argv[1:]):
        continue
    file = (file or ["torn_tail_recovery"])[0]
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
