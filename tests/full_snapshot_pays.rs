//! A full snapshot of an append log costs the list's bytes, so it is written
//! only once it spares later reads several times as much: not as soon as the
//! operations since the last one outnumber the items, whatever they hold.

use chronicle::{
    BranchId, StateOperation, StateRegistration, StateStrategy, StateUpdateRecord, Store, StoreConfig,
};
use serde_json::{json, Value};
use std::path::Path;
use tempfile::TempDir;

const LIST: &str = "list";

fn config(dir: &Path) -> StoreConfig {
    StoreConfig { path: dir.join("store"), blob_cache_size: 10, create_if_missing: true }
}

fn store_with(dir: &TempDir, items: &[Value]) -> Store {
    let store = Store::create(config(dir.path())).unwrap();
    store
        .register_state(StateRegistration {
            id: LIST.into(),
            strategy: StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 },
            initial_value: None,
        })
        .unwrap();
    for item in items {
        append(&store, item);
    }
    store.compact_state(LIST).unwrap();
    store
}

fn bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

fn append(store: &Store, item: &Value) {
    store.update_state(LIST, StateOperation::Append(bytes(item))).unwrap();
}

fn edit(store: &Store, index: usize, item: &Value) {
    store.update_state(LIST, StateOperation::Edit { index, new_value: bytes(item) }).unwrap();
}

fn value(store: &Store) -> Vec<Value> {
    serde_json::from_slice(&store.get_state(LIST).unwrap().unwrap()).unwrap()
}

/// The operation and the payload length of every update of the list on a
/// branch, oldest first.
fn updates(store: &Store, branch: BranchId) -> Vec<(StateOperation, usize)> {
    store
        .iter_from(chronicle::Sequence(0))
        .map(|entry| entry.unwrap().1)
        .filter(|record| record.record_type == "state_update" && record.branch == branch)
        .map(|record| (StateUpdateRecord::decode(&record).unwrap().operation, record.payload.len()))
        .collect()
}

fn full_snapshots(store: &Store) -> usize {
    updates(store, store.current_branch().id)
        .iter()
        .filter(|(operation, _)| matches!(operation, StateOperation::Snapshot(_)))
        .count()
}

/// 100 entries of 40 kB and 600 of a few bytes.
fn mixed_list() -> Vec<Value> {
    (0..700)
        .map(|i| if i < 100 { json!({"n": i, "text": "x".repeat(40_000)}) } else { json!({"n": i, "text": ""}) })
        .collect()
}

#[test]
fn small_changes_to_a_list_with_large_entries_bring_no_copy_of_it() {
    let dir = TempDir::new().unwrap();
    let mut items = mixed_list();
    let store = store_with(&dir, &items);
    let before = full_snapshots(&store);
    let mut moments = Vec::new();
    for i in 0..2_100 {
        let index = 100 + i % 600;
        items[index] = json!({"n": index, "text": i});
        edit(&store, index, &items[index]);
        if i % 300 == 0 {
            moments.push((store.current_branch().head, items.clone()));
        }
    }
    assert_eq!(full_snapshots(&store), before, "2,100 changes of a few bytes copied a 4 MB list");
    assert_eq!(value(&store), items);
    store.clear_state_caches();
    assert_eq!(value(&store), items);
    for (at, expected) in moments {
        let then: Vec<Value> = serde_json::from_slice(&store.get_state_at(LIST, at).unwrap().unwrap()).unwrap();
        assert!(then == expected, "the list as it was at {at:?}");
    }
}

#[test]
fn many_small_changes_bring_a_copy_once_they_are_several_times_the_list() {
    let dir = TempDir::new().unwrap();
    let mut items = mixed_list();
    for item in &mut items[..100] {
        item["text"] = json!("x".repeat(2_000));
    }
    let store = store_with(&dir, &items);
    let before = full_snapshots(&store);
    for i in 0..9_000 {
        let index = 100 + i % 600;
        items[index] = json!({"n": index, "text": i});
        edit(&store, index, &items[index]);
        if i % 97 == 0 {
            let length = store.get_state(LIST).unwrap().unwrap().len();
            let since: usize = updates(&store, store.current_branch().id)
                .into_iter()
                .rev()
                .take_while(|(operation, _)| !matches!(operation, StateOperation::Snapshot(_)))
                .map(|(_, len)| len)
                .sum();
            assert!(since <= 3 * length + 1_000, "after {i} changes, {since} bytes of them since a copy of {length}");
        }
    }
    let copies = full_snapshots(&store) - before;
    assert!((3..=6).contains(&copies), "{copies} copies for 9,000 changes, where their number alone brings 12");
    assert_eq!(value(&store), items);
}

#[test]
fn a_list_that_only_grows_is_never_copied() {
    let dir = TempDir::new().unwrap();
    let mut items: Vec<Value> = (0..600).map(|i| json!({"n": i, "text": "x".repeat(2_000)})).collect();
    let store = store_with(&dir, &items);
    let before = full_snapshots(&store);
    for i in 600..3_000 {
        items.push(json!({"n": i, "text": "x".repeat(2_000)}));
        append(&store, items.last().unwrap());
    }
    assert_eq!(full_snapshots(&store), before, "every entry is in the log already");
    store.clear_state_caches();
    assert_eq!(value(&store), items);
}

#[test]
fn a_reopen_and_a_branch_from_an_older_point_keep_the_rule() {
    let dir = TempDir::new().unwrap();
    let mut items = mixed_list();
    let mut store = store_with(&dir, &items);
    let before = full_snapshots(&store);
    let mut old = None;
    for i in 0..1_500 {
        let index = 100 + i % 600;
        items[index] = json!({"n": index, "text": i});
        edit(&store, index, &items[index]);
        if i == 900 {
            old = Some((store.current_branch().head, items.clone()));
        }
        if i % 250 == 249 {
            drop(store);
            store = Store::open(config(dir.path())).unwrap();
        }
    }
    assert_eq!(full_snapshots(&store), before, "a reopen brought a copy");
    assert_eq!(value(&store), items);

    let (at, mut items) = old.unwrap();
    store.create_branch_at("older", "main", at).unwrap();
    store.switch_branch("older").unwrap();
    for i in 0..900 {
        let index = 100 + i % 600;
        items[index] = json!({"n": index, "text": i});
        edit(&store, index, &items[index]);
    }
    assert_eq!(full_snapshots(&store), 0, "the branch copied the list");
    assert_eq!(value(&store), items);
}

#[test]
fn a_list_that_lost_most_of_its_items_is_copied_soon() {
    let dir = TempDir::new().unwrap();
    let mut items = mixed_list();
    let store = store_with(&dir, &items);
    for i in 0..800 {
        let index = 100 + i % 600;
        items[index] = json!({"n": index, "text": i});
        edit(&store, index, &items[index]);
    }
    let before = full_snapshots(&store);
    items.drain(..695);
    store.update_state(LIST, StateOperation::Redact { start: 0, end: 695 }).unwrap();
    assert_eq!(full_snapshots(&store), before + 1, "4 MB stay in the way of a list of 5 small entries");
    assert_eq!(value(&store), items);
}
