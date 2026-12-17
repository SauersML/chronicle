//! Crash-recovery tests: a torn (partial) tail record in the append-only log
//! must not brick the store on the next open.
//!
//! Covers finding 6.1 in UNTESTED-ROUTES-TEST-PLAN.md: previously a partial
//! final record made `Store::open` fail entirely, taking the whole agent
//! (history, checkpoints, lessons pointers) offline after any unclean kill.

use chronicle::{
    BranchId, FieldIndexKind, LostOnBranch, RecordInput, Sequence, StateOperation, StateRegistration, StateStrategy,
    Store, StoreConfig, StoreError,
};
use std::fs::OpenOptions;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use tempfile::TempDir;

fn config(path: &Path) -> StoreConfig {
    StoreConfig {
        path: path.to_path_buf(),
        blob_cache_size: 100,
        create_if_missing: true,
    }
}

/// The store's files as a process that dies now leaves them.
fn killed(store: &Path, to: &Path) {
    std::fs::create_dir_all(to.join("blobs")).unwrap();
    for entry in std::fs::read_dir(store).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() && entry.file_name() != "LOCK" {
            std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
}

/// A store with N raw records whose process died before it synced them.
fn create_store_with_records(store_path: &Path, n: u64) {
    let running = TempDir::new().unwrap();
    let path = running.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    for i in 1..=n {
        store
            .append(RecordInput::raw(
                "message",
                format!("payload {}", i).into_bytes(),
            ))
            .unwrap();
    }
    killed(&path, store_path);
}

/// The files of `store` at `to`, as a process that dies now leaves them, with `log` as the log.
fn with_log(store: &Path, to: &Path, log: &[u8]) -> StoreConfig {
    killed(store, to);
    std::fs::write(to.join("records.log"), log).unwrap();
    config(to)
}

fn log_of(store: &Path) -> Vec<u8> {
    std::fs::read(store.join("records.log")).unwrap()
}

/// What `open` says when it refuses, having left the log and the folder alone.
fn refusal(open: fn(StoreConfig) -> chronicle::Result<Store>, config: &StoreConfig) -> String {
    let files = || {
        let mut names: Vec<_> =
            std::fs::read_dir(&config.path).unwrap().map(|entry| entry.unwrap().file_name()).collect();
        names.retain(|name| name != "LOCK");
        names.sort();
        names
    };
    let (log, names) = (log_of(&config.path), files());
    let refused = open(config.clone()).err().expect("the open is refused");
    assert!(matches!(refused, StoreError::Corruption(_)), "{refused}");
    assert_eq!(log_of(&config.path), log, "the log is as it was");
    assert_eq!(files(), names, "no file came or went");
    refused.to_string()
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

/// A sync promised these records. A log that ends before them, whether cut in
/// the last one or between two, isn't the torn end of a crash.
#[test]
fn a_log_without_records_that_were_synced_is_refused() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    let append = |text: &str| store.append(RecordInput::raw("message", text.as_bytes().to_vec())).unwrap();
    append("on main");
    store.create_branch("side", None).unwrap();
    store.switch_branch("side").unwrap();
    append("on side");
    let before = log_of(&path).len();
    append("promised");
    store.sync().unwrap();
    let promised = log_of(&path).len();
    append("not synced");
    let log = log_of(&path);

    for (what, len) in [("whole", log.len()), ("torn", log.len() - 3), ("promised", promised)] {
        let opened = Store::open(with_log(&path, &dir.path().join(what), &log[..len])).unwrap();
        let side = opened.list_branches().into_iter().find(|branch| branch.name == "side").unwrap();
        assert_eq!(side.head, Sequence(if what == "whole" { 4 } else { 3 }), "{what}");
        assert!(opened.recovery().map_or(true, |report| report.lost.is_none()), "{what}");
    }
    for (what, len) in [("cut in it", promised - 3), ("cut before it", before)] {
        let cut = with_log(&path, &dir.path().join(what), &log[..len]);
        for open in [Store::open, Store::open_or_create] {
            let text = refusal(open, &cut);
            assert!(text.contains("(1 on branch 'side'); everything up to "), "{what}: {text}");
        }
    }
}

/// The store then reads and goes on as one that never held the missing
/// records, and what was left of them is kept.
#[test]
fn a_store_opens_up_to_its_last_whole_record() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    register(&store, "items", StateStrategy::AppendLog { delta_snapshot_every: 2, full_snapshot_every: 3 });
    register(&store, "mode", StateStrategy::Snapshot);
    register(&store, "late", StateStrategy::Snapshot);
    let item = |store: &Store, n: u64| {
        let item = format!("{{\"n\":{n}}}").into_bytes();
        store.update_state("items", StateOperation::Append(item)).unwrap();
    };
    let set = |id: &str, to: &str| store.update_state(id, StateOperation::Set(to.as_bytes().to_vec())).unwrap();
    for n in 0..9 {
        item(&store, n);
    }
    let edited = StateOperation::Edit { index: 1, new_value: b"{\"n\":100}".to_vec() };
    store.update_state("items", edited).unwrap();
    set("mode", "\"before\"");
    store.register_state_field_index("items", "/n", FieldIndexKind::Number).unwrap();
    store.sync().unwrap();
    let whole = log_of(&path).len();
    let last_whole = store.current_branch().head;
    let twin = with_log(&path, &dir.path().join("twin"), &log_of(&path));

    item(&store, 9);
    set("mode", "\"after\"");
    set("late", "\"first\"");
    let records = store.current_branch().head.0 - last_whole.0;
    store.create_branch("fork", None).unwrap();
    let log = log_of(&path);

    for (what, len) in [("in the first of them", whole + 20), ("before them", whole)] {
        let cut = with_log(&path, &dir.path().join(what), &log[..len]);
        let state_bin = std::fs::read(cut.path.join("state.bin")).unwrap();
        let sentence = format!("({records} on branch 'main'); everything up to ");
        assert!(refusal(Store::open, &cut).contains(&sentence), "{what}");

        let opened = Store::open_to_last_whole_record(cut.clone()).unwrap();
        let lost = opened.recovery().unwrap().lost.unwrap();
        assert!(lost.message.contains(&sentence), "{what}: {}", lost.message);
        assert!(lost.message.contains(&lost.whole_until.unwrap().to_string()), "{what}: {}", lost.message);
        assert_eq!(lost.branches, [LostOnBranch { branch: "main".into(), records, last_whole }], "{what}");
        let kept = std::fs::read(lost.kept_in.join(format!("records.log.from-{whole}"))).unwrap();
        assert_eq!(kept, log[whole..len], "{what}: the damaged end is kept");
        assert_eq!(std::fs::read(lost.kept_in.join("state.bin")).unwrap(), state_bin, "{what}");

        let next = with_log(&cut.path, &dir.path().join(format!("killed {what}")), &log_of(&cut.path));
        assert!(Store::open(next).unwrap().recovery().is_none(), "{what}: settled even if the process dies now");

        let twin = Store::open(with_log(&twin.path, &dir.path().join(format!("twin {what}")), &log[..whole])).unwrap();
        let nine = |store: &Store| {
            store.query_state_index_range("items", "/n", Some(9.0), Some(9.0), None, None, false)
        };
        assert_eq!(nine(&opened), None, "{what}: the index of the missing item is gone");
        for id in ["items", "mode", "late"] {
            let fork = opened.list_branches().into_iter().find(|branch| branch.name == "fork").unwrap();
            let expected = twin.get_state(id).unwrap();
            assert_eq!(opened.get_state(id).unwrap(), expected, "{what}: {id}");
            assert_eq!(opened.get_state_on(fork.id, id).unwrap(), expected, "{what}: {id} on the fork");
        }
        for n in 20..29 {
            item(&opened, n);
            item(&twin, n);
            assert_eq!(opened.get_state("items").unwrap(), twin.get_state("items").unwrap(), "{what}: {n}");
            assert_eq!(opened.get_state_len("items").unwrap(), twin.get_state_len("items").unwrap(), "{what}: {n}");
            assert_eq!(opened.stats().unwrap().record_count, twin.stats().unwrap().record_count, "{what}: {n}");
        }
        let items = opened.get_state("items").unwrap();
        drop(opened);
        let again = Store::open(cut).unwrap();
        assert!(again.recovery().is_none(), "{what}: said once");
        assert_eq!(again.get_state("items").unwrap(), items, "{what}");
    }
}

/// Whether the fork had inherited a value can't be read from the store, so
/// going on would be a guess.
#[test]
fn a_missing_first_change_since_a_fork_is_refused_either_way() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    register(&store, "mode", StateStrategy::Snapshot);
    store.update_state("mode", StateOperation::Set(b"\"main's\"".to_vec())).unwrap();
    store.create_branch("fork", None).unwrap();
    store.switch_branch("fork").unwrap();
    store.append(RecordInput::raw("message", b"on the fork".to_vec())).unwrap();
    store.sync().unwrap();
    let whole = log_of(&path).len();
    store.update_state("mode", StateOperation::Set(b"\"fork's\"".to_vec())).unwrap();
    store.sync().unwrap();

    let cut = with_log(&path, &dir.path().join("cut"), &log_of(&path)[..whole + 20]);
    assert!(refusal(Store::open, &cut).contains("(1 on branch 'fork')"));
    let text = refusal(Store::open_to_last_whole_record, &cut);
    assert!(text.contains("(1 on branch 'fork')") && text.contains("state 'mode' on branch 'fork'"), "{text}");
}

/// A copy made file by file while a program writes and syncs. If the log is
/// copied last, it holds all that the other files name.
#[test]
fn a_copy_of_a_store_in_use_is_whole_if_its_log_was_copied_last() {
    for order in [
        ["MANIFEST", "state.bin", "branches.bin", "records.log"],
        ["MANIFEST", "branches.bin", "state.bin", "records.log"],
        ["MANIFEST", "records.log", "state.bin", "branches.bin"],
        ["MANIFEST", "state.bin", "records.log", "branches.bin"],
    ] {
        let dir = TempDir::new().unwrap();
        let (path, to) = (dir.path().join("store"), dir.path().join("copy"));
        let store = Store::create(config(&path)).unwrap();
        register(&store, "mode", StateStrategy::Snapshot);
        std::fs::create_dir_all(to.join("blobs")).unwrap();
        for (step, file) in order.iter().enumerate() {
            store.append(RecordInput::raw("message", b"while it is copied".to_vec())).unwrap();
            store.update_state("mode", StateOperation::Set(step.to_string().into_bytes())).unwrap();
            store.sync().unwrap();
            std::fs::copy(path.join(file), to.join(file)).unwrap();
        }
        let log_at = order.iter().position(|file| *file == "records.log").unwrap();
        let copy = config(&to);

        let opened = if log_at == 3 {
            let opened = Store::open(copy).unwrap();
            assert!(opened.recovery().map_or(true, |report| report.lost.is_none()), "{order:?}");
            opened
        } else {
            let missing = 2 * (3 - log_at);
            let text = refusal(Store::open, &copy);
            assert!(text.contains(&format!("({missing} on branch 'main')")), "{order:?}: {text}");
            Store::open_to_last_whole_record(copy).unwrap()
        };
        assert_eq!(opened.current_branch().head, Sequence(2 * (log_at as u64 + 1)), "{order:?}");
        assert_eq!(opened.get_state("mode").unwrap(), Some(log_at.to_string().into_bytes()), "{order:?}");
    }
}

#[test]
fn torn_tail_record_is_recovered_on_open() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    const N: u64 = 10;

    create_store_with_records(&store_path, N);

    // Simulate a torn write: chop a few bytes off the end of the record log,
    // as a power loss / OOM-kill mid-append would.
    let log_path = store_path.join("records.log");
    let len = std::fs::metadata(&log_path).unwrap().len();
    let file = OpenOptions::new().write(true).open(&log_path).unwrap();
    file.set_len(len - 5).unwrap();
    file.sync_all().unwrap();
    drop(file);

    // Reopen: must succeed (previously failed with a checksum/IO error).
    let store = Store::open_or_create(config(&store_path)).unwrap();

    // The first N-1 records survive intact.
    let records = store
        .query_range(None, None, 1000, false, None)
        .unwrap();
    assert_eq!(records.len(), (N - 1) as usize);
    for (i, record) in records.iter().enumerate() {
        assert_eq!(record.sequence, Sequence((i + 1) as u64));
        assert_eq!(record.payload, format!("payload {}", i + 1).into_bytes());
    }

    // The log file was truncated back to the last valid record boundary.
    let new_len = std::fs::metadata(&log_path).unwrap().len();
    assert!(new_len < len - 5, "log file should have been truncated");

    // The store keeps working: new appends land and survive a clean reopen.
    // After branch-head reconciliation the head is clamped to the last
    // surviving record (N-1), so the next append is exactly N — no hole, no
    // reused sequence.
    let appended = store
        .append(RecordInput::raw("message", b"after recovery".to_vec()))
        .unwrap();
    assert_eq!(appended.sequence, Sequence(N));
    store.sync().unwrap();
    drop(store);

    let store = Store::open_or_create(config(&store_path)).unwrap();
    let records = store
        .query_range(None, None, 1000, false, None)
        .unwrap();
    assert_eq!(records.len(), N as usize); // N-1 survivors + 1 new
    assert_eq!(records.last().unwrap().payload, b"after recovery".to_vec());
}

#[test]
fn torn_tail_recovery_is_repeatable_across_crashes() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    create_store_with_records(&store_path, 5);

    // Two successive crash/tear/reopen cycles: each tears the newest record.
    let mut store_path = store_path;
    for cycle in 0..2 {
        let log_path = store_path.join("records.log");
        let len = std::fs::metadata(&log_path).unwrap().len();
        let file = OpenOptions::new().write(true).open(&log_path).unwrap();
        file.set_len(len - 3).unwrap();
        drop(file);

        let store = Store::open_or_create(config(&store_path)).unwrap();
        let records = store
            .query_range(None, None, 1000, false, None)
            .unwrap();
        assert_eq!(records.len(), 4);
        store.append(RecordInput::raw("message", b"payload 5".to_vec())).unwrap();
        let next = dir.path().join(format!("killed-{cycle}"));
        killed(&store_path, &next);
        store_path = next;
    }
}

#[test]
fn midlog_corruption_still_fails_open() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    create_store_with_records(&store_path, 5);

    // Corrupt a byte inside the SECOND record's payload region (framing
    // intact, checksum broken) — valid records follow, so this is mid-log
    // corruption and must NOT be silently dropped.
    let log_path = store_path.join("records.log");
    // Record layout prefix: magic(4)+ver(1)+flags(1)+id(8)+seq(8)+branch(8)
    //   +ts(8)+type_len(2)+type(7 for "message")+enc(1)+payload_len(4) = 52,
    // then payload ("payload 1" = 9 bytes) + caused_by(2) + linked_to(2)
    // + checksum(4) => record 1 spans [0, 69); record 2's payload starts at
    // 69 + 52 = 121. Rather than hardcoding, flip a byte a few bytes into
    // record 2's payload by scanning for its payload text.
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(&log_path)
        .unwrap();
    let mut contents = Vec::new();
    file.read_to_end(&mut contents).unwrap();
    let needle = b"payload 2";
    let pos = contents
        .windows(needle.len())
        .position(|w| w == needle)
        .expect("record 2 payload not found in log") as u64;
    file.seek(SeekFrom::Start(pos)).unwrap();
    file.write_all(b"POISONED!").unwrap();
    file.sync_all().unwrap();
    drop(file);

    let err = match Store::open_or_create(config(&store_path)) {
        Ok(_) => panic!("expected open to fail on mid-log corruption"),
        Err(e) => e,
    };
    assert!(
        matches!(err, StoreError::Corruption(_)),
        "expected Corruption error for mid-log damage, got: {:?}",
        err
    );

    // And the log must not have been truncated behind the operator's back.
    let needle_still_there = {
        let mut f = OpenOptions::new().read(true).open(&log_path).unwrap();
        let mut c = Vec::new();
        f.read_to_end(&mut c).unwrap();
        c.windows(9).any(|w| w == b"payload 5")
    };
    assert!(needle_still_there, "mid-log corruption must not truncate the log");
}

/// Regression for the duplicate-sequence bug: a stale `branches.bin` (persisted
/// head older than the durable log) must NOT let the next append reuse a
/// sequence already occupied by a durable record. Reconciliation raises the
/// stale head to what the log actually holds.
#[test]
fn stale_branches_bin_does_not_reissue_durable_sequence() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    let branches_path = store_path.join("branches.bin");

    // 1. Five records, synced: branches.bin now records head = 5, log holds 5.
    let store = Store::create(config(&store_path)).unwrap();
    for i in 1..=5u64 {
        store
            .append(RecordInput::raw("message", format!("first {}", i).into_bytes()))
            .unwrap();
    }
    store.sync().unwrap();

    // Snapshot the stale branches.bin (head = 5).
    let stale_branches = std::fs::read(&branches_path).unwrap();

    // 2. Five MORE records, synced: log + branches.bin now both at 10.
    for i in 6..=10u64 {
        store
            .append(RecordInput::raw("message", format!("second {}", i).into_bytes()))
            .unwrap();
    }
    store.sync().unwrap();
    drop(store);

    // 3. Simulate a crash where the log's 5 newer records reached disk but the
    //    branches.bin metadata flush did not: roll branches.bin back to head=5
    //    while leaving all 10 durable records in the log.
    std::fs::write(&branches_path, &stale_branches).unwrap();

    // 4. Reopen. Reconciliation must raise the head from the stale 5 to the
    //    log's actual 10 — so the next append is 11, not a duplicate 6.
    let store = Store::open_or_create(config(&store_path)).unwrap();

    // All ten durable records are still visible (nothing was dropped).
    let records = store.query_range(None, None, 1000, false, None).unwrap();
    assert_eq!(records.len(), 10, "all durable records must remain visible");

    let appended = store
        .append(RecordInput::raw("message", b"post-crash".to_vec()))
        .unwrap();
    assert_eq!(
        appended.sequence,
        Sequence(11),
        "append after a stale branches.bin must NOT reuse a durable sequence"
    );

    // No two records share a sequence on the branch.
    store.sync().unwrap();
    drop(store);
    let store = Store::open_or_create(config(&store_path)).unwrap();
    let records = store.query_range(None, None, 1000, false, None).unwrap();
    let mut seqs: Vec<u64> = records.iter().map(|r| r.sequence.0).collect();
    let before = seqs.len();
    seqs.sort_unstable();
    seqs.dedup();
    assert_eq!(before, seqs.len(), "no duplicate sequences may exist");
    assert_eq!(seqs, (1..=11).collect::<Vec<_>>(), "sequences 1..=11, contiguous");
}

/// Regression for the *branch-identity* variant of the duplicate-sequence bug:
/// a stale `branches.bin` also rolls back `next_id`, so a branch that was
/// created and written to — but lost before its metadata flushed — leaves
/// durable records under a BranchId that a naive `create_branch` would happily
/// re-issue. The reborn branch would then adopt the dead branch's records as
/// ghosts and reissue their sequences. Reconciliation must clamp `next_id`
/// above every BranchId the log holds.
#[test]
fn stale_next_id_does_not_reissue_branch_id_over_durable_records() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    let branches_path = store_path.join("branches.bin");

    // 1. Three records on main, synced. Snapshot branches.bin at this baseline:
    //    main head = 3, next_id = 2, and NO "feature" branch yet.
    let store = Store::create(config(&store_path)).unwrap();
    for i in 1..=3u64 {
        store
            .append(RecordInput::raw("message", format!("main {}", i).into_bytes()))
            .unwrap();
    }
    store.sync().unwrap();
    let baseline_branches = std::fs::read(&branches_path).unwrap();

    // 2. Create "feature" (gets BranchId(2)), switch to it, append 3 records.
    //    These reach the durable log under BranchId(2), sequences 4..=6.
    let feature = store.create_branch("feature", None).unwrap();
    assert_eq!(feature.id, BranchId(2));
    store.switch_branch("feature").unwrap();
    for i in 1..=3u64 {
        store
            .append(RecordInput::raw("message", format!("feature {}", i).into_bytes()))
            .unwrap();
    }
    store.sync().unwrap();
    drop(store);

    // 3. Simulate a crash where feature's records reached the log but the
    //    metadata flush that would have recorded the branch (and bumped
    //    next_id) did not: roll branches.bin back to the baseline. The log
    //    still holds BranchId(2)'s three durable records.
    std::fs::write(&branches_path, &baseline_branches).unwrap();

    // 4. Reopen. Reconciliation must clamp next_id above BranchId(2) and flag it
    //    as orphaned.
    let store = Store::open_or_create(config(&store_path)).unwrap();
    let recovery = store.recovery();
    assert!(recovery.is_none(), "log tail was intact; only metadata was rolled back");

    // 5. The next branch MUST NOT reuse the dead BranchId(2) — it gets BranchId(3).
    let reborn = store.create_branch("other", None).unwrap();
    assert_ne!(
        reborn.id,
        BranchId(2),
        "must not reissue the dead branch's id and adopt its durable records"
    );
    assert_eq!(reborn.id, BranchId(3), "next_id clamped above every BranchId in the log");

    // 6. "other" must be ghost-free: it does NOT see feature's durable records.
    store.switch_branch("other").unwrap();
    let ghosts = store.query_range(None, None, 1000, false, None).unwrap();
    assert!(
        ghosts.is_empty(),
        "a freshly created branch must not adopt another branch's durable records"
    );

    // 7. Appending on "other" lands on BranchId(3) at a fresh sequence — it does
    //    not reissue a sequence already occupied by feature's durable records.
    let appended = store
        .append(RecordInput::raw("message", b"on-other".to_vec()))
        .unwrap();
    assert_eq!(appended.branch, BranchId(3));
    assert_eq!(
        appended.sequence,
        Sequence(4),
        "fresh branch appends on its own id; no durable sequence is reissued"
    );

    // 8. main still holds exactly its three original records.
    store.switch_branch("main").unwrap();
    let main_records = store.query_range(None, None, 1000, false, None).unwrap();
    assert_eq!(main_records.len(), 3, "main's durable records are untouched");
}

/// A torn `payload_len` field (e.g. 0xFFFFFFFF from a tear) must be rejected on
/// the recovery scan WITHOUT attempting a multi-gigabyte allocation. This
/// reproduces the OOM-during-recovery crash-loop the length guard prevents.
#[test]
fn torn_payload_len_is_rejected_without_huge_alloc() {
    let dir = TempDir::new().unwrap();
    let store_path = dir.path().join("store");
    create_store_with_records(&store_path, 3);

    // Corrupt the LAST record's payload_len field to 0xFFFFFFFF and truncate
    // the tail, making it a torn-tail candidate whose length field, if trusted,
    // would request a ~4 GiB allocation during the open scan.
    let log_path = store_path.join("records.log");
    let mut file = OpenOptions::new().read(true).write(true).open(&log_path).unwrap();
    let mut contents = Vec::new();
    file.read_to_end(&mut contents).unwrap();

    // Find the last record's payload text ("payload 3") and overwrite the
    // 4-byte payload_len that immediately precedes it with 0xFFFFFFFF.
    let needle = b"payload 3";
    let payload_pos = contents
        .windows(needle.len())
        .rposition(|w| w == needle)
        .expect("last record payload not found") as u64;
    let len_field_pos = payload_pos - 4; // payload_len sits right before payload
    file.seek(SeekFrom::Start(len_field_pos)).unwrap();
    file.write_all(&0xFFFF_FFFFu32.to_le_bytes()).unwrap();
    // Drop the actual payload bytes so this is unambiguously a torn tail.
    file.set_len(payload_pos).unwrap();
    file.sync_all().unwrap();
    drop(file);

    // Open must succeed by recovering the two intact records — and must NOT
    // try to allocate 4 GiB (the length guard rejects the field, classifying
    // the record as a torn tail). If it OOMs, this test crashes instead.
    let store = Store::open_or_create(config(&store_path)).unwrap();
    let records = store.query_range(None, None, 1000, false, None).unwrap();
    assert_eq!(records.len(), 2, "two intact records recovered, torn tail dropped");
}
