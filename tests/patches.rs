//! A state with the `Patch` strategy costs the log what changed and reads as a
//! `Snapshot` one does.

use chronicle::{Sequence, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig, StoreError};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn log_len(path: &Path) -> u64 {
    fs::metadata(path.join("records.log")).unwrap().len()
}

/// A JSON array of `rows` rows, with one small change at a time.
struct Table(Vec<String>);

impl Table {
    fn new(rows: usize) -> Self {
        Table((0..rows).map(|i| format!(r#"{{"id":"row-{i}","text":"{:032x}","done":false}}"#, i * 7919)).collect())
    }
    fn change(&mut self, n: usize) {
        let at = n * 7919 % self.0.len();
        match n % 3 {
            0 => self.0[at] = self.0[at].replace("false", "true"),
            1 => self.0.push(format!(r#"{{"id":"new-{n}","text":"{:032x}","done":false}}"#, n * 104_729)),
            _ => drop(self.0.remove(at)),
        }
    }
    fn json(&self) -> Vec<u8> {
        format!("[{}]", self.0.join(",")).into_bytes()
    }
}

#[test]
fn a_set_costs_its_change_whatever_the_size_of_the_state() {
    let dir = TempDir::new().unwrap();
    let grown = [10_000, 80_000].map(|rows| {
        let path = dir.path().join(rows.to_string());
        let store = open(&path);
        register(&store, "table", StateStrategy::Patch);
        let mut table = Table::new(rows);
        store.update_state("table", StateOperation::Set(table.json())).unwrap();
        let before = log_len(&path);
        for n in 0..50 {
            table.change(n);
            store.update_state("table", StateOperation::Set(table.json())).unwrap();
        }
        (log_len(&path) - before) / 50
    });
    assert!(grown.iter().all(|&bytes| bytes < 600), "{grown:?} bytes for a change of one row");
}

#[test]
fn every_value_reads_on_every_branch_live_and_after_a_reopen() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = open(&path);
    for (id, strategy) in [("patch", StateStrategy::Patch), ("snapshot", StateStrategy::Snapshot)] {
        register(&store, id, strategy);
    }
    let main = store.current_branch();
    let mut branches = vec![main.id];
    let mut tables = vec![Table::new(100)];
    for n in 0..700 {
        let side = if n % 7 == 0 { n % branches.len() } else { 0 };
        tables[side].change(n);
        for id in ["patch", "snapshot"] {
            store.update_state_on(branches[side], id, StateOperation::Set(tables[side].json())).unwrap();
        }
        if n == 200 {
            branches.push(store.create_branch("fork", None).unwrap().id);
            tables.push(Table(tables[0].0.clone()));
        }
        if n == 400 {
            // At an even sequence both states hold the same value.
            let head = store.get_branch(&main.name).unwrap().head.0;
            branches.push(store.create_branch_at("earlier", &main.name, Sequence(head / 4 * 2)).unwrap().id);
            tables.push(Table::new(200));
        }
        if n == 500 {
            store.update_state_strategy("patch", StateStrategy::Snapshot).unwrap();
        }
        if n == 520 {
            store.update_state_strategy("patch", StateStrategy::Patch).unwrap();
        }
    }
    let same = |store: &Store, every: usize| {
        for &branch in &branches {
            assert!(store.get_state_on(branch, "patch").unwrap() == store.get_state_on(branch, "snapshot").unwrap());
            assert_eq!(
                store.get_state_len_on(branch, "patch").unwrap(),
                store.get_state_len_on(branch, "snapshot").unwrap()
            );
            let [patch, snapshot] = ["patch", "snapshot"].map(|id| {
                store.iter_state_items_on(branch, id).unwrap().unwrap().collect::<Result<Vec<_>, _>>().unwrap()
            });
            assert!(patch == snapshot, "the items one by one");
            let head = store.list_branches().into_iter().find(|b| b.id == branch).unwrap().head.0;
            for at in (0..=head / 2).step_by(every).map(|at| Sequence(2 * at)) {
                let [patch, snapshot] = ["patch", "snapshot"].map(|id| store.get_state_at_on(branch, id, at).unwrap());
                assert!(patch == snapshot, "{branch:?} at {at:?}");
            }
        }
    };
    same(&store, 10);
    drop(store);
    same(&open(&path), 1);
}

#[test]
fn a_count_survives_a_stop_before_a_checkpoint() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let mut table = Table::new(300);
    // The state files from before the patch and the log from after it, as a
    // kill leaves them.
    let killed = dir.path().join("killed");
    fs::create_dir_all(killed.join("blobs")).unwrap();
    let copy = |files: &[&str]| {
        for file in files.iter().filter(|file| path.join(file).exists()) {
            fs::copy(path.join(file), killed.join(file)).unwrap();
        }
    };
    {
        let store = open(&path);
        register(&store, "table", StateStrategy::Patch);
        store.update_state("table", StateOperation::Set(table.json())).unwrap();
        store.checkpoint().unwrap();
        copy(&["state.bin", "state.journal", "branches.bin"]);
        table.change(1);
        store.update_state("table", StateOperation::Set(table.json())).unwrap();
    }
    copy(&["MANIFEST", "records.log"]);
    let store = open(&killed);
    assert_eq!(store.get_state_len("table").unwrap(), Some(301));
    assert!(store.get_state("table").unwrap().unwrap() == table.json());
}

#[test]
fn only_a_store_with_a_patch_state_names_the_feature() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let manifest = path.join("MANIFEST");
    let store = open(&path);
    register(&store, "table", StateStrategy::Snapshot);
    assert_eq!(fs::read(&manifest).unwrap()[4], 1);
    store.update_state_strategy("table", StateStrategy::Patch).unwrap();
    assert_eq!(fs::read(&manifest).unwrap()[4..6], [2, 2 | 16 | 32], "and that it may hold a journal and sealed records");
    assert!(store.update_state_strategy("table", StateStrategy::AppendLog { delta_snapshot_every: 1, full_snapshot_every: 1 }).is_err());

    let mut table = Table::new(300);
    for n in 0..2 {
        table.change(n);
        store.update_state("table", StateOperation::Set(table.json())).unwrap();
    }
    let head = store.state_head_offset("table").unwrap().unwrap();
    drop(store);
    let log = chronicle::RecordLog::open(path.join("records.log")).unwrap();
    let patch = chronicle::StateUpdateRecord::decode(&log.read_at(head).unwrap()).unwrap().operation;
    assert!(matches!(patch, StateOperation::Patch(_)));
    drop(log);
    let refused = open(&path).update_state("table", patch);
    assert!(matches!(refused, Err(StoreError::InvalidOperation(_))), "only the store makes a patch");
}
