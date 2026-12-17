//! `get_state_at_record` reads the value a state had right after one change,
//! starting at that change's record.

use chronicle::{
    BranchId, Record, RecordId, RecordInput, StateOperation, StateRegistration, StateSelection,
    StateStrategy, Store, StoreConfig, StoreError, TreeEntry,
};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn set(store: &Store, branch: BranchId, id: &str, value: &str) -> Record {
    store.update_state_on(branch, id, StateOperation::Set(value.into())).unwrap()
}

fn assert_refused<T: std::fmt::Debug>(read: Result<T, StoreError>, why: &str) {
    let error = read.unwrap_err();
    assert!(matches!(error, StoreError::InvalidOperation(_)), "{error:?}");
    assert!(error.to_string().contains(why), "{error} doesn't say: {why}");
}

#[test]
fn every_change_reads_as_at_its_sequence() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    register(&store, "snapshot", StateStrategy::Snapshot);
    register(&store, "patch", StateStrategy::Patch);
    register(&store, "append_log", StateStrategy::AppendLog { delta_snapshot_every: 3, full_snapshot_every: 4 });
    register(&store, "list", StateStrategy::List);
    register(&store, "tree", StateStrategy::Tree { delta_snapshot_every: 3, full_snapshot_every: 4 });
    for n in 0..60 {
        let text = format!(r#"["{}",{n},"{}"]"#, "before".repeat(50), "after".repeat(50));
        for id in ["snapshot", "patch"] {
            store.update_state(id, StateOperation::Set(text.clone().into())).unwrap();
        }
        let item = n.to_string().into_bytes();
        for id in ["append_log", "list"] {
            let change = match n % 9 {
                8 => StateOperation::Edit { index: n / 2, new_value: item.clone() },
                _ => StateOperation::Append(item.clone()),
            };
            store.update_state(id, change).unwrap();
        }
        let entry = TreeEntry { blob_hash: format!("h{n}"), size: 1, mode: 0o644 };
        store.tree_set("tree", &format!("file-{}", n % 7), &entry).unwrap();
    }
    let check = |store: &Store| {
        // The snapshots that the store wrote by itself are among them.
        let changes = store.get_records_by_type("state_update").unwrap();
        assert!(changes.len() > 5 * 60, "{}", changes.len());
        for id in changes {
            let state = store.get_state_update(id).unwrap().unwrap().state_id;
            let sequence = store.get_record(id).unwrap().unwrap().sequence;
            let value = store.get_state_at_record(&state, id).unwrap();
            assert!(Some(value) == store.get_state_at(&state, sequence).unwrap(), "{state} at record {id}");
        }
    };
    check(&store);
    drop(store);
    check(&open(&path));
}

/// Change a byte of `text`, which the log holds in one place.
fn damage(path: &Path, text: &str) {
    let log = path.join("records.log");
    let mut bytes = fs::read(&log).unwrap();
    let places: Vec<usize> = (0..bytes.len()).filter(|&at| bytes[at..].starts_with(text.as_bytes())).collect();
    assert_eq!(places.len(), 1, "setup: {text} is in the log once");
    bytes[places[0]] ^= 1;
    fs::write(&log, bytes).unwrap();
}

#[test]
fn damage_reaches_only_the_values_built_on_it() {
    let names = ["ant", "bee", "cow", "dormouse", "elk", "fox"];
    let text = |n: usize| format!("{} {} {}", "before ".repeat(200), names[n], " after".repeat(200));
    for strategy in [StateStrategy::Snapshot, StateStrategy::Patch] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = open(&path);
        let patches = matches!(strategy, StateStrategy::Patch);
        register(&store, "s", strategy);
        let main = store.current_branch().id;
        let changes: Vec<Record> = (0..names.len()).map(|n| set(&store, main, "s", &text(n))).collect();
        store.sync().unwrap();
        damage(&path, "dormouse");

        for (n, change) in changes.iter().enumerate() {
            let read = store.get_state_at_record("s", change.id);
            if n < 3 || (n > 3 && !patches) {
                assert!(read.unwrap() == text(n).into_bytes(), "{} (patches: {patches})", names[n]);
            } else {
                let error = read.unwrap_err();
                assert!(matches!(error, StoreError::Corruption(_)), "{error:?}");
                let error = error.to_string();
                assert!(error.contains(&format!("record {}", change.id)), "{error}");
                assert!(error.contains("in the record at offset"), "{error} doesn't say where the damage is");
            }
        }
        let by_sequence = store.get_state_at("s", changes[0].sequence);
        assert!(by_sequence.is_err(), "setup: a read by sequence comes from the newest record, through the damage");
    }
}

#[test]
fn a_branch_reads_what_it_sees() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    register(&store, "s", StateStrategy::Snapshot);
    let main = store.current_branch().id;
    let before = set(&store, main, "s", "before");
    let child = store.create_branch("child", None).unwrap().id;
    let main_after = set(&store, main, "s", "main after");
    let childs = set(&store, child, "s", "child's");
    let grandchild = store.create_branch("grandchild", Some("child")).unwrap().id;
    let child_after = set(&store, child, "s", "child after");
    let grandchilds = set(&store, grandchild, "s", "grandchild's");
    let earlier = store.create_branch_at("earlier", "main", before.sequence).unwrap().id;
    // Made without the state, whose earlier records it sees all the same.
    let without = store.create_branch_with_states("without", None, &StateSelection::default()).unwrap().id;

    let all = [
        (&before, "before"),
        (&main_after, "main after"),
        (&childs, "child's"),
        (&child_after, "child after"),
        (&grandchilds, "grandchild's"),
    ];
    let sees = [
        (main, vec!["before", "main after"]),
        (child, vec!["before", "child's", "child after"]),
        (grandchild, vec!["before", "child's", "grandchild's"]),
        (earlier, vec!["before"]),
        (without, vec!["before", "main after"]),
    ];
    let check = |store: &Store| {
        for (branch, seen) in &sees {
            for (change, value) in all {
                let read = store.get_state_at_record_on(*branch, "s", change.id);
                if seen.contains(&value) {
                    assert_eq!(read.unwrap(), value.as_bytes(), "{branch:?}");
                } else {
                    assert_refused(read, &format!("doesn't see record {}", change.id));
                }
            }
        }
    };
    check(&store);
    drop(store);
    let store = open(&path);
    check(&store);

    // With the branch between them gone, nothing says where main and the
    // grandchild parted.
    store.delete_branch("child").unwrap();
    let read = |change: &Record| store.get_state_at_record_on(grandchild, "s", change.id);
    assert_eq!(read(&childs).unwrap(), b"child's");
    assert_eq!(read(&grandchilds).unwrap(), b"grandchild's");
    assert_refused(read(&child_after), "doesn't see record");
    assert_refused(read(&before), "was deleted");
    assert_eq!(store.get_state_at_on(grandchild, "s", before.sequence).unwrap().unwrap(), b"before");
    let gone = store.get_state_at_record_on(child, "s", childs.id);
    assert!(matches!(gone, Err(StoreError::BranchNotFound(_))), "{gone:?}");
}

#[test]
fn a_record_that_is_no_change_of_the_state_is_refused() {
    let dir = TempDir::new().unwrap();
    let store = open(&dir.path().join("store"));
    for id in ["s", "other"] {
        register(&store, id, StateStrategy::Snapshot);
    }
    let main = store.current_branch().id;
    set(&store, main, "s", "value");
    let others = set(&store, main, "other", "other value").id;
    let note = store.append(RecordInput::json("note", &1).unwrap()).unwrap().id;
    assert_refused(
        store.get_state_at_record("s", others),
        &format!("record {others} is a change of state 'other', not of 's'"),
    );
    assert_refused(
        store.get_state_at_record("s", note),
        &format!("record {note} is a 'note', not a change of state 's'"),
    );
    let missing = store.get_state_at_record("s", RecordId(note.0 + 1));
    assert!(matches!(missing, Err(StoreError::RecordNotFound(id)) if id.0 == note.0 + 1), "{missing:?}");
}
