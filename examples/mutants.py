"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one still passes, doesn't compile,
or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

MUTANTS = [
    ('the log is cut before the check',
     'src/records/log.rs',
     '            check(scan.valid_len, &scan.branch_max_seq)?;\n',
     '            file.set_len(scan.valid_len)?;\n            check(scan.valid_len, &scan.branch_max_seq)?;\n',
     'a_refused_store_opens_by_hand_with_what_its_log_still_holds'),
    ('missing records of a branch go unsaid',
     'src/store.rs',
     '.filter(|lost| *lost > 0)?',
     '.filter(|_| false)?',
     'an_open_without_saved_records_says_so_once'),
    ('a log longer than branches.bin says counts as missing some',
     'src/store.rs',
     'branch.head.0.checked_sub(held).filter(',
     'branch.head.0.checked_sub(held).or(Some(1)).filter(',
     'a_copy_of_a_store_in_use_opens_as_of_its_log'),
    ('a branch without records of its own counts as missing some',
     'src/store.rs',
     '.copied().max(branch.branch_point).map_or(',
     '.copied().map_or(',
     'an_open_without_saved_records_says_so_once'),
    ("an emptied log isn't looked at",
     'src/store.rs',
     '        if log.size() == 0 && missing_saved.is_none() {',
     '        if false {',
     'an_open_without_saved_records_says_so_once'),
    ('a store whose state.bin names a missing record opens',
     'src/store.rs',
     '        if heads.is_err() {',
     '        if false {',
     'a_refused_store_opens_by_hand_with_what_its_log_still_holds'),
    ("state.bin isn't asked where branches.bin names nothing",
     'src/store.rs',
     '            Ok(()) if missing.is_empty() => return Ok(None),',
     '            _ if missing.is_empty() => return Ok(None),',
     'a_copy_of_a_store_in_use_opens_as_of_its_log'),
    ("a refusal that can't say how many gives no advice",
     'src/store.rs',
     'if missing.is_empty() => head.clone(),',
     'if missing.is_empty() => return Err(StoreError::Corruption(head.clone())),',
     'a_copy_of_a_store_in_use_opens_as_of_its_log'),
    ('an index file older or newer than state.bin is trusted',
     'src/state/field_index.rs',
     'current_head_offset(state_id, *branch_id) == index.head_offset',
     'current_head_offset(state_id, *branch_id) == index.head_offset || true',
     'a_copy_of_a_store_in_use_opens_as_of_its_log'),
    ("a loss without a torn end isn't reported",
     'src/store.rs',
     '                || missing_saved.is_some() =>\n',
     '                =>\n',
     'an_open_without_saved_records_says_so_once'),
    ("a write that fails moves the branch's head",
     'src/store.rs',
     '        input.encoding = encoding;\n\n        let (record, offset)',
     '        input.encoding = encoding;\n\n        self.branches.update_head(branch.id, next_seq)?;\n        let (record, offset)',
     'store::tests::a_failed_write_never_counts_as_a_missing_record',
     'lib'),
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
