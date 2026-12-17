//! A made-up store that has lived for a while, and what its reads give. It uses
//! only what release 0.8.1 has too, so both releases write and read the same.
//!
//! aged write DIR TURNS FORM       FORM: whole, as 0.8.1 writes, or once
//! aged more DIR TURNS FORM        go on writing on every branch, in this form
//! aged line DIR N                 one table, and N small changes to it
//! aged read DIR                   open, and read that table
//! aged values DIR N [STATE...]    a hash of N moments of every state, 0 for all
//! aged open DIR                   open, the newest messages, every state

use chronicle::{BranchId, RecordInput, Sequence, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Instant;

struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn text(&mut self, len: usize) -> String {
        let mut text = String::with_capacity(len + 16);
        while text.len() < len {
            text.push_str(&format!("{:016x}", self.next()));
        }
        text.truncate(len);
        text
    }
}

fn row(random: &mut Random, len: usize) -> String {
    let n = random.below(1_000_000);
    format!(r#"{{"id":"row-{n}","seen":{},"open":false,"text":"{}"}}"#, n * 3, random.text(len - 60))
}

fn json(rows: &[String]) -> Vec<u8> {
    format!("[{}]", rows.join(",")).into_bytes()
}

/// A table that its writer sets whole.
#[derive(Clone)]
struct Table {
    id: &'static str,
    rows: Vec<String>,
    row: usize,
    every: usize,
}

impl Table {
    fn new(random: &mut Random, id: &'static str, rows: usize, len: usize, every: usize) -> Self {
        Table { id, rows: (0..rows).map(|_| row(random, len)).collect(), row: len, every }
    }

    /// One change as its writer makes it. Returns the bytes that are new.
    fn change(&mut self, random: &mut Random) -> usize {
        let at = random.below(self.rows.len());
        match self.id {
            // The newest comes to the front.
            "recent" => {
                let row = self.rows.remove(at);
                self.rows.insert(0, row);
                8
            }
            "receipts" => {
                self.rows.remove(0);
                self.rows.push(row(random, self.row));
                self.rows[at] = self.rows[at].replace("false", "true");
                self.row + 4
            }
            _ => {
                self.rows[at] = row(random, self.row);
                self.row
            }
        }
    }
}

/// The new strategies by name: 0.8.1 has no such variants.
fn strategy(form: &str, new: &str, old: StateStrategy) -> StateStrategy {
    match form {
        "once" => serde_json::from_str(&format!("{new:?}")).unwrap(),
        _ => old,
    }
}

const SUMMARIES: StateStrategy = StateStrategy::AppendLog { delta_snapshot_every: 10, full_snapshot_every: 10 };

fn open(path: &Path) -> Store {
    Store::open_or_create(StoreConfig { path: path.into(), blob_cache_size: 10, create_if_missing: true }).unwrap()
}

/// What one branch holds.
#[derive(Clone)]
struct Side {
    branch: BranchId,
    tables: Vec<Table>,
    summaries: Vec<String>,
}

/// The bytes that read calls gave this process, by what it was doing.
#[derive(Default)]
struct Meter(BTreeMap<String, (u64, u64, u64, f64)>);

impl Meter {
    fn read() -> u64 {
        let io = std::fs::read_to_string("/proc/self/io").unwrap();
        io.lines().find_map(|line| line.strip_prefix("rchar: ")).unwrap().parse().unwrap()
    }

    /// `whole` is what the list held, for the share of it that was read.
    fn of<T>(&mut self, what: &str, whole: u64, act: impl FnOnce() -> T) -> T {
        let (before, began) = (Self::read(), Instant::now());
        let out = act();
        let (took, read) = (began.elapsed().as_secs_f64(), Self::read() - before);
        let sum = self.0.entry(what.to_string()).or_default();
        *sum = (sum.0 + 1, sum.1 + read, sum.2 + whole, sum.3 + took);
        out
    }

    fn say(&self) {
        // Asking costs a read of its own, about as long as the file.
        let own = std::fs::read_to_string("/proc/self/io").unwrap().len() as u64;
        for (what, (times, read, whole, took)) in &self.0 {
            let read = read.saturating_sub(times * own);
            println!("READ {what}: {times} times, {:.3} GB, {:.1} kB each, {took:.1} s, the list itself {:.3} GB",
                read as f64 / 1e9, read as f64 / 1e3 / *times as f64, *whole as f64 / 1e9);
        }
    }
}

fn write(path: &Path, turns: usize, form: &str) {
    let random = &mut Random(0x9E37_79B9_7F4A_7C15);
    let sync_every: usize = std::env::var("SYNC_EVERY").unwrap().parse().unwrap();
    let store = open(path);
    let mut meter = Meter::default();
    let mut by_state = BTreeMap::<&str, usize>::new();
    let mut fresh = |id: &'static str, bytes: usize| *by_state.entry(id).or_default() += bytes;
    let tables = vec![
        Table::new(random, "receipts", 400, 160, 1),
        Table::new(random, "resolutions", 8_000, 128, 25),
        Table::new(random, "framework", 700, 120, 3),
        Table::new(random, "binding", 100, 160, 1),
        Table::new(random, "recent", 150, 130, 5),
    ];
    let register = |id: &str, strategy: StateStrategy| {
        store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
    };
    for table in &tables {
        register(table.id, strategy(form, "Patch", StateStrategy::Snapshot));
        store.update_state(table.id, StateOperation::Set(json(&table.rows))).unwrap();
        fresh(table.id, json(&table.rows).len());
    }
    register("small", StateStrategy::Snapshot);
    register("messages", strategy(form, "List", StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 20 }));
    register("summaries", strategy(form, "List", SUMMARIES));
    let mut sides = vec![Side { branch: store.current_branch().id, tables, summaries: Vec::new() }];

    for n in 1..=turns {
        // Most of the life is on the main branch, some on each other one.
        let side = if n % 10 == 0 { n / 10 % sides.len() } else { 0 };
        let side = &mut sides[side];
        let message = row(random, 1_500);
        fresh("messages", message.len());
        { let whole: u64 = 0; meter.of("messages Append", whole, || store.update_state_on(side.branch, "messages", StateOperation::Append(message.into_bytes())).unwrap()); }
        { let whole: u64 = 0; meter.of("small Set", whole, || store.update_state_on(side.branch, "small", StateOperation::Set(format!("{{\"turn\":{n}}}").into_bytes())).unwrap()); }
        meter.of("note append", 0, || store.append(RecordInput::raw("note", format!("turn {n}").into_bytes())).unwrap());
        for table in side.tables.iter_mut().filter(|table| n % table.every == 0) {
            fresh(table.id, table.change(random));
            { let whole: u64 = 0; meter.of(table.id, whole, || store.update_state_on(side.branch, table.id, StateOperation::Set(json(&table.rows))).unwrap()); }
        }
        if n % 4 == 0 {
            let summary = row(random, 4_000);
            fresh("summaries", summary.len());
            side.summaries.push(summary.clone());
            { let whole: u64 = 0; meter.of("summaries Append", whole, || store.update_state_on(side.branch, "summaries", StateOperation::Append(summary.into_bytes())).unwrap()); }
        }
        if n % 200 == 0 && !side.summaries.is_empty() {
            let index = random.below(side.summaries.len());
            let summary = side.summaries[index].replace("false", "true");
            fresh("summaries", 4);
            side.summaries[index] = summary.clone();
            { let whole: u64 = side.summaries.iter().map(|one| one.len() as u64).sum(); meter.of("summaries Edit", whole, || store.update_state_on(side.branch, "summaries", StateOperation::Edit { index, new_value: summary.into_bytes() }).unwrap()); }
        }
        if n % 500 == 0 {
            // A writer that sets the list whole for one change.
            { let whole: u64 = side.summaries.iter().map(|one| one.len() as u64).sum(); meter.of("summaries Set", whole, || store.update_state_on(side.branch, "summaries", StateOperation::Set(json(&side.summaries))).unwrap()); }
        }
        if n == turns / 3 {
            let branch = store.create_branch("fork", None).unwrap().id;
            let main = sides[0].clone();
            sides.push(Side { branch, ..main });
        }
        if n == turns * 2 / 3 {
            // A branch from an earlier moment starts from what that one held.
            let main = store.current_branch();
            let at = Sequence(main.head.0 / 2);
            let branch = store.create_branch_at("earlier", &main.name, at).unwrap().id;
            let mut side = Side { branch, ..sides[0].clone() };
            for table in &mut side.tables {
                table.rows = rows(&store, branch, table.id);
            }
            side.summaries = rows(&store, branch, "summaries");
            sides.push(side);
        }
        if n % sync_every == 0 {
            meter.of("sync", 0, || store.sync().unwrap());
        }
    }
    meter.say();
    store.sync().unwrap();
    drop(store);
    let log = std::fs::metadata(path.join("records.log")).unwrap().len();
    let fresh: usize = by_state.values().sum();
    println!("write {turns} turns, {form}: log {log}, really new {fresh}, factor {:.2}", log as f64 / fresh as f64);
    println!("really new by state: {by_state:?}");
}

/// The rows of a table or list as the store holds them.
fn rows(store: &Store, branch: BranchId, id: &str) -> Vec<String> {
    let value = store.get_state_on(branch, id).unwrap().unwrap();
    let rows: Vec<Box<serde_json::value::RawValue>> = serde_json::from_slice(&value).unwrap();
    rows.iter().map(|row| row.get().to_string()).collect()
}

fn more(path: &Path, turns: usize, form: &str) {
    let random = &mut Random(0xA076_1D64_78BD_642F);
    let store = open(path);
    for id in ["receipts", "resolutions", "framework", "binding", "recent"] {
        store.update_state_strategy(id, strategy(form, "Patch", StateStrategy::Snapshot)).unwrap();
    }
    store.update_state_strategy("summaries", strategy(form, "List", SUMMARIES)).unwrap();
    let before = std::fs::metadata(path.join("records.log")).unwrap().len();
    let mut fresh = 0;
    for branch in branches(&store) {
        let mut tables: Vec<Table> = [("receipts", 160), ("framework", 120), ("binding", 160), ("recent", 130)]
            .map(|(id, row)| Table { id, rows: rows(&store, branch.id, id), row, every: 1 })
            .into();
        for _ in 0..turns {
            let message = row(random, 1_500);
            fresh += message.len();
            store.update_state_on(branch.id, "messages", StateOperation::Append(message.into_bytes())).unwrap();
            let summary = row(random, 4_000);
            fresh += summary.len();
            store.update_state_on(branch.id, "summaries", StateOperation::Append(summary.into_bytes())).unwrap();
            for table in &mut tables {
                fresh += table.change(random);
                store.update_state_on(branch.id, table.id, StateOperation::Set(json(&table.rows))).unwrap();
            }
        }
    }
    store.sync().unwrap();
    drop(store);
    let grew = std::fs::metadata(path.join("records.log")).unwrap().len() - before;
    println!("more, {form}: log grew {grew}, really new {fresh}, factor {:.2}", grew as f64 / fresh as f64);
}

fn branches(store: &Store) -> Vec<chronicle::Branch> {
    let mut branches = store.list_branches();
    branches.sort_by_key(|branch| branch.id.0);
    branches
}

const STATES: [&str; 8] = ["receipts", "resolutions", "framework", "binding", "recent", "small", "messages", "summaries"];

fn values(path: &Path, n: usize, ids: &[&str]) {
    let store = open(path);
    let random = &mut Random(0xD1B5_4A32_D192_ED03);
    let (mut all, mut count, mut slowest) = (Sha256::new(), 0, (0.0, "", 0));
    let began = Instant::now();
    for branch in branches(&store) {
        for &id in ids {
            let moments: Vec<u64> = match n {
                0 => (0..=branch.head.0).collect(),
                n => (0..n).map(|_| random.next() % (branch.head.0 + 1)).collect(),
            };
            for at in moments {
                let read = Instant::now();
                let value = store.get_state_at_on(branch.id, id, Sequence(at)).unwrap();
                let took = read.elapsed().as_secs_f64();
                if took > slowest.0 {
                    slowest = (took, id, at);
                }
                all.update(format!("{} {id} {at} {:?} ", branch.id.0, value.as_ref().map(Vec::len)));
                all.update(value.unwrap_or_default());
                count += 1;
            }
            all.update(store.get_state_on(branch.id, id).unwrap().unwrap_or_default());
            all.update(format!("{:?}", store.get_state_len_on(branch.id, id).unwrap()));
        }
    }
    println!("values {:x} of {count} moments", all.finalize());
    println!("values took {:.1} s, slowest {:.4} s ({} at {})", began.elapsed().as_secs_f64(), slowest.0, slowest.1, slowest.2);
}

fn time_open(path: &Path) {
    let began = Instant::now();
    let store = open(path);
    let opened = began.elapsed();
    let mut times = Vec::new();
    for id in STATES {
        let read = Instant::now();
        if id == "messages" {
            store.get_state_tail(id, 200).unwrap();
        } else {
            store.get_state(id).unwrap();
        }
        times.push(format!("{id} {:.1}", read.elapsed().as_secs_f64() * 1e3));
    }
    let memory = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let peak = memory.lines().find(|line| line.starts_with("VmHWM")).unwrap_or("").to_string();
    println!(
        "open {:.1} ms, all {:.1} ms, {peak}; ms each: {}",
        opened.as_secs_f64() * 1e3,
        began.elapsed().as_secs_f64() * 1e3,
        times.join(", ")
    );
}

/// One table with `n` small changes, and about 8 kB of other records between
/// two of them.
fn line(path: &Path, n: usize) {
    let random = &mut Random(0x2545_F491_4F6C_DD1D);
    let store = open(path);
    store.register_state(StateRegistration { id: "table".into(), strategy: StateStrategy::Snapshot, initial_value: None }).unwrap();
    let mut table = Table::new(random, "table", 1_500, 130, 1);
    for i in 0..=n {
        store.update_state("table", StateOperation::Set(json(&table.rows))).unwrap();
        if i < n {
            store.append(RecordInput::raw("note", random.text(8_000).into_bytes())).unwrap();
            table.change(random);
        }
    }
    store.sync().unwrap();
}

fn read(path: &Path) {
    let store = open(path);
    let began = Instant::now();
    let value = store.get_state("table").unwrap().unwrap();
    println!("read {} bytes in {:.1} ms, {:x}", value.len(), began.elapsed().as_secs_f64() * 1e3, Sha256::digest(&value));
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match args[..] {
        ["write", dir, turns, form] => write(dir.as_ref(), turns.parse().unwrap(), form),
        ["more", dir, turns, form] => more(dir.as_ref(), turns.parse().unwrap(), form),
        ["line", dir, n] => line(dir.as_ref(), n.parse().unwrap()),
        ["read", dir] => read(dir.as_ref()),
        ["values", dir, n] => values(dir.as_ref(), n.parse().unwrap(), &STATES),
        ["values", dir, n, ref ids @ ..] => values(dir.as_ref(), n.parse().unwrap(), ids),
        ["open", dir] => time_open(dir.as_ref()),
        _ => panic!("aged write DIR TURNS FORM | more DIR TURNS FORM | line DIR N | read DIR | values DIR N [STATE...] | open DIR"),
    }
}
