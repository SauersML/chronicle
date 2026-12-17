"""Undoes one rule at a time and expects the named test to fail. Exits 1 if one still passes, doesn't compile,
or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

MIXED = "        state.refuse_mixed_files(branches.needed())?;\n"
LOG = "        let log = Arc::new(log);\n"
OPEN = Path("src/store.rs").read_text(encoding="utf-8")
OPEN = OPEN[OPEN.index(MIXED):]
OPEN = OPEN[:OPEN.index(LOG) + len(LOG)]
FLUSH = "            self.log.sync()?;\n            self.index.save(RecordIndex::BLOCK_LOG_BYTES);\n            if due {\n"

MUTANTS = [
    ('the log is cut before the check',
     'src/records/log.rs',
     '        check(file_size, &index)?;\n',
     '        file.set_len(index.log_end())?;\n        check(file_size, &index)?;\n',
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
     '            if file_size == 0 {',
     '            if false {',
     'an_empty_log_under_a_state_head_is_named_empty_and_nothing_is_saved_or_created',
     'missing_log'),
    ('a store whose state.bin names a missing record opens',
     'src/store.rs',
     '        if heads.is_err() || held',
     '        if held',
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
    ("the first branch that branches.bin lacks isn't named",
     'src/branches/manager.rs',
     '.filter(|id| id.0 >= index.next_id)',
     '.filter(|id| id.0 > index.next_id)',
     'a_branch_made_after_branches_bin_was_saved_is_named_once'),
    ('a deleted branch counts as missing',
     'src/branches/manager.rs',
     '.filter(|id| id.0 >= index.next_id)',
     '.filter(|id| !index.branches.contains_key(id))',
     'a_branch_made_after_branches_bin_was_saved_is_named_once'),
    ("a missing branch's records count as one",
     'src/records/index.rs',
     '                run.rows += 1;\n',
     '',
     'a_branch_made_after_branches_bin_was_saved_is_named_once'),
    ("a missing branch alone isn't reported",
     'src/store.rs',
     '                || !missing_branches.is_empty()\n',
     '',
     'a_branch_made_after_branches_bin_was_saved_is_named_once'),
    ('the ID of a missing branch is given out again',
     'src/branches/manager.rs',
     '            index.next_id = last.0 + 1;',
     '            index.next_id = last.0;',
     'a_branch_made_after_branches_bin_was_saved_is_named_once'),
    ("files that don't belong together are looked at after the cut",
     'src/store.rs',
     OPEN,
     OPEN.replace(MIXED, '').replace(LOG, LOG + MIXED),
     'files_that_dont_belong_together_are_refused',
     'state_journal'),
    ("a sync that saves no file whole doesn't say what the log holds",
     'src/store.rs',
     '            if self.log.size() > write.named_to || self.branches.note_is_due() {',
     '            if false {',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
    ('it says so before the log is synced',
     'src/store.rs',
     FLUSH,
     '            let held = Held { records: self.index.count() as u64, newest: self.index.max_id(), change: 0 };\n'
     '            self.branches.note_held(held)?;\n' + FLUSH,
     'store::tests::a_sync_names_no_record_before_the_log_is_synced',
     'lib'),
    ('it leaves out that a state change is among it',
     'src/store.rs',
     '        write.unsaved_change = record.id.0;\n',
     '',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
    ('a store opens without a state change that only the log had',
     'src/store.rs',
     'held.change > index.max_id()',
     'false && held.change > index.max_id()',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
    ('torn bytes behind branches.bin are believed',
     'src/branches/manager.rs',
     ' || crc32fast::hash(fields).to_le_bytes() != *checksum',
     ' || checksum.is_empty()',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
    ('they take the mark before them along',
     'src/branches/manager.rs',
     'let (mark, held) = Mark::split(&section);',
     'let (mark, held) = (&section[..], Mark::split(&section).1);',
     'files_that_dont_belong_together_are_refused',
     'state_journal'),
    ('the first sync after an open only flushes the log',
     'src/store.rs',
     '            || self.state.saved_len().is_none()\n            || !self.branches.is_saved()\n',
     '',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
    ('a sync without news leaves the note to the system',
     'src/store.rs',
     ' || self.branches.note_is_due() {',
     ' {',
     'store::tests::a_pause_syncs_the_waiting_note_once_and_then_writes_nothing', 'lib'),
    ('an idle sync writes the note each time',
     'src/store.rs',
     ' || self.branches.note_is_due() {',
     ' || true {',
     'store::tests::a_pause_syncs_the_waiting_note_once_and_then_writes_nothing', 'lib'),
    ('a failed sync of the note is forgotten',
     'src/atomic_file.rs',
     '            Self::sync_note(&file)?;\n',
     '            let _ = Self::sync_note(&file);\n',
     'store::tests::a_note_that_could_not_be_synced_is_made_good_by_the_next_sync', 'lib'),
    ('the note is never synced',
     'src/atomic_file.rs',
     'if !noted.note_waits {',
     'if false {',
     'atomic_file::tests::a_note_is_synced_once_the_file_was_not_for_a_second', 'lib'),
    ('the note is synced every time',
     'src/atomic_file.rs',
     'if !noted.note_waits {',
     'if true {',
     'atomic_file::tests::a_note_is_synced_once_the_file_was_not_for_a_second', 'lib'),
    ('the second note goes behind the first',
     'src/atomic_file.rs',
     'SeekFrom::Start(noted.whole)',
     'SeekFrom::Start(noted.stamp.len)',
     'what_a_sync_left_in_the_log_alone_is_missed_too'),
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
