//! Throwaway attacks on patches that name bytes of other records (`PatchStep::From`), on made-up data. Every read has to give the
//! right value or an error: never a wrong value, a panic or a hang.
use crate::branches::BranchManager;
use crate::convert::{convert, Form, Limits};
use crate::records::RecordLog;
use crate::state::{patch, StateManager};
use crate::types::*;
use crate::{Store, StoreConfig};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::time::Instant;

struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
    fn text(&mut self, most: usize) -> String {
        let len = self.below(most);
        let mut out = String::new();
        while out.len() < len {
            out += &format!("{:x} ", self.next() >> self.below(60));
        }
        out
    }
}

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

/// A body as it was written: where, and what a read has to give.
struct Written {
    branch: BranchId,
    state: &'static str,
    record: RecordId,
    sequence: Sequence,
    value: Vec<u8>,
}

const LIST: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 5, full_snapshot_every: 4 };

/// Messages, lists, bodies made of them, on branches that come and go.
fn history(path: &Path, dice: &mut Dice, turns: usize) -> Vec<Written> {
    history_saved_halfway(path, dice, turns, None)
}

/// With `saved`, the store as its last checkpoint before a crash left it is copied there halfway, and later turns make no branch.
fn history_saved_halfway(path: &Path, dice: &mut Dice, turns: usize, saved: Option<&Path>) -> Vec<Written> {
    let store = open(path);
    let states = [
        ("body", StateStrategy::PatchFromLog),
        ("other body", StateStrategy::PatchFromLog),
        ("list", LIST),
        ("places", StateStrategy::List),
        ("table", StateStrategy::Snapshot),
    ];
    for (id, strategy) in states {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    }
    let mut known: Vec<Vec<u8>> = Vec::new();
    let mut written = Vec::new();
    let mut branches = vec![store.current_branch()];
    for n in 0..turns {
        if let (Some(saved), true) = (saved, n == turns / 2) {
            store.sync().unwrap();
            copy_all(path, saved);
        }
        let branch = branches[dice.below(branches.len())].clone();
        let item = |known: &mut Vec<Vec<u8>>, dice: &mut Dice| {
            let item = format!("\"{n} {}\"", dice.text(400)).into_bytes();
            known.push(item.clone());
            item
        };
        match dice.below(12) {
            0..=3 => {
                let id = ["list", "places"][dice.below(2)];
                let len = store.get_state_len_on(branch.id, id).unwrap().unwrap_or(0);
                let operation = match dice.below(4) {
                    0 => StateOperation::AppendMany((0..1 + dice.below(4)).map(|_| item(&mut known, dice)).collect()),
                    1 if len > 0 => StateOperation::Edit { index: dice.below(len), new_value: item(&mut known, dice) },
                    _ => StateOperation::Append(item(&mut known, dice)),
                };
                store.update_state_on(branch.id, id, operation).unwrap();
            }
            4 => {
                let item = item(&mut known, dice);
                let input = match dice.below(2) {
                    0 => RecordInput::raw("message", item),
                    _ => RecordInput::json("note", &String::from_utf8(item).unwrap()).unwrap(),
                };
                store.append_on(branch.id, input).unwrap();
            }
            5 => {
                store.update_state_on(branch.id, "table", StateOperation::Set(dice.text(900).into_bytes())).unwrap();
            }
            6 if branches.len() < 6 && n > 20 && (saved.is_none() || n < turns / 2) => {
                let name = format!("branch {n}");
                let made = match dice.below(2) {
                    0 => store.create_branch(&name, Some(&branch.name)),
                    _ => {
                        let head = store.list_branches().into_iter().find(|b| b.id == branch.id).unwrap().head;
                        store.create_branch_at(&name, &branch.name, Sequence(head.0 - head.0 * dice.below(50) as u64 / 100))
                    }
                };
                branches.push(made.unwrap());
            }
            _ => {
                let state = ["body", "other body"][dice.below(2)];
                let mut value = store.get_state_on(branch.id, state).unwrap().unwrap_or_default();
                if value.len() > 9_000 || dice.below(9) == 0 {
                    value.drain(..value.len() * 2 / 3);
                }
                for _ in 0..1 + dice.below(8) {
                    let Some(from) = known.get(known.len().wrapping_sub(1 + dice.below(40.min(known.len())))) else { break };
                    let start = dice.below(from.len());
                    let end = start + dice.below(from.len() - start + 1);
                    let place = if dice.below(3) == 0 { dice.below(value.len() + 1) } else { value.len() };
                    drop(value.splice(place..place, from[start..end].iter().copied()));
                    value.extend_from_slice(dice.text(12).as_bytes());
                }
                let record = store.update_state_on(branch.id, state, StateOperation::Set(value.clone())).unwrap();
                written.push(Written { branch: branch.id, state, record: record.id, sequence: record.sequence, value });
            }
        }
    }
    // One branch goes. What it brought to the log may still be named elsewhere.
    if saved.is_none() && branches.len() > 2 {
        let gone = branches.swap_remove(1 + dice.below(branches.len() - 1));
        if store.delete_branch(&gone.name).is_ok() {
            written.retain(|body| body.branch != gone.id);
        }
    }
    store.sync().unwrap();
    written
}

/// The store at `from` with each record as `change` leaves it.
fn rewrite(from: &Path, to: &Path, mut change: impl FnMut(&mut Record, Option<&mut StateUpdateRecord>)) {
    fs::create_dir_all(to.join("blobs")).unwrap();
    let mut moved = HashMap::new();
    let source = RecordLog::open_to_read(&from.join("records.log")).unwrap();
    let log = RecordLog::open(to.join("records.log")).unwrap();
    for read in source.iter() {
        let (offset, mut record) = read.unwrap();
        let mut update = (record.record_type == "state_update").then(|| StateUpdateRecord::decode(&record).unwrap());
        change(&mut record, update.as_mut());
        if let Some(mut update) = update {
            update.prev_update_offset = update.prev_update_offset.map(|prev| moved[&prev]);
            record.payload = update.encode().unwrap().0;
        }
        // As sealed as in the store it comes from. headers_on.py turns this on where a version has sealed records.
        // SEALED: if source.is_sealed(offset) { log.seal(); }
        moved.insert(offset, log.append_record(&record).unwrap());
    }
    StateManager::load(from.join("state.bin")).unwrap().save_moved(&to.join("state.bin"), &moved, false).unwrap();
    BranchManager::load(from.join("branches.bin")).unwrap().save_at(to.join("branches.bin")).unwrap();
    for name in ["MANIFEST", "LOCK"] {
        fs::copy(from.join(name), to.join(name)).unwrap();
    }
}

/// Everything that earlier records brought, by its first eight bytes at every place.
#[derive(Default)]
struct Entries {
    entries: Vec<(RecordId, u32, Vec<u8>)>,
    places: HashMap<[u8; 8], Vec<(usize, usize)>>,
}

impl Entries {
    fn add(&mut self, record: &Record) {
        for (item, entry) in patch::brought(record).unwrap_or_default().into_iter().enumerate() {
            for (at, bytes) in entry.windows(8).enumerate() {
                self.places.entry(bytes.try_into().unwrap()).or_default().push((self.entries.len(), at));
            }
            self.entries.push((record.id, item as u32, entry));
        }
    }

    /// `text` as steps that name some of it, in ways a writer could choose.
    fn naming(&self, text: &[u8], dice: &mut Dice) -> Vec<PatchStep> {
        let mut steps = Vec::new();
        let (mut at, mut done) = (0, 0);
        while at + 8 <= text.len() {
            let found = self.places.get(&text[at..at + 8]).filter(|_| dice.below(8) > 0);
            let Some(found) = found else {
                at += 1;
                continue;
            };
            let (entry, from) = found[dice.below(found.len())];
            let (record, item, bytes) = &self.entries[entry];
            let most = bytes[from..].iter().zip(&text[at..]).take_while(|(a, b)| a == b).count();
            let len = if dice.below(4) == 0 { 1 + dice.below(most) } else { most };
            if at > done {
                steps.push(PatchStep::Insert(text[done..at].to_vec()));
            }
            steps.push(PatchStep::From { record: *record, item: *item, at: from as u64, len: len as u64 });
            if dice.below(20) == 0 {
                steps.push(PatchStep::From { record: *record, item: *item, at: bytes.len() as u64, len: 0 });
            }
            at += len;
            done = at;
        }
        if done < text.len() {
            steps.push(PatchStep::Insert(text[done..].to_vec()));
        }
        steps
    }
}

/// The store at `from` with patches that name what they can. Returns how many steps do.
fn name_all(from: &Path, to: &Path, dice: &mut Dice) -> usize {
    let mut entries = Entries::default();
    let mut named = 0;
    rewrite(from, to, |record, update| {
        if let Some(StateUpdateRecord { operation: StateOperation::Patch(patch), .. }) = update {
            let steps = std::mem::take(&mut patch.steps).into_iter().flat_map(|step| match step {
                PatchStep::Insert(text) => entries.naming(&text, dice),
                step => vec![step],
            });
            patch.steps = steps.collect();
            named += patch.steps.iter().filter(|step| matches!(step, PatchStep::From { .. })).count();
        }
        entries.add(record);
    });
    named
}

#[derive(Default, Debug)]
struct Outcome {
    right: usize,
    errors: usize,
    wrong: usize,
    panics: Vec<String>,
    slowest: f64,
}

fn read_all(store: &Store, written: &[Written], outcome: &mut Outcome) {
    for body in written {
        let began = Instant::now();
        let read = catch_unwind(AssertUnwindSafe(|| store.get_state_at_record_on(body.branch, body.state, body.record)));
        outcome.slowest = outcome.slowest.max(began.elapsed().as_secs_f64());
        match read {
            Ok(Ok(value)) if value == body.value => outcome.right += 1,
            Ok(Ok(_)) => outcome.wrong += 1,
            Ok(Err(_)) => outcome.errors += 1,
            Err(panic) => outcome.panics.push(match (panic.downcast_ref::<String>(), panic.downcast_ref::<&str>()) {
                (Some(text), _) => text.clone(),
                (_, Some(text)) => text.to_string(),
                _ => "?".into(),
            }),
        }
    }
}

fn all_right(path: &Path, written: &[Written], what: &str) {
    let store = open(path);
    let mut outcome = Outcome::default();
    read_all(&store, written, &mut outcome);
    assert_eq!((outcome.right, outcome.errors, outcome.wrong, outcome.panics.len()), (written.len(), 0, 0, 0), "{what}: {outcome:?}");
    for body in written {
        let at = store.get_state_at_on(body.branch, body.state, body.sequence).unwrap();
        assert!(at.as_ref() == Some(&body.value), "{what}: {} at sequence {}", body.state, body.sequence.0);
    }
}

#[test]
fn random_histories_read_right_and_go_there_and_back() {
    let (mut bodies, mut steps) = (0, 0);
    for seed in 0..40 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names, patches, back, straight] = ["plain", "names", "patches", "back", "straight"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history(&plain, &mut dice, 300);
        let named = name_all(&plain, &names, &mut dice);
        all_right(&plain, &written, "plain");
        all_right(&names, &written, &format!("seed {seed}, names"));
        convert(&names, &patches, Form::Patches(Limits::default())).unwrap();
        all_right(&patches, &written, &format!("seed {seed}, patches"));
        convert(&patches, &back, Form::Whole).unwrap();
        convert(&names, &straight, Form::Whole).unwrap();
        assert!(fs::read(back.join("records.log")).unwrap() == fs::read(straight.join("records.log")).unwrap(), "seed {seed}");
        all_right(&back, &written, &format!("seed {seed}, back"));
        bodies += written.len();
        steps += named;
    }
    println!("ATTACK histories: 40 stores, {bodies} bodies, {steps} steps that name a record: all right in all four forms");
}

#[test]
fn damage_gives_an_error_or_the_right_value() {
    let mut outcome = Outcome::default();
    let mut lost = HashMap::<&str, (usize, usize)>::new();
    for seed in 100..110 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names] = ["plain", "names"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history(&plain, &mut dice, 300);
        name_all(&plain, &names, &mut dice);
        let store = open(&names);
        store.sync().unwrap();
        let log = names.join("records.log");
        let good = fs::read(&log).unwrap();
        for _ in 0..120 {
            let mut bytes = good.clone();
            let kind = ["one byte", "three bytes", "a hole of zeros", "two places swapped", "a piece from elsewhere"][dice.below(5)];
            let at = dice.below(bytes.len() - 600);
            match kind {
                "one byte" => bytes[at] ^= 1 + dice.below(255) as u8,
                "three bytes" => (0..3).for_each(|_| { let at = dice.below(good.len()); bytes[at] ^= 1 + dice.below(255) as u8 }),
                "a hole of zeros" => bytes[at..at + 1 + dice.below(500)].fill(0),
                "two places swapped" => bytes.swap(at, at + 1 + dice.below(300)),
                _ => { let from = dice.below(good.len() - 600); let len = 1 + dice.below(500); bytes[at..at + len].copy_from_slice(&good[from..from + len]) }
            }
            fs::write(&log, &bytes).unwrap();
            let before = outcome.errors;
            read_all(&store, &written, &mut outcome);
            let share = lost.entry(kind).or_default();
            *share = (share.0 + outcome.errors - before, share.1 + written.len());
        }
        fs::write(&log, &good).unwrap();
        let mut healed = Outcome::default();
        read_all(&store, &written, &mut healed);
        assert_eq!(healed.right, written.len(), "seed {seed}: with the good bytes back every body reads again: {healed:?}");
    }
    println!("ATTACK damage: {outcome:?}, lost by kind (bodies, of) {lost:?}");
    assert!(outcome.wrong == 0 && outcome.panics.is_empty() && outcome.errors > 0);
}

#[test]
fn steps_that_name_nonsense_give_an_error() {
    let mut outcome = Outcome::default();
    for seed in 200..230 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names, evil] = ["plain", "names", "evil"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history(&plain, &mut dice, 300);
        name_all(&plain, &names, &mut dice);
        rewrite(&names, &evil, |record, update| {
            let Some(StateUpdateRecord { operation: StateOperation::Patch(patch), .. }) = update else { return };
            if dice.below(4) > 0 || patch.steps.is_empty() {
                return;
            }
            let odd = |dice: &mut Dice, near: u64| match dice.below(8) {
                0 => 0,
                1 => u64::MAX,
                2 => u64::MAX - dice.below(500) as u64,
                3 => 1 << 63,
                4 => (1 << 63) - 1,
                5 => 1 << 32,
                _ => (near + dice.below(40) as u64).saturating_sub(20),
            };
            let step = match dice.below(5) {
                0 => PatchStep::Copy(odd(&mut dice, 100), odd(&mut dice, 100)),
                1 => PatchStep::From { record: record.id, item: 0, at: 0, len: 5 },
                _ => PatchStep::From {
                    record: RecordId(odd(&mut dice, record.id.0)),
                    item: odd(&mut dice, 0) as u32,
                    at: odd(&mut dice, 50),
                    len: odd(&mut dice, 50),
                },
            };
            let at = dice.below(patch.steps.len());
            if dice.below(2) == 0 { patch.steps[at] = step } else { patch.steps.insert(at, step) }
            // Half of them get the length that their steps add up to, so a check of the sum lets them on.
            if dice.below(2) == 0 {
                patch.len = patch.steps.iter().fold(0, |sum: u64, step| {
                    sum.wrapping_add(match step {
                        PatchStep::Copy(_, len) | PatchStep::From { len, .. } => *len,
                        PatchStep::Insert(bytes) => bytes.len() as u64,
                    })
                });
            }
        });
        read_all(&open(&evil), &written, &mut outcome);
        // The converter meets the same steps. It may refuse, and must not die.
        let to = dir.path().join("whole");
        let converted = catch_unwind(AssertUnwindSafe(|| convert(&evil, &to, Form::Whole).map(|_| ())));
        match converted {
            Ok(Ok(())) => read_all(&open(&to), &written, &mut outcome),
            Ok(Err(_)) => {}
            Err(_) => outcome.panics.push("in the converter".into()),
        }
    }
    let mut kinds = HashMap::<&str, usize>::new();
    outcome.panics.iter().for_each(|text| *kinds.entry(text).or_default() += 1);
    println!("ATTACK nonsense: right {}, errors {}, wrong {}, slowest {:.3} s, panics {kinds:?}", outcome.right, outcome.errors, outcome.wrong, outcome.slowest);
    assert!(outcome.wrong == 0 && outcome.panics.is_empty() && outcome.errors > 0);
}

#[test]
fn an_id_that_a_later_record_has_too_never_gives_a_wrong_value() {
    let (mut outcome, mut live, mut converted_right, mut refused) = (Outcome::default(), 0, 0, 0);
    for seed in 300..330 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names, twice, whole] = ["plain", "names", "twice", "whole"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history(&plain, &mut dice, 300);
        name_all(&plain, &names, &mut dice);
        // From some record on, messages get IDs that earlier records have.
        rewrite(&names, &twice, |record, _| {
            if record.record_type == "message" && record.id.0 > 60 && dice.below(2) == 0 {
                record.id = RecordId(1 + dice.below(record.id.0 as usize - 1) as u64);
            }
        });
        live += written.len();
        let store = open(&twice);
        let mut before = Outcome::default();
        read_all(&store, &written, &mut before);
        outcome.right += before.right;
        outcome.errors += before.errors;
        outcome.wrong += before.wrong;
        outcome.panics.append(&mut before.panics);
        drop(store);
        if convert(&twice, &whole, Form::Whole).is_ok() {
            let mut after = Outcome::default();
            read_all(&open(&whole), &written, &mut after);
            assert!(after.wrong == 0 && after.panics.is_empty(), "{after:?}");
            converted_right += after.right;
            println!(
                "ATTACK same ID twice, seed {seed}, converted: {} bodies; before {} right, {} errors; after {} right, {} errors",
                written.len(), before.right, before.errors, after.right, after.errors
            );
            assert!(after.errors <= before.errors, "seed {seed}: the copy gives more errors than the store");
        } else {
            refused += 1;
        }
    }
    println!("ATTACK same ID twice: of {live} bodies {} right, {} errors, {} wrong, panics {:?}; the converter refused {refused} of 30 stores, right after it: {converted_right}", outcome.right, outcome.errors, outcome.wrong, outcome.panics);
    assert!(outcome.wrong == 0 && outcome.panics.is_empty());
}

/// A log of messages of `size` bytes, and one body per turn that names `names` of them.
fn long_chain(path: &Path, turns: usize, names: usize, size: usize) -> Vec<Written> {
    let plain = path.join("plain");
    let mut dice = Dice(7);
    let mut written = Vec::new();
    {
        let store = open(&plain);
        store.register_state(StateRegistration { id: "body".into(), strategy: StateStrategy::PatchFromLog, initial_value: None }).unwrap();
        let mut value: Vec<u8> = (0..1_000_000 / 17).flat_map(|_| format!("{:016x} ", dice.next()).into_bytes()).collect();
        for _ in 0..turns {
            for _ in 0..names {
                let text: String = (0..size / 17).map(|_| format!("{:016x} ", dice.next())).collect();
                store.append(RecordInput::raw("message", text.clone().into_bytes())).unwrap();
                value.extend_from_slice(text.as_bytes());
            }
            let record = store.update_state("body", StateOperation::Set(value.clone())).unwrap();
            written.push(Written { branch: record.branch, state: "body", record: record.id, sequence: record.sequence, value: value.clone() });
        }
    }
    let named = name_all(&plain, &path.join("names"), &mut Dice(8));
    println!("ATTACK long chain: {turns} turns, {named} steps, {} bytes of log instead of {}", fs::metadata(path.join("names/records.log")).unwrap().len(), fs::metadata(plain.join("records.log")).unwrap().len());
    written
}

#[test]
fn a_long_chain_of_names_reads_in_time() {
    let dir = tempfile::TempDir::new().unwrap();
    let written = long_chain(dir.path(), 200, 7, 2_000);
    for name in ["plain", "names"] {
        let store = open(&dir.path().join(name));
        let mut times: Vec<f64> = Vec::new();
        for body in written.iter().step_by(10) {
            let began = Instant::now();
            assert!(store.get_state_at_record("body", body.record).unwrap() == body.value);
            times.push(began.elapsed().as_secs_f64() * 1000.0);
        }
        println!("ATTACK long chain, {name}: a body's read, warm: first {:.1} ms, middle {:.1}, last {:.1}", times[0], times[times.len() / 2], times[times.len() - 1]);
    }
}

#[test]
fn steps_that_go_back_and_forth_between_two_large_records() {
    let dir = tempfile::TempDir::new().unwrap();
    let [plain, names] = ["plain", "names"].map(|n| dir.path().join(n));
    let mut dice = Dice(9);
    let mut large = |_| -> Vec<u8> { (0..8_000_000 / 17).flat_map(|_| format!("{:016x} ", dice.next()).into_bytes()).collect() };
    let two = [large(0), large(1)];
    let (first, second, value) = {
        let store = open(&plain);
        store.register_state(StateRegistration { id: "body".into(), strategy: StateStrategy::PatchFromLog, initial_value: None }).unwrap();
        let ids = [&two[0], &two[1]].map(|text| store.append(RecordInput::raw("message", text.clone())).unwrap().id);
        store.update_state("body", StateOperation::Set(vec![b'x'; 100_000])).unwrap();
        let mut value = vec![b'x'; 100_000];
        (0..100).for_each(|i| value.extend_from_slice(&two[i % 2][i * 1000..i * 1000 + 500]));
        let record = store.update_state("body", StateOperation::Set(value.clone())).unwrap();
        (ids, record.id, value)
    };
    rewrite(&plain, &names, |_, update| {
        if let Some(StateUpdateRecord { operation: StateOperation::Patch(patch), .. }) = update {
            let steps = (0..100).map(|i| PatchStep::From { record: first[i % 2], item: 0, at: i as u64 * 1000, len: 500 });
            patch.steps = std::iter::once(PatchStep::Copy(0, 100_000)).chain(steps).collect();
        }
    });
    let store = open(&names);
    let began = Instant::now();
    assert!(store.get_state_at_record("body", second).unwrap() == value);
    println!("ATTACK back and forth: 100 steps between two records of 8 MB: {:.2} s", began.elapsed().as_secs_f64());
}

fn copy_all(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().map(Result::unwrap) {
        let to = to.join(entry.file_name());
        if entry.path().is_dir() { copy_all(&entry.path(), &to) } else { drop(fs::copy(entry.path(), to).unwrap()) }
    }
}

fn try_open(path: &Path) -> Result<Store, String> {
    let config = StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: false };
    match catch_unwind(AssertUnwindSafe(|| Store::open_or_create(config))) {
        Ok(opened) => opened.map_err(|error| format!("refused: {error}")),
        Err(panic) => Err(format!("panic: {}", panic.downcast_ref::<String>().cloned().unwrap_or_default())),
    }
}

fn expect_all(store: &Store, written: &[Written], what: &str) {
    let mut outcome = Outcome::default();
    read_all(store, written, &mut outcome);
    assert!(outcome.right == written.len() && outcome.panics.is_empty(), "{what}: {} bodies, {outcome:?}", written.len());
}

#[test]
fn a_crash_after_the_last_checkpoint() {
    let (mut kept, mut lost, mut added, mut wrong, mut empty_coded) = (0, 0, 0, 0, 0);
    let mut ends = std::collections::BTreeMap::<String, usize>::new();
    for seed in 500..512 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, saved, names] = ["plain", "saved", "names"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history_saved_halfway(&plain, &mut dice, 300, Some(&saved));
        let records = RecordLog::open_to_read(&saved.join("records.log")).unwrap().iter().count();
        fs::copy(plain.join("records.log"), saved.join("records.log")).unwrap();
        name_all(&saved, &names, &mut dice);
        let bytes = fs::read(names.join("records.log")).unwrap();
        let mut starts: Vec<(RecordId, usize)> = Vec::new();
        for read in RecordLog::open_to_read(&names.join("records.log")).unwrap().iter() {
            let (offset, record) = read.unwrap();
            starts.push((record.id, offset as usize));
        }
        let end_of: HashMap<RecordId, usize> = starts
            .iter()
            .enumerate()
            .map(|(i, (id, _))| (*id, starts.get(i + 1).map_or(bytes.len(), |next| next.1)))
            .collect();
        let after = starts[records].1;
        // Nothing damaged: the open replays every patch since the checkpoint.
        let whole = dir.path().join("whole");
        copy_all(&names, &whole);
        expect_all(&open(&whole), &written, &format!("seed {seed}, replayed"));
        heads_right(&whole, &written, &format!("seed {seed}, replayed"));
        for n in 0..40 {
            let hurt = dir.path().join(format!("hurt {n}"));
            copy_all(&names, &hurt);
            let mut bytes = bytes.clone();
            let mut at = after + dice.below(bytes.len() - after);
            let kind = ["cut", "zeros to the end", "cut, then noise", "one byte", "a record without its content"][dice.below(5)];
            match kind {
                "cut" => bytes.truncate(at),
                "zeros to the end" => bytes[at..].fill(0),
                // Its head stands up to the encoding. From its length on there are zeros: twelve of them make it whole and empty.
                "a record without its content" => {
                    let start = starts[records + dice.below(starts.len() - records)].1;
                    at = start + 41 + u16::from_le_bytes([bytes[start + 38], bytes[start + 39]]) as usize;
                    bytes[at..].fill(0);
                    if dice.below(2) == 0 {
                        bytes.truncate(at + 12);
                    }
                }
                "cut, then noise" => {
                    bytes.truncate(at);
                    (0..1 + dice.below(300)).for_each(|_| bytes.push(dice.next() as u8));
                }
                _ => bytes[at] ^= 1 + dice.below(255) as u8,
            }
            fs::write(hurt.join("records.log"), &bytes).unwrap();
            let what = format!("seed {seed}, case {n}, {kind} at {at}");
            let store = match try_open(&hurt) {
                Ok(store) => store,
                Err(why) => {
                    // A debug build asserts in the index that IDs rise, as 0.8.1 does. No checksum covers an ID.
                    let id = cfg!(debug_assertions) && why.contains("ascending order");
                    assert!(kind == "one byte" && (id || why.starts_with("refused")), "{what}: {why}");
                    *ends.entry(format!("{kind}, {}", if id { "ID assertion" } else { "refused" })).or_default() += 1;
                    continue;
                }
            };
            *ends.entry(format!("{kind}, opened")).or_default() += 1;
            let last = RecordLog::open_to_read(&hurt.join("records.log")).unwrap().iter().last();
            if let Some(Ok((_, record))) = last.filter(|_| kind != "one byte") {
                if record.payload.is_empty() {
                    let coded = record.encoding != PayloadEncoding::Raw;
                    *ends.entry(format!("{kind}, an empty {} record stayed", if coded { "JSON or MessagePack" } else { "raw" })).or_default() += 1;
                    empty_coded += usize::from(coded);
                }
            }
            if kind == "one byte" {
                let mut outcome = Outcome::default();
                read_all(&store, &written, &mut outcome);
                assert!(outcome.panics.is_empty(), "{what}: {outcome:?}");
                let good = fs::read(names.join("records.log")).unwrap();
                let (record, of, part) = crate::header::part_at(&good, at);
                let left = RecordLog::open_to_read(&hurt.join("records.log")).unwrap().iter().count();
                println!(
                    "ATTACK one byte, seed {seed}, case {n}: record {} of {of} ({}), {part}; {left} records left, {} of {} bodies gone; {}",
                    record + 1,
                    if record + 1 == of { "the last" } else { "not the last" },
                    outcome.errors,
                    written.len(),
                    crate::header::compare(&whole, &store)
                );
                wrong += outcome.wrong;
                continue;
            }
            let mut left: Vec<Written> = Vec::new();
            for body in written.iter().filter(|body| end_of[&body.record] <= at) {
                left.push(Written { branch: body.branch, state: body.state, record: body.record, sequence: body.sequence, value: body.value.clone() });
            }
            lost += written.len() - left.len();
            kept += left.len();
            expect_all(&store, &left, &what);
            // The store goes on, and its new records take the IDs that the lost ones had.
            let before = left.len();
            write_on(&store, &mut dice, &mut left, 6);
            added += left.len() - before;
            expect_all(&store, &left, &format!("{what}, written on"));
            // The files of a store that is open are what a kill leaves.
            let killed = dir.path().join(format!("killed {n}"));
            copy_all(&hurt, &killed);
            drop(store);
            for (path, how) in [(&hurt, "opened again"), (&killed, "killed, then opened")] {
                all_right(path, &left, &format!("{what}, {how}"));
                heads_right(path, &left, &format!("{what}, {how}"));
            }
            if n % 4 == 0 {
                let to = dir.path().join(format!("converted {n}"));
                match convert(&hurt, &to, Form::Whole) {
                    Ok(_) => {
                        all_right(&to, &left, &format!("{what}, converted"));
                        heads_right(&to, &left, &format!("{what}, converted"));
                        *ends.entry("converted".into()).or_default() += 1;
                    }
                    Err(error) => *ends.entry(format!("{kind}, not converted: {error}")).or_default() += 1,
                }
            }
        }
    }
    println!("ATTACK crash: {ends:?}; {kept} bodies before the cut all right, {lost} lost with it, {added} written afterwards all right; after one damaged byte {wrong} wrong");
    assert_eq!((wrong, empty_coded), (0, 0), "wrong values, empty coded records that stayed");
}

#[test]
fn damage_before_the_store_is_opened() {
    let (mut outcome, mut refused, mut opened, mut files) = (Outcome::default(), 0, 0, Vec::new());
    let mut why = std::collections::BTreeMap::<String, usize>::new();
    for seed in 400..408 {
        let dir = tempfile::TempDir::new().unwrap();
        let [plain, names] = ["plain", "names"].map(|n| dir.path().join(n));
        let mut dice = Dice(seed);
        let written = history(&plain, &mut dice, 300);
        name_all(&plain, &names, &mut dice);
        open(&names).sync().unwrap();
        files = fs::read_dir(&names).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        for n in 0..40 {
            let hurt = dir.path().join(format!("hurt {n}"));
            copy_all(&names, &hurt);
            let log = hurt.join("records.log");
            let mut bytes = fs::read(&log).unwrap();
            let late = bytes.len() - 1 - dice.below(4_000);
            match dice.below(4) {
                0 => bytes.truncate(late),
                1 => bytes[late] ^= 1 + dice.below(255) as u8,
                2 => { let at = dice.below(bytes.len()); bytes[at] ^= 1 + dice.below(255) as u8 }
                _ => bytes[late..].fill(0),
            }
            fs::write(&log, &bytes).unwrap();
            let config = StoreConfig { path: hurt.clone(), blob_cache_size: 10, create_if_missing: false };
            match catch_unwind(AssertUnwindSafe(|| Store::open_or_create(config))) {
                Ok(Ok(store)) => { opened += 1; read_all(&store, &written, &mut outcome) }
                Ok(Err(error)) => { refused += 1; *why.entry(error.to_string().chars().filter(|c| !c.is_ascii_digit()).skip_while(|c| *c != ':').take(110).collect::<String>()).or_default() += 1; }
                Err(_) => outcome.panics.push("while opening".into()),
            }
        }
    }
    println!("ATTACK damage, then open: files {files:?}; {opened} opened, {refused} refused, {why:?}; {outcome:?}");
    assert!(outcome.wrong == 0 && outcome.panics.is_empty() && opened > 0);
}

/// Go on writing: messages, and bodies on the main branch, with a sync in the middle.
fn write_on(store: &Store, dice: &mut Dice, left: &mut Vec<Written>, turns: usize) {
    let branch = store.current_branch().id;
    for n in 0..turns {
        store.append_on(branch, RecordInput::raw("message", dice.text(300).into_bytes())).unwrap();
        let state = ["body", "other body"][dice.below(2)];
        write_body(store, dice, left, branch, state);
        if n == turns / 2 {
            store.sync().unwrap();
        }
    }
}

fn write_body(store: &Store, dice: &mut Dice, left: &mut Vec<Written>, branch: BranchId, state: &'static str) {
    let mut value = store.get_state_on(branch, state).unwrap().unwrap_or_default();
    value.extend_from_slice(format!("{} ", left.len()).as_bytes());
    value.extend_from_slice(dice.text(200).as_bytes());
    let record = store.update_state_on(branch, state, StateOperation::Set(value.clone())).unwrap();
    left.push(Written { branch, state, record: record.id, sequence: record.sequence, value });
}

/// Each state's current value is the last one written on its branch.
fn heads_right(path: &Path, written: &[Written], what: &str) {
    let store = open(path);
    let mut last: HashMap<(BranchId, &str), &Written> = HashMap::new();
    for body in written {
        let newest = last.entry((body.branch, body.state)).or_insert(body);
        if newest.record.0 < body.record.0 {
            *newest = body;
        }
    }
    for ((branch, state), body) in last {
        let now = store.get_state_on(branch, state).unwrap();
        assert!(now.as_ref() == Some(&body.value), "{what}: the current {state} of branch {} isn't record {}'s", branch.0, body.record.0);
    }
}

fn named_store(dir: &Path, dice: &mut Dice, turns: usize) -> (std::path::PathBuf, Vec<Written>) {
    let [plain, names] = ["plain", "names"].map(|n| dir.join(n));
    let written = history(&plain, dice, turns);
    name_all(&plain, &names, dice);
    (names, written)
}

#[test]
fn state_files_from_different_moments() {
    let mut ends = std::collections::BTreeMap::<String, usize>::new();
    let mut errors = 0;
    for seed in 600..620 {
        let dir = tempfile::TempDir::new().unwrap();
        let mut dice = Dice(seed);
        let (names, mut written) = named_store(dir.path(), &mut dice, 200);
        let [early, late] = ["early", "late"].map(|n| dir.path().join(n));
        let known = {
            let store = open(&names);
            write_on(&store, &mut dice, &mut written, 6);
            store.sync().unwrap();
            copy_all(&names, &early);
            let known = store.list_branches().iter().map(|branch| branch.id).collect::<Vec<_>>();
            let made = store.create_branch("made later", None).unwrap().id;
            for _ in 0..5 {
                write_on(&store, &mut dice, &mut written, 3);
                write_body(&store, &mut dice, &mut written, made, "body");
            }
            store.sync().unwrap();
            copy_all(&names, &late);
            known
        };
        let files = ["state.bin", "state.journal", "branches.bin"];
        for mix in 0..8 {
            let to = dir.path().join(format!("mix {mix}"));
            copy_all(&late, &to);
            let mut name = Vec::new();
            for (i, file) in files.iter().enumerate() {
                let old = mix >> i & 1 == 1;
                name.push(if old { "early" } else { "late" });
                if old {
                    match fs::read(early.join(file)) {
                        Ok(bytes) => fs::write(to.join(file), bytes).unwrap(),
                        Err(_) => drop(fs::remove_file(to.join(file))),
                    }
                }
            }
            let what = format!("seed {seed}, state.bin, state.journal, branches.bin: {name:?}");
            let how = match try_open(&to) {
                Ok(store) => {
                    let mut outcome = Outcome::default();
                    read_all(&store, &written, &mut outcome);
                    assert!(outcome.wrong == 0 && outcome.panics.is_empty(), "{what}: {outcome:?}");
                    drop(store);
                    let on_known: Vec<Written> = written
                        .iter()
                        .filter(|body| mix & 4 == 0 || known.contains(&body.branch))
                        .map(|body| Written { branch: body.branch, state: body.state, record: body.record, sequence: body.sequence, value: body.value.clone() })
                        .collect();
                    errors += outcome.errors;
                    let how = verdict(|| {
                        all_right(&to, &on_known, &what);
                        heads_right(&to, &on_known, &what);
                    });
                    format!("opened, {how}")
                }
                Err(why) => {
                    assert!(why.starts_with("refused") && mix != 0, "{what}: {why}");
                    why.split(": /").next().unwrap().to_string()
                }
            };
            *ends.entry(format!("{name:?} {how}")).or_default() += 1;
        }
    }
    println!("ATTACK moments mixed (state.bin, state.journal, branches.bin), {errors} reads failed on a branch that an old branches.bin lacks: {ends:?}");
    assert!(!ends.keys().any(|end| end.contains("FAILED")));
}

#[test]
fn an_index_that_is_damaged_or_out_of_date() {
    let mut ends = std::collections::BTreeMap::<String, usize>::new();
    let mut outcome = Outcome::default();
    for seed in 700..708 {
        let dir = tempfile::TempDir::new().unwrap();
        let mut dice = Dice(seed);
        let (names, written) = named_store(dir.path(), &mut dice, 300);
        let bodies_end = fs::metadata(names.join("records.log")).unwrap().len() as usize;
        let before = dir.path().join("before");
        copy_all(&names, &before);
        {
            // A closing store saves its index once that covers 1 MiB of the log.
            let store = open(&names);
            for _ in 0..4 {
                let text: String = (0..20_000).map(|_| format!("{:016x}", dice.next())).collect();
                store.append(RecordInput::raw("message", text.into_bytes())).unwrap();
            }
        }
        let index = ["records.idx", "records.rows"];
        let sizes = index.map(|file| fs::metadata(names.join(file)).map_or(0, |file| file.len()));
        assert!(sizes.iter().all(|size| *size > 0), "the premise: a saved index, {sizes:?}");
        for n in 0..40 {
            let hurt = dir.path().join(format!("hurt {n}"));
            copy_all(&names, &hurt);
            let file = index[dice.below(2)];
            let kind = ["a byte of the index", "the index cut", "the index of an older log", "a byte of the log under the index"][n % 4];
            let what = format!("seed {seed}, case {n}, {kind}, {file}");
            let mut left: Vec<Written> = written
                .iter()
                .map(|body| Written { branch: body.branch, state: body.state, record: body.record, sequence: body.sequence, value: body.value.clone() })
                .collect();
            match kind {
                "a byte of the index" | "the index cut" => {
                    let mut bytes = fs::read(hurt.join(file)).unwrap();
                    let at = dice.below(bytes.len());
                    if n % 4 == 0 { bytes[at] ^= 1 + dice.below(255) as u8 } else { bytes.truncate(at) }
                    fs::write(hurt.join(file), bytes).unwrap();
                }
                "the index of an older log" => {
                    // The log loses its end and grows past it again, with or without the index beside it.
                    let log = fs::read(hurt.join("records.log")).unwrap();
                    let at = bodies_end + dice.below(log.len() - bodies_end);
                    fs::write(hurt.join("records.log"), &log[..at]).unwrap();
                    // The state files are those from before that end was written.
                    drop(fs::remove_file(hurt.join("state.journal")));
                    for file in ["state.bin", "branches.bin"] {
                        fs::copy(before.join(file), hurt.join(file)).unwrap();
                    }
                    if dice.below(2) == 0 {
                        index.iter().for_each(|file| drop(fs::remove_file(hurt.join(file))));
                    }
                    let store = try_open(&hurt).unwrap_or_else(|why| panic!("{what}: {why}"));
                    write_on(&store, &mut dice, &mut left, 4);
                    while fs::metadata(hurt.join("records.log")).unwrap().len() < log.len() as u64 + 50_000 {
                        let text: String = (0..15_000).map(|_| format!("{:016x}", dice.next())).collect();
                        store.append(RecordInput::raw("message", text.into_bytes())).unwrap();
                        store.sync().unwrap();
                    }
                    write_on(&store, &mut dice, &mut left, 4);
                    drop(store);
                    all_right(&hurt, &left, &format!("{what}, with its own index"));
                    index.iter().for_each(|file| drop(fs::copy(names.join(file), hurt.join(file)).unwrap()));
                }
                _ => {
                    let mut bytes = fs::read(hurt.join("records.log")).unwrap();
                    let at = dice.below(bodies_end);
                    bytes[at] ^= 1 + dice.below(255) as u8;
                    fs::write(hurt.join("records.log"), bytes).unwrap();
                    match try_open(&hurt) {
                        Ok(store) => {
                            let wrong = outcome.wrong;
                            read_all(&store, &left, &mut outcome);
                            *ends.entry(format!("{kind}: opened, {}", if outcome.wrong > wrong { "WRONG" } else { "right or an error" })).or_default() += 1;
                        }
                        Err(why) => {
                            assert!(why.starts_with("refused"), "{what}: {why}");
                            *ends.entry(format!("{kind}: refused")).or_default() += 1;
                        }
                    }
                    continue;
                }
            }
            let how = verdict(|| {
                all_right(&hurt, &left, &what);
                heads_right(&hurt, &left, &what);
            });
            *ends.entry(format!("{kind}: {how}")).or_default() += 1;
        }
    }
    println!("ATTACK index: {ends:?}; damage under it: {outcome:?}");
    assert!(outcome.wrong == 0 && outcome.panics.is_empty() && !ends.keys().any(|end| end.contains("FAILED")));
}

fn verdict(check: impl FnOnce()) -> String {
    match catch_unwind(AssertUnwindSafe(check)) {
        Ok(()) => "all right".into(),
        Err(panic) => {
            let text = panic.downcast_ref::<String>().cloned().unwrap_or_default();
            format!("FAILED {}", text.chars().take(300).collect::<String>())
        }
    }
}

/// Headers in a store whose bodies are patches that name records, and in one with a saved index.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn headers_under_patches_that_name_records() {
    let dir = tempfile::TempDir::new().unwrap();
    let (names, written) = named_store(dir.path(), &mut Dice(800), 200);
    let log = log_of(&names);
    let flags: Vec<u8> = flags_of(&log).into_iter().map(|at| log[at]).collect();
    println!("ATTACK new kind, patches that name records: flags {:?}", distinct(&flags));
    assert!(!crate::header::strict() || flags.iter().all(|flags| *flags == 1), "the premise: every record is sealed");
    drop(open(&names));
    crate::header::attack(&names, "patches that name records", &mut crate::header::Die(2), 100, usize::MAX, true, &|store, answers| {
        for body in &written {
            let read = catch_unwind(AssertUnwindSafe(|| store.get_state_at_record_on(body.branch, body.state, body.record)));
            let read = read.unwrap_or_else(|_| panic!("a panic while reading record {}", body.record.0));
            answers.insert(format!("value at record {}", body.record.0), read.map(|value| format!("{:08x}", crc32fast::hash(&value))).map_err(|error| error.to_string()));
        }
    });
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn headers_under_a_saved_index() {
    let dir = tempfile::TempDir::new().unwrap();
    let mut die = crate::header::Die(1);
    let path = dir.path().join("store");
    // Registered before the first record, so that every record is of the new kind.
    crate::header::history_after(&path, &mut die, 220, &|store| patches(store, "a body in patches"));
    let until = fs::metadata(path.join("records.log")).unwrap().len() as usize;
    {
        let store = open(&path);
        for _ in 0..4 {
            let text: String = (0..20_000).map(|_| format!("{:016x}", die.next())).collect();
            store.append(RecordInput::raw("message", text.into_bytes())).unwrap();
        }
    }
    assert!(fs::metadata(path.join("records.idx")).is_ok_and(|file| file.len() > 0), "the premise: a saved index");
    crate::header::attack(&path, "whole values, saved index", &mut die, 100, until, true, &|_, _| {});
}

/// Read times alone: a body after 200 patches, with the index in memory and after the store was closed and opened again.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn read_times() {
    let dir = tempfile::TempDir::new().unwrap();
    let written = long_chain(dir.path(), 200, 7, 2_000);
    for name in ["plain", "names"] {
        let path = dir.path().join(name);
        // Without its files, an open reads the log and keeps the index in memory.
        for file in ["records.idx", "records.rows"] {
            drop(fs::remove_file(path.join(file)));
        }
        for how in ["index in memory", "closed once and opened again"] {
            let store = open(&path);
            let index: Vec<u64> = ["records.idx", "records.rows"].iter().map(|file| fs::metadata(path.join(file)).map_or(0, |file| file.len())).collect();
            let time = |body: &Written| {
                let began = Instant::now();
                assert!(store.get_state_at_record("body", body.record).unwrap() == body.value);
                began.elapsed().as_secs_f64() * 1000.0
            };
            let very_first = time(&written[199]);
            let middle = |n: usize| {
                let mut times: Vec<f64> = (0..15).map(|_| time(&written[n])).collect();
                times.sort_by(f64::total_cmp);
                times[7]
            };
            println!(
                "ATTACK read times, {name}, {how} (index files {index:?} B): very first read {very_first:.1} ms; then after 1 patch {:.1}, 100 patches {:.1}, 199 patches {:.1} ms",
                middle(1), middle(100), middle(199)
            );
        }
    }
}

fn patches(store: &Store, id: &str) {
    store.register_state(StateRegistration { id: id.into(), strategy: StateStrategy::PatchFromLog, initial_value: None }).unwrap();
}

fn log_of(path: &Path) -> Vec<u8> {
    fs::read(path.join("records.log")).unwrap()
}

/// Where the records' flags are.
fn flags_of(bytes: &[u8]) -> Vec<usize> {
    crate::header::starts(bytes).into_iter().map(|start| start + 5).collect()
}

/// `turns` patches and messages on a store that has such a state.
fn patches_and_messages(store: &Store, die: &mut crate::header::Die, turns: usize) {
    let branch = store.current_branch().id;
    for n in 0..turns {
        let mut value = store.get_state_on(branch, "a body in patches").unwrap().unwrap_or_default();
        value.extend_from_slice(format!("{n} {:x} ", die.next()).repeat(9).as_bytes());
        match n % 3 {
            1 => drop(store.append(RecordInput::raw("message", value[..40].to_vec())).unwrap()),
            _ => drop(store.update_state_on(branch, "a body in patches", StateOperation::Set(value)).unwrap()),
        }
    }
}

/// The first record of the new kind, right behind old ones: the open can't know there yet that the new kind has begun.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn headers_where_the_new_kind_begins() {
    let dir = tempfile::TempDir::new().unwrap();
    let mut die = crate::header::Die(3);
    let at = |name: &str| dir.path().join(name);
    const NO_DIFFERENCE: &str = "0 answers are errors, silently different: {}";
    const ALL_AS_BEFORE: &str = "opened, all as before the damage";
    crate::header::history(&at("old"), &mut die, 60);
    copy_all(&at("old"), &at("mixed"));
    let store = open(&at("mixed"));
    patches(&store, "a body in patches");
    store.sync().unwrap();
    copy_all(&at("mixed"), &at("before the first"));
    patches_and_messages(&store, &mut die, 1);
    let log_with_one = log_of(&at("mixed"));
    patches_and_messages(&store, &mut die, 45);
    drop(store);

    let log = log_of(&at("mixed"));
    let flags = flags_of(&log);
    let old = flags_of(&log_of(&at("old"))).len();
    let kinds: Vec<u8> = flags.iter().map(|at| log[*at]).collect();
    println!("ATTACK new kind: {} records, the first {old} written before the patches; flags then {:?}, from there {:?}", kinds.len(), distinct(&kinds[..old]), distinct(&kinds[old..]));
    if kinds[old] == kinds[old - 1] {
        assert!(!crate::header::strict(), "no record of a new kind");
        println!("ATTACK new kind: this version has none");
        return;
    }
    assert_eq!(flags_of(&log_with_one).len(), old + 1);
    use crate::header::{attack_records, Expect};
    let covered = || Expect { covered: true, at_open: true };
    attack_records(&at("mixed"), "the first new record", &mut die, 60, old..old + 1, covered(), &|_, _| {});
    attack_records(&at("mixed"), "later new records", &mut die, 60, old + 1..kinds.len() - 1, covered(), &|_, _| {});
    attack_records(&at("mixed"), "the last old record", &mut die, 60, old - 1..old, Expect { covered: false, at_open: true }, &|_, _| {});
    attack_records(&at("mixed"), "other old records", &mut die, 60, 5..old - 1, Expect { covered: false, at_open: true }, &|_, _| {});

    // `log`, with the state files of `from`: refused, or what it answers otherwise than `good`.
    let opened = |from: &Path, log: &[u8], good: &Path| -> String {
        let case = tempfile::TempDir::new().unwrap();
        let hurt = case.path().join("store");
        copy_all(from, &hurt);
        fs::write(hurt.join("records.log"), log).unwrap();
        match catch_unwind(AssertUnwindSafe(|| Store::open_or_create(StoreConfig { path: hurt.clone(), blob_cache_size: 10, create_if_missing: true }).map(|store| {
            let cut = store.recovery().is_some_and(|report| report.dropped_bytes > 0);
            let mut different = crate::header::compare(good, &store);
            drop(store);
            // Now the state files, and an index if there is one, were saved with the damage in the log.
            let store = match Store::open_or_create(StoreConfig { path: hurt.clone(), blob_cache_size: 10, create_if_missing: true }) {
                Ok(store) => store,
                Err(error) => return format!("opened once, then refused: {error}"),
            };
            let again = crate::header::compare(good, &store);
            if again != different {
                different = format!("{different}; opened again: {again}");
            }
            // The old stores have no such state, and where the damage shows, the state may give an error.
            let has_patches = !from.file_name().unwrap().to_string_lossy().starts_with("old");
            if has_patches && (cut || different == NO_DIFFERENCE) {
                let branch = store.current_branch().id;
                patches_and_messages(&store, &mut crate::header::Die(9), 4);
                let value = store.get_state_on(branch, "a body in patches").unwrap();
                drop(store);
                assert_eq!(open(&hurt).get_state_on(branch, "a body in patches").unwrap(), value, "written afterwards");
            }
            match (cut, different.as_str()) {
                (false, NO_DIFFERENCE) => ALL_AS_BEFORE.into(),
                (true, _) => format!("opened, says that it cut, against the undamaged one: {different}"),
                (false, _) => format!("opened, says nothing, against the undamaged one: {different}"),
            }
        }))) {
            Err(_) => "PANIC".into(),
            Ok(Err(error)) => format!("refused: {}", error.to_string().chars().filter(|c| !c.is_ascii_digit()).take(90).collect::<String>()),
            Ok(Ok(text)) => text,
        }
    };
    let count = |what: &str, outcomes: Vec<String>| {
        let mut found = BTreeMap::<String, usize>::new();
        outcomes.into_iter().for_each(|outcome| *found.entry(outcome).or_default() += 1);
        println!("ATTACK new kind, {what}: {found:?}");
        assert!(!found.contains_key("PANIC"), "{what}");
        found
    };
    let mut broken: Vec<String> = Vec::new();
    let with_flags = |log: &[u8], n: usize, value: u8| {
        let mut log = log.to_vec();
        let at = flags_of(&log)[n];
        log[at] = value;
        log
    };

    let strict = crate::header::strict();
    let all_values = |from: &str, n: usize| -> Vec<(u8, String)> {
        let good = at(from);
        let log = log_of(&good);
        (0..=255).map(|value| (value, opened(&good, &with_flags(&log, n, value), &good))).collect()
    };
    let texts = |outcomes: &[(u8, String)]| outcomes.iter().map(|(_, outcome)| outcome.clone()).collect::<Vec<_>>();

    // An old record without any content: in the middle, as the last one, and right before the first new one.
    copy_all(&at("old"), &at("old, an empty record"));
    drop(open(&at("old, an empty record")).append(RecordInput::raw("message", Vec::new())).unwrap());
    copy_all(&at("old, an empty record"), &at("old, an empty record and one more"));
    drop(open(&at("old, an empty record and one more")).append(RecordInput::raw("message", b"more".to_vec())).unwrap());
    copy_all(&at("old, an empty record"), &at("mixed after an empty record"));
    let store = open(&at("mixed after an empty record"));
    patches(&store, "a body in patches");
    patches_and_messages(&store, &mut die, 12);
    drop(store);
    // The same as `mixed` with an index on disk, so that an open doesn't read the old records.
    copy_all(&at("mixed"), &at("mixed, saved index"));
    let store = open(&at("mixed, saved index"));
    for _ in 0..4 {
        let text: String = (0..20_000).map(|_| format!("{:016x}", die.next())).collect();
        store.append(RecordInput::raw("message", text.into_bytes())).unwrap();
    }
    drop(store);
    assert!(fs::metadata(at("mixed, saved index").join("records.idx")).is_ok_and(|file| file.len() > 0), "the premise: a saved index");

    // 0.8.1 ignores the flags byte, so whatever an old record holds there, the store opens and reads as before.
    for (from, n, what) in [
        ("old", old / 2, "a middle record"),
        ("old", old - 1, "the last record"),
        ("mixed", old / 2, "a middle old record"),
        ("mixed", old - 1, "the last old record"),
        ("old, an empty record and one more", old, "the empty record"),
        ("mixed after an empty record", old, "the empty record, the last old one"),
        ("mixed, saved index", old / 2, "a middle old record"),
        ("mixed, saved index", old - 1, "the last old record"),
    ] {
        let outcomes = all_values(from, n);
        count(&format!("{from}: any flags in {what}"), texts(&outcomes));
        let wrong: Vec<u8> = outcomes.iter().filter(|(_, outcome)| outcome != ALL_AS_BEFORE).map(|(value, _)| *value).collect();
        println!("ATTACK new kind, {from}: any flags in {what}: not as before with {wrong:?}");
        if strict && !wrong.is_empty() {
            broken.push(format!("{from}: flags {wrong:?} in {what} change what an old record reads as"));
        }
    }
    // The exception: at the very end of an old log, flags 1 and no content look like the front of a first new record after a power cut.
    let outcomes = all_values("old, an empty record", old);
    count("old, an empty record: any flags in it, the last one", texts(&outcomes));
    if strict {
        for (value, outcome) in &outcomes {
            let right = if *value == kinds[old] { outcome.starts_with("opened, says that it cut") } else { outcome == ALL_AS_BEFORE };
            if !right {
                broken.push(format!("an empty raw record at the end of an old log, flags {value}: {outcome}"));
            }
        }
    }
    // Beside the store that never had that record.
    let (good, empty) = (at("old"), at("old, an empty record"));
    let cut = opened(&empty, &with_flags(&log_of(&empty), old, kinds[old]), &good);
    println!("ATTACK new kind, old, an empty record with flags {} cut off, beside the store without it: {cut}", kinds[old]);
    if strict && !(cut.starts_with("opened, says that it cut") && cut.ends_with(NO_DIFFERENCE)) {
        broken.push(format!("cutting off an empty record changes others: {cut}"));
    }
    // From the first new record on it's the other way round.
    for (from, n, what) in [("mixed", old, "the first new record"), ("mixed", old + 9, "a later new record"), ("mixed, saved index", old, "the first new record"), ("mixed, saved index", old + 9, "a later new record")] {
        let outcomes: Vec<_> = all_values(from, n).into_iter().filter(|(value, _)| *value != kinds[old]).collect();
        count(&format!("{from}: any other flags in {what}"), texts(&outcomes));
        // Beneath a saved index only a read shows it.
        let noticed = |outcome: &str| outcome.starts_with("refused") || (from.ends_with("saved index") && outcome.contains("answers are errors, silently different: {}") && !outcome.contains(NO_DIFFERENCE));
        let wrong: Vec<u8> = outcomes.iter().filter(|(_, outcome)| !noticed(outcome)).map(|(value, _)| *value).collect();
        if strict && !wrong.is_empty() {
            broken.push(format!("{from}: flags {wrong:?} in {what} aren't noticed"));
        }
    }

    // Two bytes: the first new record says that it is an old one, and another part of its header is damaged too.
    let two = count("the first new record without its bit, and one more byte", (0..200).map(|_| {
        let mut hurt = with_flags(&log, old, kinds[old - 1]);
        let start = flags[old] - 5;
        hurt[start + 6 + die.below(32)] ^= 1 + die.below(255) as u8;
        opened(&at("mixed"), &hurt, &at("mixed"))
    }).collect());

    // The crash: the first new record is the log's last, and the state files are from before it.
    let (before, start) = (at("before the first"), flags[old] - 5);
    let torn = count("the first new record is the last, cut anywhere", (start..log_with_one.len()).map(|end| opened(&before, &log_with_one[..end], &before)).collect());
    let hurt = count("the first new record is the last, one byte damaged", (start..log_with_one.len()).map(|at| {
        let mut log = log_with_one.clone();
        log[at] ^= 1 + die.below(255) as u8;
        opened(&before, &log, &before)
    }).collect());
    let whole = count("the first new record is the last, undamaged", vec![opened(&before, &log_with_one, &before)]);
    assert!(torn.keys().chain(whole.keys()).all(|outcome| outcome.starts_with("opened")), "a crash that keeps the store shut");
    if strict {
        // What was there before the crash reads as before.
        if !torn.keys().chain(hurt.keys()).all(|outcome| outcome == ALL_AS_BEFORE || outcome.ends_with(NO_DIFFERENCE)) {
            broken.push("a cut first new record changes what was there before it".into());
        }
        if torn.get(ALL_AS_BEFORE) != Some(&1) {
            broken.push("a cut first new record goes without a word".into());
        }
        if !hurt.keys().all(|outcome| outcome.starts_with("opened, says that it cut")) {
            broken.push("damage in a first new record at the end of the log isn't cut off and reported".into());
        }
        if !two.keys().all(|outcome| outcome.starts_with("refused")) {
            broken.push("a first new record that looks old, with one more byte damaged, isn't refused".into());
        }
    }
    assert!(broken.is_empty(), "{broken:#?}");
}

fn distinct(values: &[u8]) -> BTreeSet<u8> {
    values.iter().copied().collect()
}

/// A store that has patches, and so perhaps a `state.journal`: the tool has to leave it alone.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn header_tool_on_patches() {
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("store");
    crate::header::history_after(&path, &mut crate::header::Die(4), 200, &|store| patches(store, "a body in patches"));
    let store = open(&path);
    patches_and_messages(&store, &mut crate::header::Die(5), 60);
    drop(store);
    let files = || -> BTreeMap<String, Vec<u8>> {
        let entries = fs::read_dir(&path).unwrap().map(|entry| entry.unwrap()).filter(|entry| entry.path().is_file());
        entries.map(|entry| (entry.file_name().to_string_lossy().into_owned(), fs::read(entry.path()).unwrap())).collect()
    };
    let before = files();
    let tool = concat!(env!("CARGO_MANIFEST_DIR"), "/tools/compact-set-states.py");
    let ran = std::process::Command::new("python3").arg(tool).arg(&path).args(["--state", "body", "--apply"]).output().unwrap();
    let said = String::from_utf8_lossy(&ran.stdout).lines().last().unwrap_or("").to_string();
    println!("ATTACK tool, a store with patches, files {:?}: ended with {:?}, files unchanged: {}, said: {said}", before.keys(), ran.status.code(), files() == before);
    assert!(!ran.status.success() && files() == before, "the tool changed a store that it can't read");
}

/// A process that starts another program lends it its open files until that one runs, a store's lock among them. So a store that
/// was closed just then can still be locked for a moment.
#[test]
fn lock_held_while_another_program_starts() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("store");
    drop(open(&path));
    let config = || StoreConfig { path: path.clone(), blob_cache_size: 10, create_if_missing: false };
    for starting in [false, true] {
        let done = AtomicBool::new(false);
        let began = Instant::now();
        let (mut opens, mut locked, mut longest) = (0, 0, 0.0f64);
        std::thread::scope(|scope| {
            for _ in 0..if starting { 2 } else { 0 } {
                scope.spawn(|| {
                    while !done.load(Ordering::SeqCst) && began.elapsed().as_secs() < 60 {
                        drop(std::process::Command::new("true").output());
                    }
                });
            }
            while opens < 3_000 && began.elapsed().as_secs() < 50 {
                opens += 1;
                let refused = Instant::now();
                let mut first = true;
                loop {
                    match Store::open_or_create(config()) {
                        Ok(store) => break drop(store),
                        Err(crate::StoreError::Locked) if refused.elapsed().as_secs() < 5 => {
                            locked += usize::from(std::mem::take(&mut first));
                            longest = longest.max(refused.elapsed().as_secs_f64());
                        }
                        Err(error) => panic!("{error}"),
                    }
                }
            }
            done.store(true, Ordering::SeqCst);
        });
        println!("ATTACK lock: {opens} opens, each right after a close, other programs starting meanwhile: {starting}; {locked} refused as locked, for at most {:.1} ms", longest * 1e3);
    }
}
