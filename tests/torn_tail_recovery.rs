//! Crash-recovery tests: a torn (partial) tail record in the append-only log
//! must not brick the store on the next open.
//!
//! Covers finding 6.1 in UNTESTED-ROUTES-TEST-PLAN.md: previously a partial
//! final record made `Store::open` fail entirely, taking the whole agent
//! (history, checkpoints, lessons pointers) offline after any unclean kill.

use chronicle::{
    BranchId, FieldIndexKind, PayloadEncoding, RecordInput, Sequence, StateOperation, StateRegistration, StateStrategy,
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

/// Append N raw records to a fresh store, then drop it (releasing the lock).
fn create_store_with_records(store_path: &Path, n: u64) {
    let store = Store::create(config(store_path)).unwrap();
    for i in 1..=n {
        store
            .append(RecordInput::raw(
                "message",
                format!("payload {}", i).into_bytes(),
            ))
            .unwrap();
    }
    store.sync().unwrap();
    drop(store);
}

/// The store's files at `to` as a process that dies now leaves them, but with `log` as the log.
fn with_log(store: &Path, to: &Path, log: &[u8]) -> StoreConfig {
    std::fs::create_dir_all(to.join("blobs")).unwrap();
    for file in ["MANIFEST", "state.bin", "state.journal", "state-indexes.bin", "branches.bin"] {
        if store.join(file).exists() {
            std::fs::copy(store.join(file), to.join(file)).unwrap();
        }
    }
    std::fs::write(to.join("records.log"), log).unwrap();
    config(to)
}

fn log_of(store: &Path) -> Vec<u8> {
    std::fs::read(store.join("records.log")).unwrap()
}

/// What the open says when it refuses, having left the log as it was. It
/// always says how to copy the store again.
fn refusal(config: &StoreConfig) -> String {
    let log = log_of(&config.path);
    let refused = Store::open(config.clone()).err().expect("the open is refused");
    assert!(matches!(refused, StoreError::Corruption(_)), "{refused}");
    assert_eq!(log_of(&config.path), log, "a refused open leaves the log as it was");
    let said = refused.to_string();
    assert!(said.contains("cut nothing off the log") && said.contains("close the store and copy all of it again"), "{said}");
    said
}

fn missing(store: &Store) -> Option<String> {
    store.recovery().and_then(|report| report.missing)
}

fn missing_branches(store: &Store) -> Vec<(BranchId, u64)> {
    store.recovery().map_or(Vec::new(), |report| report.missing_branches)
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

#[test]
fn an_open_without_saved_records_says_so_once() {
    [false, true].into_iter().for_each(says_so_once);
}

fn says_so_once(journaled: bool) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    if journaled {
        register(&store, "list", StateStrategy::List);
    }
    let append = |text: &str| store.append(RecordInput::raw("message", text.as_bytes().to_vec())).unwrap();
    append("on main");
    store.create_branch("never written", None).unwrap();
    store.create_branch("side", None).unwrap();
    store.switch_branch("side").unwrap();
    append("on side");
    let before = log_of(&path).len();
    append("promised");
    store.checkpoint().unwrap();
    let promised = log_of(&path).len();
    append("not synced");
    let log = log_of(&path);

    let side = "the last 1 of branch 'side', after its sequence 2";
    let both = "the last 1 of branch 'main', after its sequence 0; the last 2 of branch 'side', after its sequence 1";
    for (what, len, head, says) in [
        ("whole", log.len(), 4, None),
        ("torn", log.len() - 3, 3, None),
        ("promised", promised, 3, None),
        ("cut in it", promised - 3, 2, Some(side)),
        ("cut before it", before, 2, Some(side)),
        ("cut to nothing", 0, 1, Some(both)),
    ] {
        let copy = with_log(&path, &dir.path().join(what), &log[..len]);
        let opened = Store::open(copy.clone()).unwrap();
        let side = opened.list_branches().into_iter().find(|branch| branch.name == "side").unwrap();
        assert_eq!(side.head, Sequence(head), "{what}");
        let log = copy.path.join("records.log");
        let says = says.map(|says| format!("{} lacks records that a sync had saved: {says}", log.display()));
        assert_eq!(missing(&opened), says, "{what}");
        drop(opened);
        assert_eq!(missing(&Store::open(copy).unwrap()), None, "{what}: said once");
    }
}

/// A copy made file by file while a program writes and syncs opens, whatever
/// the order, unless `state.bin` names a change that came after the log. A
/// search finds what the copy holds.
#[test]
fn a_copy_of_a_store_in_use_opens_as_of_its_log() {
    for n in 0..24 {
        let mut left = vec!["state.bin", "state-indexes.bin", "branches.bin", "records.log"];
        let order: Vec<&str> = [n / 6, n / 2 % 3, n % 2, 0].into_iter().map(|at| left.remove(at)).collect();
        for changes_state in [false, true] {
            let what = format!("{order:?}, changes_state: {changes_state}");
            let dir = TempDir::new().unwrap();
            let (path, to) = (dir.path().join("store"), dir.path().join("copy"));
            let store = Store::create(config(&path)).unwrap();
            register(&store, "mode", StateStrategy::Snapshot);
            store.update_state("mode", StateOperation::Set(b"first".to_vec())).unwrap();
            register(&store, "notes", StateStrategy::AppendLog { delta_snapshot_every: 100, full_snapshot_every: 10 });
            let note = || {
                store.update_state("notes", StateOperation::Append(br#"{"tag":"a"}"#.to_vec())).unwrap();
            };
            let tagged = |store: &Store| store.query_state_index_eq("notes", "/tag", "a", None, None).unwrap();
            note();
            store.register_state_field_index("notes", "/tag", FieldIndexKind::String).unwrap();
            std::fs::create_dir_all(to.join("blobs")).unwrap();
            std::fs::copy(path.join("MANIFEST"), to.join("MANIFEST")).unwrap();
            let mut at_log = None;
            for &file in &order {
                store.append(RecordInput::raw("message", b"while it is copied".to_vec())).unwrap();
                if changes_state {
                    store.update_state("mode", StateOperation::Set(file.as_bytes().to_vec())).unwrap();
                    note();
                }
                store.sync().unwrap();
                std::fs::copy(path.join(file), to.join(file)).unwrap();
                if file == "records.log" {
                    at_log = Some((store.current_branch().head, store.get_state("mode").unwrap(), tagged(&store)));
                }
            }
            let place = |name: &str| order.iter().position(|file| *file == name).unwrap();
            let after_log = |name: &str| place(name).saturating_sub(place("records.log"));
            if changes_state && after_log("state.bin") > 0 {
                let said = refusal(&config(&to));
                let how_many = after_log("branches.bin") > 0;
                assert_eq!((said.contains("the last "), said.contains("state '")), (how_many, !how_many), "{what}: {said}");
                continue;
            }
            let opened = Store::open(config(&to)).unwrap();
            let as_opened = (opened.current_branch().head, opened.get_state("mode").unwrap(), tagged(&opened));
            assert_eq!(Some(as_opened), at_log, "{what}");
            let lost = after_log("branches.bin") * if changes_state { 3 } else { 1 };
            let said = missing(&opened);
            assert_eq!(said.is_some(), lost > 0, "{what}: {said:?}");
            assert!(said.map_or(true, |said| said.contains(&format!("the last {lost} of branch 'main'"))), "{what}");
        }
    }
}

/// A sync that saves no file whole says behind the end of `branches.bin` what
/// the log holds.
#[test]
fn what_a_sync_left_in_the_log_alone_is_missed_too() {
    for journaled in [false, true] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = Store::create(config(&path)).unwrap();
        let set = |id: &str| store.update_state(id, StateOperation::Set(b"1".to_vec())).unwrap();
        if journaled {
            register(&store, "list", StateStrategy::List);
        } else {
            // More than 1 MiB of state files.
            (0..1100).for_each(|n| drop(set(&format!("{n:01000}"))));
        }
        store.create_branch("deleted", None).unwrap();
        store.delete_branch("deleted").unwrap();
        store.checkpoint().unwrap();
        store.checkpoint().unwrap();
        let files = || ["state.bin", "state.journal", "branches.bin"].map(|file| std::fs::read(path.join(file)).unwrap_or_default());
        let saved = files();
        let append = || {
            store.append(RecordInput::raw("message", b"text".to_vec())).unwrap();
            store.sync().unwrap();
            log_of(&path).len()
        };
        let without = log_of(&path).len();
        let (one, two) = (append(), append());
        let left = files();
        assert!(left[..2] == saved[..2], "setup: the syncs leave the state files");
        assert_eq!((left[2].starts_with(&saved[2]), left[2].len()), (true, saved[2].len() + 32));

        let log = log_of(&path);
        let copy = |what: &str, len: usize| with_log(&path, &dir.path().join(what), &log_of(&path)[..len]);
        for (len, lost) in [(two, 0), (two - 3, 1), (one, 1), (one - 3, 2), (without, 2)] {
            let config = copy(&format!("{len} of {}", log.len()), len);
            let opened = Store::open(config.clone()).unwrap();
            let log = config.path.join("records.log");
            let says = format!("{} lacks records that a sync had saved: the last {lost} of the log", log.display());
            assert_eq!(missing(&opened), (lost > 0).then_some(says));
            drop(opened);
            assert_eq!(missing(&Store::open(config).unwrap()), None, "said once");
        }

        set("mode");
        store.sync().unwrap();
        let changed = log_of(&path).len();
        append();
        let opened = Store::open(copy("the state change is there", changed)).unwrap();
        assert!(missing(&opened).unwrap().ends_with("the last 1 of the log"));
        assert_eq!(opened.get_state("mode").unwrap(), Some(b"1".to_vec()));
        let config = copy("the state change is gone", changed - 3);
        for _ in 0..2 {
            assert!(refusal(&config).contains("the last 2 of the log"));
        }

        // What a power loss leaves of the 32 bytes can say nothing, and takes
        // nothing before them along.
        let branches = std::fs::read(path.join("branches.bin")).unwrap();
        let whole = saved[2].len();
        let flipped = |at: usize| [&branches[..at], &[branches[at] ^ 1], &branches[at + 1..]].concat();
        let cuts = [0, 1, 16, 31].map(|left| branches[..whole + left].to_vec());
        for (n, torn) in cuts.into_iter().chain([[&branches[..whole], &[0; 32]].concat(), flipped(whole + 27)]).enumerate() {
            let config = copy(&format!("torn {n}"), changed - 3);
            std::fs::write(config.path.join("branches.bin"), torn).unwrap();
            assert_eq!(missing(&Store::open(config).unwrap()), None, "{n}");
        }

        // A crash and a new open: the first sync saves whole, the second one
        // writes behind that.
        let again = copy("opened again", log_of(&path).len());
        let reopened = Store::open(again.clone()).unwrap();
        for (what, says) in [("first", "the last 1 of branch 'main'"), ("second", "the last 1 of the log")] {
            reopened.update_state("mode", StateOperation::Set(what.into())).unwrap();
            reopened.sync().unwrap();
            let log = log_of(&again.path);
            let lost = with_log(&again.path, &dir.path().join(format!("lost after the {what}")), &log[..log.len() - 3]);
            let refused = refusal(&lost);
            assert!(refused.contains(says), "{what}: {refused}");
        }

        store.checkpoint().unwrap();
        assert_eq!(files()[2].len(), whole, "a whole save leaves them out");
    }
}

/// The order README gives under "Copying a store", while branches are made.
#[test]
fn a_copy_in_the_order_readme_gives_names_the_branches_made_meanwhile() {
    for journaled in [false, true] {
        let dir = TempDir::new().unwrap();
        let (path, to) = (dir.path().join("store"), dir.path().join("copy"));
        let store = Store::create(config(&path)).unwrap();
        register(&store, "mode", StateStrategy::Snapshot);
        if journaled {
            register(&store, "list", StateStrategy::List);
        }
        // So much that the closing store saves the log's index.
        store.append(RecordInput::raw("message", vec![b'x'; 2 << 20])).unwrap();
        drop(store);
        let store = Store::open(config(&path)).unwrap();
        let set = |to: String| store.update_state("mode", StateOperation::Set(to.into_bytes())).unwrap();
        std::fs::create_dir_all(to.join("blobs")).unwrap();
        let meanwhile = ["state.bin", "state.journal", "state-indexes.bin", "records.idx", "records.rows", "records.log"];
        let mut at_log = None;
        for file in ["branches.bin"].into_iter().chain(meanwhile).chain(["MANIFEST"]) {
            set(format!("main before {file}"));
            let branch = format!("made before {file}");
            store.create_branch(&branch, None).unwrap();
            store.switch_branch(&branch).unwrap();
            set(format!("branch before {file}"));
            store.switch_branch("main").unwrap();
            store.sync().unwrap();
            if path.join(file).exists() {
                std::fs::copy(path.join(file), to.join(file)).unwrap();
            }
            if file == "records.log" {
                at_log = Some((store.current_branch().head, store.get_state("mode").unwrap()));
            }
        }
        assert_eq!(to.join("state.journal").exists(), journaled);
        let opened = Store::open(config(&to)).unwrap();
        assert!(opened.stats().unwrap().log_checked_from > 0, "the copied index is used");
        assert_eq!(Some((opened.current_branch().head, opened.get_state("mode").unwrap())), at_log);
        assert_eq!(missing(&opened), None);
        let made: Vec<_> = opened.list_branches().into_iter().filter(|branch| branch.name != "main").collect();
        assert_eq!(made.len(), 1);
        assert_eq!(opened.get_state_on(made[0].id, "mode").unwrap(), Some(b"branch before branches.bin".to_vec()));
        let after = made[0].id.0 + 1;
        let expected: Vec<_> = (after..after + meanwhile.len() as u64).map(|id| (BranchId(id), 1)).collect();
        assert_eq!(missing_branches(&opened), expected);
    }
}

/// An older `branches.bin` under a newer log, as a disk that lost its last
/// save leaves it. The records of a deleted branch stay in the log too.
#[test]
fn a_branch_made_after_branches_bin_was_saved_is_named_once() {
    for journaled in [false, true] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = Store::create(config(&path)).unwrap();
        if journaled {
            register(&store, "list", StateStrategy::List);
        }
        let branch = |name: &str, records: u64| {
            let id = store.create_branch(name, None).unwrap().id;
            store.switch_branch(name).unwrap();
            (0..records).for_each(|_| drop(store.append(RecordInput::raw("message", b"text".to_vec())).unwrap()));
            store.switch_branch("main").unwrap();
            (id, records)
        };
        branch("deleted", 2);
        store.delete_branch("deleted").unwrap();
        store.checkpoint().unwrap();
        let older = std::fs::read(path.join("branches.bin")).unwrap();
        let (first, empty, last) = (branch("first", 3), branch("empty", 0), branch("last", 1));
        store.checkpoint().unwrap();

        let whole = with_log(&path, &dir.path().join("whole"), &log_of(&path));
        assert!(Store::open(whole).unwrap().recovery().is_none(), "a deleted branch isn't missing");
        let copy = with_log(&path, &dir.path().join("copy"), &log_of(&path));
        std::fs::write(copy.path.join("branches.bin"), older).unwrap();
        let opened = Store::open(copy.clone()).unwrap();
        assert_eq!(missing_branches(&opened), [first, last]);
        assert_eq!((missing(&opened), opened.list_branches().len()), (None, 1));
        let next = opened.create_branch("next", None).unwrap().id;
        assert!(next > first.0.max(empty.0).max(last.0), "{next:?} was given out before");
        drop(opened);
        assert!(Store::open(copy).unwrap().recovery().is_none(), "said once");
    }
}

/// The way README gives under "Missing saved records".
#[test]
fn a_refused_store_opens_by_hand_with_what_its_log_still_holds() {
    opens_by_hand(StateStrategy::AppendLog { delta_snapshot_every: 3, full_snapshot_every: 2 });
    opens_by_hand(StateStrategy::List);
}

fn opens_by_hand(list: StateStrategy) {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let item = |store: &Store, n: u64| {
        store.update_state("items", StateOperation::Append(n.to_string().into_bytes())).unwrap();
    };
    let store = Store::create(config(&path)).unwrap();
    register(&store, "items", list);
    (0..5).for_each(|n| item(&store, n));
    store.checkpoint().unwrap();
    let backup = with_log(&path, &dir.path().join("backup"), &log_of(&path)).path;
    (5..10).for_each(|n| item(&store, n));
    let (whole, head) = (log_of(&path).len(), store.current_branch().head);
    item(&store, 10);
    store.checkpoint().unwrap();

    let config = with_log(&path, &dir.path().join("damaged"), &log_of(&path)[..whole + 20]);
    refusal(&config);
    if config.path.join("state.journal").exists() {
        std::fs::rename(config.path.join("state.journal"), dir.path().join("moved out")).unwrap();
    }
    for file in ["state.bin", "state.journal", "state-indexes.bin", "branches.bin"] {
        if backup.join(file).exists() {
            std::fs::copy(backup.join(file), config.path.join(file)).unwrap();
        }
    }
    let opened = Store::open(config.clone()).unwrap();
    assert_eq!(opened.recovery().unwrap().dropped_bytes, 20);
    assert_eq!(opened.current_branch().head, head);
    assert_eq!(opened.get_state("items").unwrap(), Some(b"[0,1,2,3,4,5,6,7,8,9]".to_vec()));
    (20..25).for_each(|n| item(&opened, n));
    drop(opened);
    let items = b"[0,1,2,3,4,5,6,7,8,9,20,21,22,23,24]".to_vec();
    assert_eq!(Store::open(config).unwrap().get_state("items").unwrap(), Some(items));
}

/// A power cut can bring back what wasn't synced as zeros. What is left of a
/// record then has the length and the checksum of an empty one.
#[test]
fn the_front_of_a_record_before_zeros_is_no_record() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    let mut ends = vec![0];
    let mut append = |payload: &[u8], encoding| {
        store.append(RecordInput { encoding, ..RecordInput::raw("message", payload.to_vec()) }).unwrap();
        ends.push(log_of(&path).len());
    };
    append(b"", PayloadEncoding::Raw);
    store.sync().unwrap();
    let kinds = [PayloadEncoding::Json, PayloadEncoding::MessagePack, PayloadEncoding::Raw];
    kinds.into_iter().for_each(|encoding| append(b"{}", encoding));
    append(b"{}", PayloadEncoding::Json);
    let (log, empty) = (log_of(&path), ends[1]);
    let mut copies = 0;
    let mut open = |parts: &[&[u8]]| {
        copies += 1;
        Store::open(with_log(&path, &dir.path().join(copies.to_string()), &parts.concat()))
            .map(|opened| opened.current_branch().head.0)
    };

    let zeros: &[u8] = &[0; 600];
    assert_eq!(open(&[&log[..empty], zeros]).unwrap(), 1, "an empty raw record that was synced stays");
    for record in 1..=3 {
        for left in 1..ends[record + 1] - ends[record] {
            // Zeros right behind a raw record's encoding can't be told from an empty one.
            let stays = record == 3 && left == empty - 12;
            let head = (record + usize::from(stays)) as u64;
            let what = format!("{left} bytes of a record in {:?} are left", kinds[record - 1]);
            assert_eq!(open(&[&log[..ends[record] + left], zeros]).unwrap(), head, "{what}");
        }
    }

    // Behind a torn record it isn't a whole one either, which would refuse the open.
    let mut torn = log[..ends[2] + empty - 13].to_vec();
    torn[ends[2] - 10..ends[2] - 8].fill(0); // its payload
    assert_eq!(open(&[&torn, zeros]).unwrap(), 1, "the front of a record behind a torn one");

    // An earlier release kept such a front, here up to the record's encoding,
    // as an empty record of its own.
    let kept = [&log[..2 * empty - 13], &zeros[..13]].concat();
    assert_eq!(open(&[&kept]).unwrap(), 1, "at the end it goes");
    assert_eq!(open(&[&kept, &log[ends[2]..]]).unwrap(), 5, "where others follow it stays, and so do they");

    let registration = StateRegistration { id: "mode".into(), strategy: StateStrategy::Snapshot, initial_value: None };
    store.register_state(registration).unwrap();
    store.sync().unwrap();
    store.update_state("mode", StateOperation::Set(b"1".to_vec())).unwrap();
    let changed = log_of(&path);
    for left in 1..70 {
        let head = open(&[&changed[..log.len() + left], zeros]).unwrap();
        assert_eq!(head, 5, "{left} bytes of a state change are left");
    }
    store.sync().unwrap();
    let refused = open(&[&changed[..log.len() + 50], zeros]);
    assert!(matches!(refused, Err(StoreError::Corruption(_))), "a saved state change is gone: {refused:?}");
}

/// A release without that check can have opened the store, so that the saved
/// record index covers the front.
#[test]
fn a_zeroed_front_that_the_saved_index_covers_goes_too() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = Store::create(config(&path)).unwrap();
    store.append(RecordInput::raw("message", vec![1; 2 << 20])).unwrap();
    // Byte for byte what zeros right behind a JSON record's encoding leave.
    let front = RecordInput { encoding: PayloadEncoding::Json, ..RecordInput::raw("message", Vec::new()) };
    store.append(front).unwrap();
    drop(store);
    assert!(std::fs::metadata(path.join("records.idx")).unwrap().len() > 0, "the index is saved");
    assert_eq!(Store::open(config(&path)).unwrap().current_branch().head.0, 1);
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

    let log_path = store_path.join("records.log");

    // Two successive crash/tear/reopen cycles.
    for expected_after in [4usize, 3usize] {
        let len = std::fs::metadata(&log_path).unwrap().len();
        let file = OpenOptions::new().write(true).open(&log_path).unwrap();
        file.set_len(len - 3).unwrap();
        drop(file);

        let store = Store::open_or_create(config(&store_path)).unwrap();
        let records = store
            .query_range(None, None, 1000, false, None)
            .unwrap();
        assert_eq!(records.len(), expected_after);
        drop(store);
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

    // 4. Reopen. Reconciliation must clamp next_id above BranchId(2), and the
    //    open names it with its three records. The log itself lacks nothing.
    let store = Store::open_or_create(config(&store_path)).unwrap();
    assert_eq!(missing_branches(&store), [(BranchId(2), 3)]);
    assert_eq!(missing(&store), None);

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
