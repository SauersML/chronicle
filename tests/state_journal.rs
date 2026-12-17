//! A store that names places keeps what changed in its state index in
//! `state.journal`, and writes `state.bin` whole only once the journal has
//! grown as large. Whatever stops it, an open finds what a store without a
//! journal finds, or refuses.

use chronicle::{StateOperation, StateRegistration, StateSelection, StateStrategy, Store, StoreConfig, StoreError};
use std::fs;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

const APPEND_LOG: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 7, full_snapshot_every: 3 };

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 4, create_if_missing: true }
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

fn set(store: &Store, id: &str, value: &str) {
    store.update_state(id, StateOperation::Set(value.as_bytes().to_vec())).unwrap();
}

/// A store with a journal, whose `state.bin` holds `states` states.
fn journaled(path: &Path, states: usize) -> Store {
    let store = Store::create(config(path)).unwrap();
    register(&store, "list", StateStrategy::List);
    for n in 0..states {
        set(&store, &format!("state-{n}"), "0");
    }
    store.checkpoint().unwrap();
    store
}

/// The store's files as a process that dies now leaves them.
fn killed(store: &Path, to: &Path) -> PathBuf {
    fs::create_dir_all(to.join("blobs")).unwrap();
    for entry in fs::read_dir(store).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_file() && entry.file_name() != "LOCK" {
            fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
        }
    }
    to.to_path_buf()
}

fn read(dir: &Path, file: &str) -> Vec<u8> {
    fs::read(dir.join(file)).unwrap()
}

struct Dice(u64);

impl Dice {
    fn roll(&mut self, bound: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % bound.max(1) as u64) as usize
    }
}

/// An ID so long that a few hundred changes fill the journal.
fn long(n: usize) -> String {
    format!("state-{n}-{}", "x".repeat(300))
}

/// Every branch, the one the store is on, and each branch's states.
fn check(store: &Store, twin: &Store, what: &str) {
    let branches = |store: &Store| {
        let mut branches: Vec<_> = store.list_branches().into_iter().map(|b| (b.id, b.name)).collect();
        branches.sort();
        branches
    };
    assert_eq!(branches(store), branches(twin), "{what}");
    assert_eq!(store.current_branch().name, twin.current_branch().name, "{what}");
    for (branch, name) in branches(twin) {
        for id in (0..12).map(long).chain(["list".into()]) {
            let (got, expected) = (store.get_state_on(branch, &id).unwrap(), twin.get_state_on(branch, &id).unwrap());
            assert!(got == expected, "{what}: {id} on {name}");
        }
        assert_eq!(store.get_state_len_on(branch, "list").unwrap(), twin.get_state_len_on(branch, "list").unwrap());
    }
}

#[test]
fn a_store_reads_as_its_twin_without_a_journal_after_every_kill() {
    let (mut lines, mut wholes) = (0, 0);
    for seed in 1..=4u64 {
        let dir = TempDir::new().unwrap();
        let paths = [dir.path().join("store"), dir.path().join("twin")];
        let mut stores = paths.each_ref().map(|path| Store::create(config(path)).unwrap());
        for (store, strategy) in stores.iter().zip([StateStrategy::List, APPEND_LOG]) {
            register(store, "list", strategy);
        }
        let mut dice = Dice(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut branches = vec!["main".to_string()];
        let mut registered = 0;
        for step in 0..400 {
            let files = ["state.bin", "state.journal"].map(|file| fs::read(paths[0].join(file)).unwrap_or_default());
            let roll = dice.roll(30);
            let (a, b) = (dice.roll(12), dice.roll(branches.len()));
            for (i, store) in stores.iter().enumerate() {
                match roll {
                    0..=9 => set(store, &long(a), &step.to_string()),
                    10..=16 => {
                        let item = format!("{{\"n\":{step}}}").into_bytes();
                        store.update_state("list", StateOperation::Append(item)).unwrap();
                    }
                    17 if store.get_state_len("list").unwrap().unwrap_or(0) > 0 => {
                        store.update_state("list", StateOperation::Redact { start: a, end: a + 2 }).unwrap();
                    }
                    18 | 19 => {
                        store.create_branch(&format!("b{step}"), Some(&branches[b])).unwrap();
                    }
                    20 => {
                        let some = StateSelection {
                            state_ids: vec!["list".into()],
                            state_prefixes: vec!["state-1".into()],
                        };
                        store.create_branch_with_states(&format!("b{step}"), Some(&branches[b]), &some).unwrap();
                    }
                    21 | 22 => {
                        store.switch_branch(&branches[b]).unwrap();
                    }
                    23 if branches[b] != "main" && branches[b] != store.current_branch().name => {
                        store.delete_branch(&branches[b]).unwrap();
                    }
                    24 if registered < 12 => {
                        register(store, &long(registered), StateStrategy::Snapshot);
                    }
                    25 => {
                        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 5 + a as u64, full_snapshot_every: 3 };
                        store.update_state_strategy("list", if i == 0 && a % 2 == 0 { StateStrategy::List } else { strategy }).unwrap();
                    }
                    26 => drop(store.get_state_len("list").unwrap()),
                    27 => store.checkpoint().unwrap(),
                    _ => store.sync().unwrap(),
                }
            }
            match roll {
                18..=20 => branches.push(format!("b{step}")),
                23 if branches[b] != "main" && branches[b] != stores[0].current_branch().name => drop(branches.remove(b)),
                24 => registered += 1,
                _ => {}
            }
            let now = ["state.bin", "state.journal"].map(|file| fs::read(paths[0].join(file)).unwrap_or_default());
            wholes += usize::from(now[0] != files[0]);
            lines += usize::from(now[0] == files[0] && now[1] != files[1]);

            let what = format!("seed {seed}, step {step}");
            if step % 4 == 0 {
                check(&stores[0], &stores[1], &what);
            }
            if step % 9 == 0 {
                let copy = killed(&paths[0], &dir.path().join(format!("killed-{step}")));
                check(&Store::open(config(&copy)).unwrap(), &stores[1], &format!("{what}, killed"));
            }
            match dice.roll(25) {
                0 => {
                    drop(stores);
                    stores = paths.each_ref().map(|path| Store::open(config(path)).unwrap());
                }
                // The killed store goes on where it stopped.
                1 => {
                    let copy = killed(&paths[0], &dir.path().join(format!("goes-on-{step}")));
                    let [store, twin] = stores;
                    drop(store);
                    fs::rename(&paths[0], dir.path().join(format!("closed-{step}"))).unwrap();
                    fs::rename(copy, &paths[0]).unwrap();
                    stores = [Store::open(config(&paths[0])).unwrap(), twin];
                }
                _ => {}
            }
        }
    }
    assert!(lines > 10 * wholes, "{lines} lines and {wholes} whole files: the journal was hardly used");
    assert!(wholes > 0);
}

/// A save syncs the log, then writes `state.bin` or a line of the journal,
/// then `branches.bin`. A kill between any two of them, or in the middle of
/// one, leaves each branch as it was before the change or after it.
#[test]
fn a_kill_at_any_step_of_a_save_leaves_each_branch_whole() {
    type Change<'a> = &'a dyn Fn(&Store, usize);
    let changes: [(&str, Change); 5] = [
        ("branch", &|store, round| {
            for n in 0..150 {
                set(store, &format!("state-{n}"), &round.to_string());
            }
            store.create_branch(&format!("b{round}"), None).unwrap();
        }),
        ("register", &|store, round| register(store, &format!("new-{round}"), StateStrategy::Snapshot)),
        ("update", &|store, round| {
            set(store, "state-7", &format!("\"{round}\""));
            store.checkpoint().unwrap();
        }),
        ("switch", &|store, round| {
            store.switch_branch(&format!("b{round}")).unwrap();
            set(store, "state-9", &format!("\"on b{round}\""));
            store.switch_branch("main").unwrap();
        }),
        ("delete", &|store, round| {
            if round >= 2 {
                store.delete_branch(&format!("b{}", round - 2)).unwrap();
            }
        }),
    ];
    let values = |store: &Store| {
        let branches = store.list_branches().into_iter();
        let states = |id| [0, 7, 9, 149, 150, 299].map(|n| store.get_state_on(id, &format!("state-{n}")).unwrap());
        branches.map(|branch| (branch.name, states(branch.id))).collect::<std::collections::BTreeMap<_, _>>()
    };

    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 300);
    let (mut lines, mut wholes, mut images) = (0, 0, 0);
    for round in 0..16 {
        for (what, change) in changes {
            let was = values(&store);
            let before = killed(&path, &dir.path().join(format!("{what}-{round}")));
            change(&store, round);
            let now = values(&store);
            // The log is synced first. The other files change in this order.
            let steps: Vec<(&str, Vec<u8>)> = ["state.bin", "state.journal", "branches.bin"]
                .into_iter()
                .filter(|file| fs::read(before.join(file)).ok() != fs::read(path.join(file)).ok())
                .map(|file| (file, read(&path, file)))
                .collect();
            let is_whole = steps.iter().any(|(file, _)| *file == "state.bin");
            wholes += usize::from(is_whole);
            lines += usize::from(!is_whole && steps.iter().any(|(file, _)| *file == "state.journal"));

            for done in 0..=steps.len() {
                for half in [false, true] {
                    let what = format!("round {round}, {what}: {done} of {} steps, half of the next: {half}", steps.len());
                    images += 1;
                    let image = killed(&before, &dir.path().join(format!("image-{images}")));
                    fs::copy(path.join("records.log"), image.join("records.log")).unwrap();
                    for (file, bytes) in &steps[..done] {
                        fs::write(image.join(file), bytes).unwrap();
                    }
                    match steps.get(done).filter(|_| half) {
                        // The journal grows in place, unless its first line makes the file.
                        Some(("state.journal", bytes)) if bytes.starts_with(&fs::read(before.join("state.journal")).unwrap_or_default()) => {
                            let old = fs::metadata(before.join("state.journal")).map_or(0, |found| found.len() as usize);
                            if old > 0 {
                                fs::write(image.join("state.journal"), &bytes[..(old + bytes.len()) / 2]).unwrap();
                            }
                        }
                        Some((_, bytes)) => {
                            fs::write(image.join(".chronicle-checkpoint-1"), &bytes[..bytes.len() / 2]).unwrap();
                        }
                        None => {}
                    }
                    let opened = Store::open(config(&image)).unwrap_or_else(|error| panic!("{what}: {error}"));
                    for (branch, found) in values(&opened) {
                        let expected = now.get(&branch).or(was.get(&branch));
                        assert_eq!(Some(&found), expected, "{what}: {branch}");
                    }
                    assert!(done < steps.len() || values(&opened) == now, "{what}");
                    drop(opened);
                    let again = Store::open(config(&image)).unwrap_or_else(|error| panic!("{what}, again: {error}"));
                    assert_eq!(values(&again).len(), again.list_branches().len(), "{what}");
                }
            }
        }
    }
    assert!(lines >= 20 && wholes >= 2, "{lines} lines and {wholes} whole files");
}

/// What the journal is for: a small change costs its own size, not that of
/// all heads, and it isn't written again by an open or a close.
#[test]
fn a_small_change_leaves_state_bin_alone() {
    let dir = TempDir::new().unwrap();
    let store = journaled(dir.path(), 5000);
    let whole = read(dir.path(), "state.bin");
    assert!(whole.len() > 100_000, "{}", whole.len());
    let some = StateSelection { state_ids: vec!["state-7".into()], state_prefixes: vec![] };
    store.create_branch_with_states("small", None, &some).unwrap();
    register(&store, "new", StateStrategy::Snapshot);
    set(&store, "state-3", "1");
    store.checkpoint().unwrap();
    let journal = read(dir.path(), "state.journal");
    assert!(journal.len() < 400, "{} bytes for two heads", journal.len());
    drop(store);
    for _ in 0..3 {
        let store = Store::open(config(dir.path())).unwrap();
        assert_eq!(store.get_state("state-3").unwrap().unwrap(), b"1");
        let small = store.get_branch("small").unwrap().id;
        assert_eq!(store.get_state_on(small, "state-7").unwrap().unwrap(), b"0");
        assert_eq!(store.get_state_on(small, "state-3").unwrap(), None);
        let again = StateRegistration { id: "new".into(), strategy: StateStrategy::Snapshot, initial_value: None };
        assert!(matches!(store.register_state(again), Err(StoreError::StateExists(_))));
        store.sync().unwrap();
        store.checkpoint().unwrap();
    }
    assert!(read(dir.path(), "state.bin") == whole);
    assert!(read(dir.path(), "state.journal") == journal);
}

/// Together the two files stay within a few times the size of the heads.
#[test]
fn a_full_journal_becomes_a_new_state_bin() {
    let dir = TempDir::new().unwrap();
    let store = journaled(dir.path(), 400);
    let first = read(dir.path(), "state.bin");
    let mut wholes = 0;
    let mut before = first.clone();
    for round in 0..40 {
        for n in 0..100 {
            set(&store, &format!("state-{n}"), &round.to_string());
        }
        store.checkpoint().unwrap();
        let now = read(dir.path(), "state.bin");
        wholes += usize::from(now != before);
        before = now;
        let journal = fs::metadata(dir.path().join("state.journal")).map_or(0, |found| found.len());
        assert!(journal <= 1 << 16, "round {round}: {journal} bytes");
    }
    assert!((1..=10).contains(&wholes), "{wholes} whole files in 40 rounds");
    drop(store);
    let store = Store::open(config(dir.path())).unwrap();
    assert_eq!(store.get_state("state-99").unwrap().unwrap(), b"39");
    assert_eq!(store.get_state("state-100").unwrap().unwrap(), b"0");
}

/// The last line cut or torn is a save that never ended. The log gives the
/// updates again. A branch it brought isn't in the log, so if `branches.bin`
/// lists that branch, its states are lost, and the open says so.
#[test]
fn a_lost_last_line_never_makes_a_branch_look_empty() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 20);
    set(&store, "state-1", "1");
    store.checkpoint().unwrap();
    let start = read(&path, "state.journal").len();
    set(&store, "state-1", "2");
    store.checkpoint().unwrap();
    let updated = killed(&path, &dir.path().join("updated"));
    store.create_branch("child", None).unwrap();
    let branched = killed(&path, &dir.path().join("branched"));

    for cut in [start, start + 5, read(&updated, "state.journal").len() - 1] {
        let copy = killed(&updated, &dir.path().join(format!("updated-{cut}")));
        fs::write(copy.join("state.journal"), &read(&updated, "state.journal")[..cut]).unwrap();
        for _ in 0..2 {
            let store = Store::open(config(&copy)).unwrap();
            assert_eq!(store.get_state("state-1").unwrap().unwrap(), b"2", "cut at {cut}");
        }
    }

    let end = read(&updated, "state.journal").len();
    for cut in [end, end + 5, read(&branched, "state.journal").len() - 1] {
        let copy = killed(&branched, &dir.path().join(format!("branched-{cut}")));
        fs::write(copy.join("state.journal"), &read(&branched, "state.journal")[..cut]).unwrap();
        let refused = Store::open(config(&copy)).err().expect("the branch would show without its states");
        assert!(refused.to_string().contains("branches.bin lists branches"), "{refused}");
        // A kill between the line and the branch list: no branch, no loss.
        fs::copy(updated.join("branches.bin"), copy.join("branches.bin")).unwrap();
        let store = Store::open(config(&copy)).unwrap();
        assert!(store.get_branch("child").is_none());
    }
}

#[test]
fn files_that_dont_belong_together_are_refused() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("store");
    let store = journaled(&path, 1000);
    let early = killed(&path, &dir.path().join("early"));
    let mut round = 0;
    while read(&path, "state.bin") == read(&early, "state.bin") {
        round += 1;
        for n in 0..500 {
            set(&store, &format!("state-{n}"), &round.to_string());
        }
        store.checkpoint().unwrap();
    }
    set(&store, "state-1", "last");
    drop(store);
    let refusal = |what: &str, change: &dyn Fn(&Path)| {
        let copy = killed(&path, &dir.path().join(what));
        change(&copy);
        let refused = Store::open(config(&copy)).err().unwrap_or_else(|| panic!("{what}: opened"));
        assert!(matches!(refused, StoreError::Corruption(_)), "{what}: {refused}");
        assert!(refused.to_string().contains("state."), "{what}: {refused}");
    };
    refusal("an older state.bin", &|copy| {
        fs::copy(early.join("state.bin"), copy.join("state.bin")).unwrap();
    });
    refusal("no state.bin", &|copy| {
        fs::rename(copy.join("state.bin"), copy.join("moved")).unwrap();
    });
    refusal("a changed byte in state.bin", &|copy| {
        let mut bytes = read(copy, "state.bin");
        let at = bytes.windows(8).position(|name| name == b"state-77").unwrap();
        bytes[at + 7] = b'8';
        fs::write(copy.join("state.bin"), bytes).unwrap();
    });
    let store = Store::open(config(&path)).unwrap();
    assert_eq!(store.get_state("state-1").unwrap().unwrap(), b"last");
}

/// Every release opens a store that names no places, so its files stay as
/// they were.
#[test]
fn a_store_without_places_has_no_journal() {
    let dir = TempDir::new().unwrap();
    let store = Store::create(config(dir.path())).unwrap();
    register(&store, "list", APPEND_LOG);
    for n in 0..50 {
        store.update_state("list", StateOperation::Append(n.to_string().into_bytes())).unwrap();
        store.sync().unwrap();
    }
    store.create_branch("child", None).unwrap();
    drop(store);
    assert!(!dir.path().join("state.journal").exists());
    assert_eq!(read(dir.path(), "MANIFEST")[4], 1);
    let bytes = read(dir.path(), "state.bin");
    assert!(!bytes.windows(4).any(|part| part == b"SJB\0"));
}
