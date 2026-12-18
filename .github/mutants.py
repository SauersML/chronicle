"""Undoes one repair at a time and expects the named test to fail. Exits 1 if one
still passes, doesn't compile, or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

LOG = "src/records/log.rs"
ZEROS = ("the_front_of_a_record_before_zeros_is_no_record", "torn_tail_recovery")
COVERS = ("records::log::tests::a_sync_covers_what_another_handle_wrote_before_the_open", "lib")
NOTHING_NEW = ("records::log::tests::a_sync_with_nothing_new_leaves_the_file_alone", "lib")
SKIP = "if self.unsynced.lock().synced_len == *self.file_size.read() {"
AT_OPEN = "        fsync(&file, recovery.as_ref())?;\n\n        let log = Self {"
ENDS = "matches!(log.inner.fill_buf()?.first(), None | Some(0))"
SCAN = "match Self::check_record(&mut reader, file_size, valid_len >= *sealed_from) {\n"
AFTER = "match Self::check_record(&mut reader, file_size, false) {\n"
UNCHECKED = "match Self::read_record_inner(&mut reader, Some(file_size - %s), false, false)" \
    ".map(|read| (read.record, read.sealed)) {\n"
SEALS = "sealed_records"
FRONTS = ("the_front_of_a_sealed_record_goes_at_the_end_and_refuses_the_open_before_others", SEALS)
OLD_STORE = ("an_old_store_reads_as_before_and_seals_what_comes_after_the_feature", SEALS)
LOST_MARK = ("a_manifest_that_lost_its_features_names_sealed_records_again", SEALS)
STOPPED = ("a_copy_that_stopped_goes_on_in_its_own_form_alone", "convert")
READ_END = ("records::log::tests::a_log_for_reads_ends_where_an_open_cuts_it", "lib")
MUTANTS = [
    ("an open counts what it found as synced, and didn't sync it", LOG,
     AT_OPEN, "        let log = Self {", *COVERS),
    ("an open that cut a torn end doesn't sync", LOG,
     AT_OPEN, AT_OPEN.replace("fsync(", "if recovery.is_none() { fsync(", 1).replace(")?;", ")?; }", 1), *COVERS),
    ("a sync skips what was only written", LOG, SKIP, "if *self.file_size.read() > 0 {", *NOTHING_NEW),
    ("a sync after a failed one is skipped", LOG, SKIP,
     SKIP[:-2] + " || self.durability_failure.lock().is_some() {", *NOTHING_NEW),
    ("without the repair", LOG, ENDS, "false", *ZEROS),
    ("an empty record with others behind it is cut", LOG, ENDS, "true", *ZEROS),
    ("an empty raw record that was synced is cut", LOG,
     "            && !can_be_empty\n", "", *ZEROS),
    ("a front behind a torn record counts as a whole one", LOG, AFTER, UNCHECKED % "candidate", *ZEROS),
    ("the loop has the line from #95", LOG, SCAN, UNCHECKED % "valid_len", *ZEROS),
    ("the last record that the index covers isn't checked", LOG,
     "let (record, sealed) = Self::check_record(&mut reader, file_size, false)?;\n",
     "let Decoded { record, sealed, .. } = Self::read_record_inner(&mut reader, Some(file_size - offset), false, false)?;\n",
     "a_zeroed_front_that_the_saved_index_covers_goes_too", "torn_tail_recovery"),
    ("no record is sealed", LOG, "encode_record_into(record, self.is_sealed(offset),", "encode_record_into(record, false,",
     "a_store_that_names_a_feature_notices_every_damaged_byte", SEALS),
    ("a front counts as an old record behind sealed ones", LOG, SCAN, AFTER, *FRONTS),
    ("the front of the first sealed record counts as an empty raw one", LOG, " && flags != SEALED;", ";", *FRONTS),
    ("a damaged flags byte refuses an old store", LOG, "let mut alone = (!after_sealed).then(",
     "let mut alone = (flags != SEALED).then(", *OLD_STORE),
    ("a whole record that isn't sealed is cut", LOG, "let mut pos = bad_offset;", "let mut pos = bad_offset + 1;",
     "a_whole_record_that_is_not_sealed_behind_sealed_ones_is_refused", SEALS),
    ("an empty sealed record is cut", LOG, "if !sealed\n            && !can_be_empty", "if !can_be_empty",
     "an_empty_sealed_record_stays_at_the_end", SEALS),
    ("what the saved index covers doesn't say that records are sealed", LOG,
     "last_sealed = sealed.then_some(offset);", "last_sealed = sealed.then_some(offset).filter(|_| false);", *LOST_MARK),
    ("the MANIFEST isn't marked again", "src/store.rs", "replayed_features |= FEATURE_SEALED;", "", *LOST_MARK),
    ("records are sealed before the MANIFEST says so", "src/store.rs",
     "        Self::write_manifest_features(&self.config.path, features).map_err(|error| match error {",
     "        self.log.seal();\n"
     "        Self::write_manifest_features(&self.config.path, features).map_err(|error| match error {",
     "no_record_is_sealed_while_the_manifest_cannot_say_so", SEALS),
    ("a renamed MANIFEST can still be undone", "src/atomic_file.rs",
     "    if let Some(directory) = &directory {\n        sync_directory(directory)",
     "    if let Some(directory) = directory.as_ref().filter(|_| false) {\n        sync_directory(directory)",
     "the_manifest_is_on_the_disk_before_the_first_sealed_record", SEALS),
    ("a copy goes on in the other form", "src/convert.rs",
     "copy.size() > 0 && copy.is_sealed(copy.size()) != sealed", "false", *STOPPED),
    ("a copy leaves out the front of a last record and says nothing", "src/convert.rs",
     "RecordLog::open_to_read(&log)?.size() < fs::metadata(&log)?.len()", "false",
     "a_last_record_that_is_not_whole_is_left_to_the_open", "convert"),
    ("a log for reads ends with the front of a record", LOG, "for at in [last, next] {", "for at in [next] {", *READ_END),
    ("a log for reads ends before damage that a record follows", LOG,
     "if followed { size } else { at }", "at", *READ_END),
    ("a log for reads holds a record that is still being written", LOG, "if log.read > file_size {", "if false {", *READ_END),
    ("a copy ahead of its store reads past the store's end", "src/convert.rs", "next == source.size()", "false",
     "a_copy_that_is_ahead_of_its_store_says_so", "convert"),
    ("a store that lost saved records is copied", "src/convert.rs", "held.newest > newest", "false",
     "a_store_that_lost_saved_records_is_opened_before_it_is_copied", "convert"),
]

bad = 0
for what, name, old, new, test, *file in MUTANTS:
    if sys.argv[1:] and not any(words in what for words in sys.argv[1:]):
        continue
    file = (file or ["list_places"])[0]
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
