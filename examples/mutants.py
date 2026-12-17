"""Undoes one repair at a time and expects the named test to fail. Exits 1 if one
still passes, doesn't compile, or its place isn't found exactly once."""
import re, subprocess, sys
from pathlib import Path

STORE, MANAGER, WALK = "src/store.rs", "src/state/manager.rs", "src/state/chain_walk.rs"
LIST_SNAPSHOT = "StateOperation::List(ListCopy { copied: Copied::Snapshot, .. })"
LOST = "a_lost_last_line_is_noticed_unless_the_log_gives_it_back"
MIXED = "files_from_different_moments_read_right_or_ask_for_a_new_copy"
MUTANTS = [
    ("a delta snapshot takes what the copy holds too", STORE,
     "StateOperation::Snapshot(_) | StateOperation::DeltaSnapshot(_) | StateOperation::List(_) => {\n"
     "                    // Hit a snapshot, stop collecting",
     "StateOperation::Snapshot(_) | StateOperation::DeltaSnapshot(_) => {\n"
     "                    // Hit a snapshot, stop collecting",
     "an_append_log_goes_on_from_a_list_copy"),
    ("a tail walks past the copy", WALK,
     "super::with_text(log, record, offset, update.operation)?", "update.operation",
     "an_append_log_goes_on_from_a_list_copy"),
    ("a branch at an older moment doesn't find the copy", STORE,
     "            update.operation = crate::state::with_text(&self.log, &record, offset, update.operation)?;\n\n"
     "            // This is the first record at or before target",
     "            update.operation = std::convert::identity(update.operation);\n\n"
     "            // This is the first record at or before target",
     "a_list_copy_counts_as_a_full_snapshot"),
    ("the chain's statistics don't count the copy", MANAGER,
     "StateOperation::Snapshot(_) | " + LIST_SNAPSHOT + "\n            ) {\n                found_full_snapshot = true;",
     "StateOperation::Snapshot(_)\n            ) {\n                found_full_snapshot = true;",
     "a_list_copy_counts_as_a_full_snapshot"),
    ("a snapshot failure stays reported after a copy", STORE,
     "        ) || is_list_snapshot\n        {\n", "        ) || false\n        {\n",
     "a_list_copy_ends_a_snapshot_failure"),
    ("the feature isn't named before the strategy is saved", STORE,
     "            crate::types::StateStrategy::List => FEATURE_PLACES,\n", "            crate::types::StateStrategy::List => 0,\n",
     "a_store_names_the_feature_before_it_needs_it"),
    ("a caller may write places itself", STORE,
     "        if matches!(operation, StateOperation::List(_)) {\n            return Err(",
     "        if false {\n            return Err(",
     "only_the_store_writes_a_list_and_readers_get_its_text"),
    ("a list set whole is stored whole", STORE,
     "        if !in_places {\n            return None;", "        if true || !in_places {\n            return None;",
     "a_copy_names_the_blocks_that_did_not_change"),
    ("a copied branch isn't in the journal", MANAGER,
     "                index.heads.mark_unlogged(to_branch, state_id);\n", "                let _ = state_id;\n",
     "a_small_change_leaves_state_bin_alone", "state_journal"),
    ("an update isn't in the journal", MANAGER,
     "        index.heads.mark(branch_id, state_id);\n", "",
     "a_store_reads_as_its_twin_without_a_journal_after_every_kill", "state_journal"),
    ("a registration isn't in the journal", MANAGER,
     "            changed.strategies.insert(id.to_string());\n", "            let _ = changed;\n",
     "a_small_change_leaves_state_bin_alone", "state_journal"),
    ("a lost last line goes unnoticed", STORE,
     "        state.refuse_mixed_files(branches.needed())?;\n", "        let _ = branches.needed();\n", LOST, "state_journal"),
    ("branches.bin doesn't name a copied branch's line", MANAGER,
     "                index.heads.mark_unlogged(to_branch, state_id);\n", "                index.heads.mark(to_branch, state_id);\n",
     LOST, "state_journal"),
    ("branches.bin doesn't name the line of a branch at an older moment", MANAGER,
     "        self.mark_unlogged(branch, &state_id);\n", "        self.mark(branch, &state_id);\n", LOST, "state_journal"),
    ("branches.bin doesn't name a registration's line", MANAGER,
     "            changed.strategies.insert(id.to_string());\n            changed.unlogged = true;\n",
     "            changed.strategies.insert(id.to_string());\n", LOST, "state_journal"),
    ("branches.bin doesn't name a line that a kill left", MANAGER,
     "lines.iter().any(|line| !line.strategies.is_empty())", "false", LOST, "state_journal"),
    ("a damaged last line passes for an older copy", MANAGER,
     "is_some_and(|journal| !journal.is_there()) {\n            return Err(StoreError::Corruption(",
     "is_some_and(|_| false) {\n            return Err(StoreError::Corruption(", LOST, "state_journal"),
    ("a deleted branch comes back without its states", MANAGER,
     "        if saved.deleted > needed.deleted {\n", "        if false {\n", MIXED, "state_journal"),
    ("a journal's line doesn't count deleted branches", MANAGER,
     "lines.last().map_or(deleted, |line| line.deleted)", "deleted", MIXED, "state_journal"),
    ("state.bin doesn't count deleted branches", MANAGER,
     "end: 0, deleted: saved.deleted };\n", "end: 0, deleted: 0 };\n", MIXED, "state_journal"),
    ("branches.bin counts a deleted branch too late", MANAGER,
     "saved.deleted + self.retired_branches.lock().len() as u64;\n", "saved.deleted;\n", MIXED, "state_journal"),
    ("a state.bin that a kill left stays unnamed", MANAGER,
     "(needed.number, needed.end).max((saved.number, 0));\n", "(needed.number, needed.end);\n",
     "a_state_bin_that_a_kill_left_is_named_by_the_next_save", "state_journal"),
    ("branches.bin names every line", MANAGER,
     "        if std::mem::take(&mut saved.unlogged) {\n", "        if true {\n", LOST, "state_journal"),
    ("a journal of another state.bin counts", "src/state/journal.rs",
     "(number, checksum) == (base.extent.number, base.checksum) => base,", "number >= base.extent.number => base,",
     "files_that_dont_belong_together_are_refused", "state_journal"),
    ("branches.bin is replaced before the line is synced", STORE,
     "        // Sync small metadata files (O(states) and O(branches), typically tiny).\n",
     "        self.branches.save_selecting(current, None)?;\n",
     "store::tests::branches_bin_is_replaced_only_once_the_journal_line_is_synced", "lib"),
    ("a line isn't synced", "src/state/journal.rs",
     "        fsync(&file)?;\n", "",
     "store::tests::branches_bin_is_replaced_only_once_the_journal_line_is_synced", "lib"),
    ("a failed fsync counts as nothing new", "src/records/log.rs",
     "                self.keep_failure(&error);\n                let first",
     "                self.keep_failure(&error);\n                self.synced_to(*self.file_size.read());\n                let first",
     "records::log::tests::a_sync_with_nothing_new_leaves_the_file_alone", "lib"),
    ("a full journal goes on", "src/state/journal.rs",
     "<= saved.max(MIN_LIMIT)", "<= saved.max(1 << 40)",
     "a_full_journal_becomes_a_new_state_bin", "state_journal"),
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
