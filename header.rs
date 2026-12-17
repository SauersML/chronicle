//! Throwaway: what one damaged byte in a record's header does, on made-up data. It uses only what 0.8.1 has too, so both can be asked the same.
use crate::types::*;
use crate::{Store, StoreConfig};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::ops::Range;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;

pub(crate) struct Die(pub u64);

impl Die {
    pub(crate) fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    pub(crate) fn below(&mut self, n: usize) -> usize {
        (self.next() % n.max(1) as u64) as usize
    }
}

fn number(bytes: &[u8]) -> usize {
    bytes.iter().rev().fold(0, |n, byte| n << 8 | *byte as usize)
}

/// The parts of the record at `start`, in order.
pub(crate) fn fields(bytes: &[u8], start: usize) -> Vec<(&'static str, Range<usize>)> {
    let encoding = start + 40 + number(&bytes[start + 38..start + 40]);
    let payload = encoding + 5;
    let links = payload + number(&bytes[encoding + 1..payload]);
    let linked = links + 2 + 8 * number(&bytes[links..links + 2]);
    let checksum = linked + 2 + 8 * number(&bytes[linked..linked + 2]);
    vec![
        ("magic", start..start + 4),
        ("version", start + 4..start + 5),
        ("flags", start + 5..start + 6),
        ("ID", start + 6..start + 14),
        ("sequence", start + 14..start + 22),
        ("branch", start + 22..start + 30),
        ("time", start + 30..start + 38),
        ("type length", start + 38..start + 40),
        ("type", start + 40..encoding),
        ("encoding", encoding..encoding + 1),
        ("payload length", encoding + 1..payload),
        ("payload", payload..links),
        ("links", links..checksum),
        ("checksum", checksum..checksum + 4),
    ]
}

/// Where each record of an undamaged log starts.
pub(crate) fn starts(bytes: &[u8]) -> Vec<usize> {
    let mut starts = Vec::new();
    let mut at = 0;
    while at < bytes.len() {
        starts.push(at);
        at = fields(bytes, at).last().unwrap().1.end;
    }
    starts
}

/// Which record a place is in, counted from 0, and which part of it.
pub(crate) fn part_at(bytes: &[u8], at: usize) -> (usize, usize, &'static str) {
    let starts = starts(bytes);
    let n = starts.partition_point(|start| *start <= at) - 1;
    let part = fields(bytes, starts[n]).into_iter().find(|(_, range)| range.contains(&at)).unwrap().0;
    (n, starts.len(), part)
}

pub(crate) fn copy_all(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().map(|entry| entry.unwrap()) {
        let to = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_all(&entry.path(), &to);
        } else {
            fs::copy(entry.path(), to).unwrap();
        }
    }
}

fn open(path: &Path) -> crate::Result<Store> {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true })
}

/// Messages that name each other, a list, two states written whole, three branches. Closed as a host closes a store.
pub(crate) fn history(path: &Path, die: &mut Die, turns: usize) {
    history_after(path, die, turns, &|_| {});
}

/// With something done to the store before its first record.
pub(crate) fn history_after(path: &Path, die: &mut Die, turns: usize, first: &dyn Fn(&Store)) {
    let store = open(path).unwrap();
    first(&store);
    let list = StateStrategy::AppendLog { delta_snapshot_every: 5, full_snapshot_every: 4 };
    for (id, strategy) in [("body", StateStrategy::Snapshot), ("list", list), ("table", StateStrategy::Snapshot)] {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    }
    let mut branches = vec![store.current_branch()];
    let mut ids: Vec<RecordId> = Vec::new();
    for n in 0..turns {
        let branch = branches[die.below(branches.len())].clone();
        let text = format!("\"{n} {:x} {:x}\"", die.next(), die.next());
        match die.below(8) {
            0..=2 => {
                let len = store.get_state_len_on(branch.id, "list").unwrap().unwrap_or(0);
                let operation = match die.below(3) {
                    0 if len > 0 => StateOperation::Edit { index: die.below(len), new_value: text.into_bytes() },
                    _ => StateOperation::Append(text.into_bytes()),
                };
                ids.push(store.update_state_on(branch.id, "list", operation).unwrap().id);
            }
            3 | 4 => {
                let mut input = match die.below(2) {
                    0 => RecordInput::raw("message", text.into_bytes()),
                    _ => RecordInput::json("note", &text).unwrap(),
                };
                if ids.len() > 5 {
                    input.caused_by = vec![ids[ids.len() - 1 - die.below(5)]];
                    input.linked_to = (0..die.below(3)).map(|_| ids[die.below(ids.len())]).collect();
                }
                ids.push(store.append_on(branch.id, input).unwrap().id);
            }
            5 if n > 30 && branches.len() < 3 => branches.push(store.create_branch(&format!("branch {n}"), Some(&branch.name)).unwrap()),
            _ => {
                let state = ["body", "table"][die.below(2)];
                ids.push(store.update_state_on(branch.id, state, StateOperation::Set(text.repeat(3).into_bytes())).unwrap().id);
            }
        }
    }
    store.sync().unwrap();
}

/// What a store answers, by question. An error is an answer that says so.
pub(crate) type Answers = BTreeMap<String, Result<String, String>>;

/// 0.8.1 gives lists of IDs as they are, the new index gives them or an error.
trait Ids {
    fn ids(self) -> Result<String, String>;
}

impl Ids for Vec<RecordId> {
    fn ids(self) -> Result<String, String> {
        Ok(self.iter().map(|id| format!("{} ", id.0)).collect())
    }
}

impl Ids for crate::Result<Vec<RecordId>> {
    fn ids(self) -> Result<String, String> {
        self.map_err(|error| error.to_string()).and_then(Ids::ids)
    }
}

const PARTS: [&str; 8] = ["branch", "sequence", "time", "type", "encoding", "payload", "causes", "links"];

fn describe(record: &Record) -> String {
    format!(
        "{}|{}|{}|{:?}|{:?}|{:08x}|{:?}|{:?}",
        record.branch.0,
        record.sequence.0,
        record.timestamp.0,
        record.record_type,
        record.encoding,
        crc32fast::hash(&record.payload),
        record.caused_by,
        record.linked_to
    )
}

fn value(read: crate::Result<Option<Vec<u8>>>) -> Result<String, String> {
    read.map(|value| value.map_or("none".into(), |value| format!("{:08x}", crc32fast::hash(&value)))).map_err(|error| error.to_string())
}

struct Questions {
    ids: Vec<RecordId>,
    types: BTreeSet<String>,
    branches: BTreeSet<u64>,
    moments: Vec<(BranchId, String, Sequence)>,
}

/// All that the store `opened` with the log `bytes` can be asked.
fn questions(opened: &Store, bytes: &[u8]) -> Questions {
    let mut asked = Questions { ids: Vec::new(), types: BTreeSet::new(), branches: BTreeSet::new(), moments: Vec::new() };
    for start in starts(bytes) {
        let id = RecordId(number(&bytes[start + 6..start + 14]) as u64);
        let record = opened.get_record(id).unwrap().unwrap();
        asked.ids.push(id);
        asked.types.insert(record.record_type.clone());
        asked.branches.insert(record.branch.0);
        if record.record_type == "state_update" {
            asked.moments.push((record.branch, StateUpdateRecord::decode(&record).unwrap().state_id, record.sequence));
        }
    }
    asked
}

/// What the store `hurt` answers in another way than the undamaged one at `good`.
#[allow(dead_code)]
pub(crate) fn compare(good: &Path, hurt: &Store) -> String {
    let opened = open(good).unwrap();
    let asked = questions(&opened, &fs::read(good.join("records.log")).unwrap());
    let (silent, errors) = differences(&ask(&opened, &asked, &|_, _| {}), &ask(hurt, &asked, &|_, _| {}));
    format!("{errors} answers are errors, silently different: {silent:?}")
}

fn ask(store: &Store, asked: &Questions, extra: &dyn Fn(&Store, &mut Answers)) -> Answers {
    let mut answers = Answers::new();
    for id in &asked.ids {
        let record = store.get_record(*id).map(|record| record.map_or("none".into(), |record| describe(&record)));
        answers.insert(format!("record {}", id.0), record.map_err(|error| error.to_string()));
        answers.insert(format!("links effects of {}", id.0), store.get_effects(*id).ids());
        answers.insert(format!("links to {}", id.0), store.get_links_to(*id).ids());
    }
    for kind in &asked.types {
        answers.insert(format!("type {kind}"), store.get_records_by_type(kind).ids());
    }
    for branch in &asked.branches {
        let records = store.query_range_on(BranchId(*branch), None, None, 100_000, false, None);
        let listed = records.map(|records| records.iter().map(|record| format!("{} ", record.id.0)).collect());
        answers.insert(format!("branch {branch}"), listed.map_err(|error| error.to_string()));
    }
    for (branch, state, sequence) in &asked.moments {
        answers.insert(format!("now {} {state}", branch.0), value(store.get_state_on(*branch, state)));
        answers.insert(format!("at {} {state} {}", branch.0, sequence.0), value(store.get_state_at_on(*branch, state, *sequence)));
    }
    extra(store, &mut answers);
    answers
}

/// How the answers differ without an error, and how many are errors.
fn differences(good: &Answers, now: &Answers) -> (BTreeSet<String>, usize) {
    let mut silent = BTreeSet::new();
    let mut errors = 0;
    for (question, was) in good {
        let (Ok(was), is) = (was, &now[question]) else { continue };
        let is = match is {
            Err(_) => {
                errors += 1;
                continue;
            }
            Ok(is) if is == was => continue,
            Ok(is) => is,
        };
        let sorted = |ids: &str| ids.split(' ').map(String::from).collect::<BTreeSet<_>>();
        let gone = is == "none";
        let label = match question.split(' ').next().unwrap() {
            "record" if gone => "a record isn't found by its ID",
            "record" => {
                for (part, (a, b)) in PARTS.iter().zip(was.split('|').zip(is.split('|'))) {
                    if a != b {
                        silent.insert(format!("a record has another {part}"));
                    }
                }
                continue;
            }
            "links" => "a list of links differs",
            "type" => "a type's list differs",
            "branch" if sorted(was) == sorted(is) => "a branch's records come in another order",
            "branch" => "a branch's list of records differs",
            _ if gone => "a state has no value where it had one",
            _ => "a state has a wrong value",
        };
        silent.insert(label.into());
    }
    (silent, errors)
}

#[derive(Default)]
struct Tally {
    refused: usize,
    right: usize,
    says_so: usize,
    silent: usize,
    /// How many of the silently different ones gave an error to another question.
    silent_with_errors: usize,
    panics: usize,
    how: BTreeMap<String, usize>,
}

/// One damaged byte in one part of a record in the middle of the log, `each` times for every part. Records from `until` on stay out of it.
pub(crate) fn attack(store: &Path, what: &str, die: &mut Die, each: usize, until: usize, covered: bool, extra: &dyn Fn(&Store, &mut Answers)) {
    let starts = starts(&fs::read(store.join("records.log")).unwrap());
    let middle = 10..starts.partition_point(|start| *start < until) - 10;
    attack_records(store, what, die, each, middle, Expect { covered, at_open: until == usize::MAX }, extra);
}

pub(crate) struct Expect {
    /// The checksum of these records covers all of them, in a version that has such a format.
    pub(crate) covered: bool,
    /// The open reads these records, so it's the open that has to refuse.
    pub(crate) at_open: bool,
}

/// Whether this run is of a version whose new records have a checksum over all of them.
pub(crate) fn strict() -> bool {
    std::env::var("CHECKSUM_COVERS_ALL").is_ok_and(|on| on == "1")
}

/// The same for some records only, counted from 0.
pub(crate) fn attack_records(store: &Path, what: &str, die: &mut Die, each: usize, middle: Range<usize>, expect: Expect, extra: &dyn Fn(&Store, &mut Answers)) {
    let bytes = fs::read(store.join("records.log")).unwrap();
    let starts = starts(&bytes);
    let dir = tempfile::TempDir::new().unwrap();
    let good = dir.path().join("good");
    copy_all(store, &good);
    let opened = open(&good).unwrap();
    let asked = questions(&opened, &bytes);
    let answers = ask(&opened, &asked, extra);
    drop(opened);
    let failed = answers.values().filter(|answer| answer.is_err()).count();
    println!("ATTACK header, {what}: {} records, {} bytes, {} questions, {failed} of them an error before any damage", starts.len(), bytes.len(), answers.len());
    let mut missed = Vec::new();
    for part in 0..fields(&bytes, 0).len() {
        let mut tally = Tally::default();
        let name = fields(&bytes, 0)[part].0;
        let mut done = 0;
        if middle.clone().all(|n| fields(&bytes, starts[n]).swap_remove(part).1.is_empty()) {
            continue;
        }
        while done < each {
            let range = fields(&bytes, starts[middle.start + die.below(middle.len())]).swap_remove(part).1;
            if range.is_empty() {
                continue;
            }
            done += 1;
            let case = tempfile::TempDir::new().unwrap();
            let hurt = case.path().join("store");
            copy_all(store, &hurt);
            let mut bytes = bytes.clone();
            bytes[range.start + die.below(range.len())] ^= 1 + die.below(255) as u8;
            fs::write(hurt.join("records.log"), &bytes).unwrap();
            match catch_unwind(AssertUnwindSafe(|| open(&hurt).map(|store| ask(&store, &asked, extra)))) {
                Err(_) => tally.panics += 1,
                Ok(Err(_)) => tally.refused += 1,
                Ok(Ok(now)) => {
                    let (silent, errors) = differences(&answers, &now);
                    match (silent.is_empty(), errors) {
                        (true, 0) => tally.right += 1,
                        (true, _) => tally.says_so += 1,
                        (false, _) => {
                            tally.silent += 1;
                            tally.silent_with_errors += usize::from(errors > 0);
                        }
                    }
                    silent.into_iter().for_each(|label| *tally.how.entry(label).or_default() += 1);
                }
            }
        }
        println!(
            "ATTACK header, {what}, {part:02} {name}: refused {}, all right {}, only errors {}, silently different {} ({} of them with errors too), panics {} {:?}",
            tally.refused, tally.right, tally.says_so, tally.silent, tally.silent_with_errors, tally.panics, tally.how
        );
        // An open with a saved index doesn't read every record, so there an error will do.
        let noticed = if expect.at_open { tally.refused } else { tally.refused + tally.says_so };
        if expect.covered && strict() && noticed < each {
            missed.push(name);
        }
    }
    assert!(missed.is_empty(), "{what}: damage in {missed:?} isn't always noticed");
}

#[test]
#[cfg_attr(debug_assertions, ignore)]
fn whole_values() {
    let dir = tempfile::TempDir::new().unwrap();
    let mut die = Die(1);
    let store = dir.path().join("store");
    history(&store, &mut die, 220);
    // Such a store never uses the new format, so that earlier releases can go on reading it.
    attack(&store, "whole values", &mut die, 100, usize::MAX, false, &|_, _| {});
}

fn go_on(store: &Store, die: &mut Die, branches: &[BranchId], turns: usize) {
    for n in 0..turns {
        let branch = branches[die.below(branches.len())];
        let text = format!("\"on {n} {:x}\"", die.next()).into_bytes();
        match die.below(3) {
            0 => drop(store.append_on(branch, RecordInput::raw("message", text)).unwrap()),
            1 => drop(store.update_state_on(branch, "body", StateOperation::Set(text)).unwrap()),
            _ => drop(store.update_state_on(branch, "list", StateOperation::Append(text)).unwrap()),
        }
    }
}

/// chronicle's own `compact-set-states.py` takes old values out of the log and moves the records after them. It knows neither
/// `state.journal` nor the saved index.
#[test]
#[cfg_attr(debug_assertions, ignore)]
fn chronicles_own_tool() {
    let tool = |path: &Path, options: &[&str]| -> (bool, String) {
        let tool = concat!(env!("CARGO_MANIFEST_DIR"), "/tools/compact-set-states.py");
        let ran = std::process::Command::new("python3").arg(tool).arg(path).args(options).output().unwrap();
        let said = [ran.stdout, ran.stderr].concat();
        let last = String::from_utf8_lossy(&said).lines().last().unwrap_or("").chars().filter(|c| !c.is_ascii_digit()).take(160).collect();
        (ran.status.success(), last)
    };
    const RUN: [&str; 5] = ["--state", "body", "--state", "table", "--apply"];
    let log_len = |path: &Path| fs::metadata(path.join("records.log")).unwrap().len();
    // By branch and state: `list_branches` gives the branches in any order.
    let values = |store: &Store| -> BTreeMap<(u64, &'static str), Result<Option<Vec<u8>>, String>> {
        let mut found = BTreeMap::new();
        for branch in store.list_branches() {
            for state in ["body", "list", "table"] {
                found.insert((branch.id.0, state), store.get_state_on(branch.id, state).map_err(|error| error.to_string()));
            }
        }
        found
    };
    // Everything that the store answers, beside the same store without an index.
    let as_without_index = |path: &Path| -> String {
        let dir = tempfile::TempDir::new().unwrap();
        let plain = dir.path().join("plain");
        fs::create_dir_all(&plain).unwrap();
        for entry in fs::read_dir(path).unwrap().map(|entry| entry.unwrap()) {
            let name = entry.file_name().to_string_lossy().into_owned();
            match entry.path().is_dir() {
                true => copy_all(&entry.path(), &plain.join(&name)),
                false if name == "records.idx" || name == "records.rows" => {}
                false => drop(fs::copy(entry.path(), plain.join(&name)).unwrap()),
            }
        }
        match open(path) {
            Err(error) => format!("REFUSED: {error}"),
            Ok(store) => compare(&plain, &store),
        }
    };

    let mut outcomes = BTreeMap::<String, usize>::new();
    for seed in 0..20 {
        let dir = tempfile::TempDir::new().unwrap();
        let mut die = Die(900 + seed);
        for (kind, megabytes) in [("small", false), ("over 1 MiB", true)] {
            let path = dir.path().join(kind);
            history(&path, &mut die, 200);
            if megabytes {
                let store = open(&path).unwrap();
                for _ in 0..4 {
                    let text: String = (0..20_000).map(|_| format!("{:016x}", die.next())).collect();
                    store.append(RecordInput::raw("message", text.into_bytes())).unwrap();
                }
                go_on(&store, &mut die, &[store.current_branch().id], 20);
            }
            let index = if path.join("records.idx").exists() { "with an index" } else { "without an index" };
            let before = values(&open(&path).unwrap());
            let long = log_len(&path);
            let untouched = dir.path().join(format!("{kind}, untouched"));
            copy_all(&path, &untouched);
            assert_eq!(values(&open(&untouched).unwrap()), before, "the premise: two opens give the same values");
            assert!(before.values().all(|value| value.is_ok()) && before.values().filter(|value| matches!(value, Ok(Some(_)))).count() >= 3, "the premise: values to lose");

            // The tool knows its own files by their inodes, so going back needs stores of its own: at once, and after an open of the shorter log.
            let went_back = |name: &str, open_between: bool| -> String {
                let path = dir.path().join(format!("{kind}, {name}"));
                copy_all(&untouched, &path);
                let (ran, said) = tool(&path, &RUN);
                assert!(ran, "{said}");
                if open_between {
                    drop(open(&path).unwrap());
                }
                match tool(&path, &["--go-back"]) {
                    (false, said) => format!("no: {said}"),
                    (true, _) => match open(&path) {
                        Err(error) => format!("yes, then REFUSED: {error}"),
                        Ok(store) if values(&store) != before => "yes, OTHER VALUES".into(),
                        Ok(store) => format!("yes, {}", compare(&untouched, &store)),
                    },
                }
            };
            let (at_once, later) = (went_back("back", false), went_back("opened, then back", true));

            let (ran, said) = tool(&path, &RUN);
            let outcome = if !ran {
                format!("the tool ended with an error: {said}")
            } else {
                let shorter = log_len(&path) < long;
                let reads = as_without_index(&path);
                let after = match open(&path) {
                    Err(error) => format!("the next open REFUSED: {error}"),
                    Ok(store) => {
                        let same = values(&store) == before;
                        go_on(&store, &mut die, &[store.current_branch().id], 20);
                        let written = values(&store);
                        drop(store);
                        let kept = open(&path).is_ok_and(|store| values(&store) == written);
                        format!("values as before: {same}; written on and read again: {kept}")
                    }
                };
                format!("ran, log shorter: {shorter}; beside the same without an index: {reads}; {after}; back at once: {at_once}; back after an open: {later}")
            };
            *outcomes.entry(format!("{kind}, {index}: {outcome}")).or_default() += 1;
        }
    }
    for (outcome, stores) in &outcomes {
        println!("ATTACK tool, {stores} of 20 stores, {outcome}");
    }
    const RIGHT: &str = "ran, log shorter: true; beside the same without an index: 0 answers are errors, silently different: {}; \
                         values as before: true; written on and read again: true; \
                         back at once: yes, 0 answers are errors, silently different: {}; back after an open: ";
    assert_eq!(outcomes.values().sum::<usize>(), 40);
    assert!(outcomes.keys().all(|outcome| outcome.contains(RIGHT) && !outcome.contains("REFUSED") && !outcome.contains("OTHER VALUES")), "a store that the tool harms");
}
