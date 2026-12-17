//! Made-up lists, written as an append log and as a list in places, then read
//! by a new process with the disk cache dropped.
//!
//!   cold_list write append_log|list ITEMS SIZE FILLER EDITS DIR
//!   cold_list tail|whole|open DIR
//!   cold_list raw THREADS COUNT SIZE DIR
//!   cold_list copies
//!   cold_list opening DIR

use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::fs::File;
use std::os::unix::fs::FileExt;
use std::path::Path;
use std::process::Command;
use std::time::Instant;

struct Dice(u64);

impl Dice {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn item(&mut self, size: usize) -> Vec<u8> {
        let mut text = String::from("{\"text\":\"");
        while text.len() + 2 < size {
            text += &format!("{:016x}", self.next());
        }
        text.truncate(size.max(11) - 2);
        (text + "\"}").into_bytes()
    }
}

fn config(dir: &str) -> StoreConfig {
    StoreConfig { path: dir.into(), blob_cache_size: 4, create_if_missing: true }
}

fn strategy(kind: &str) -> StateStrategy {
    match kind {
        "list" => StateStrategy::List,
        _ => StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 },
    }
}

fn mib(bytes: u64) -> f64 {
    bytes as f64 / (1 << 20) as f64
}

/// Drop what the system keeps of files in memory.
fn cold() {
    let how = if cfg!(target_os = "macos") { "purge" } else { "sync; echo 3 > /proc/sys/vm/drop_caches" };
    let done = Command::new("sudo").args(["sh", "-c", how]).status().unwrap();
    assert!(done.success());
}

fn peak() -> String {
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let line = status.lines().find(|line| line.starts_with("VmHWM")).unwrap_or("VmHWM: 0 kB");
    let kib: f64 = line.split_whitespace().nth(1).unwrap().parse().unwrap();
    format!("peak {:.0} MiB", kib / 1024.0)
}

fn log_len(dir: &str) -> u64 {
    std::fs::metadata(Path::new(dir).join("records.log")).unwrap().len()
}

fn write(kind: &str, items: usize, size: usize, filler: usize, edits: usize, dir: &str) {
    let mut dice = Dice(0x9E37_79B9_7F4A_7C15);
    let store = Store::create(config(dir)).unwrap();
    store
        .register_state(StateRegistration { id: "s".into(), strategy: strategy(kind), initial_value: None })
        .unwrap();
    let start = Instant::now();
    let (mut given, mut other) = (0, 0);
    for n in 0..items + edits {
        let new = dice.item(size);
        given += new.len() as u64;
        let operation = if n < items {
            StateOperation::Append(new)
        } else {
            StateOperation::Edit { index: dice.next() as usize % items, new_value: new }
        };
        store.update_state("s", operation).unwrap();
        // As the host does: each write is followed by a look at the item.
        store.get_state_item("s", n.min(items - 1)).unwrap();
        if filler > 0 {
            let bytes = dice.item(filler);
            other += bytes.len() as u64;
            store.append(RecordInput::raw("filler", bytes)).unwrap();
        }
    }
    store.sync().unwrap();
    let list = log_len(dir) - other;
    println!(
        "write {kind:10} {items} items of {size} B, {edits} edits: {:.0} MiB new, {:.0} MiB written for the list ({:.2}x), {:.1} s, {:?}",
        mib(given),
        mib(list),
        list as f64 / given as f64,
        start.elapsed().as_secs_f64(),
        store.get_compaction_stats("s").unwrap().ops_since_last_full_snapshot,
    );
}

fn read(what: &str, dir: &str) {
    cold();
    let start = Instant::now();
    let store = Store::open(config(dir)).unwrap();
    let opened = start.elapsed();
    let start = Instant::now();
    let len = match what {
        "tail" => store.get_state_tail("s", 200).unwrap().unwrap().len(),
        "whole" => store.get_state("s").unwrap().unwrap().len(),
        _ => 0,
    };
    let first = start.elapsed();
    let memory = peak();
    let start = Instant::now();
    match what {
        "tail" => drop(store.get_state_tail("s", 200).unwrap()),
        "whole" => drop(store.get_state("s").unwrap()),
        _ => {}
    }
    println!(
        "  {what:5} open {:.0} ms, first {:.0} ms, again {:.0} ms, {:.1} MiB, {memory}",
        opened.as_secs_f64() * 1e3,
        first.as_secs_f64() * 1e3,
        start.elapsed().as_secs_f64() * 1e3,
        mib(len as u64),
    );
}

/// The reads a host makes at its start, each kind on a store just opened with
/// the disk cache dropped.
fn opening(dir: &str) {
    let kinds: [(&str, fn(&Store, &mut Dice, usize)); 8] = [
        ("length", |store, _, _| drop(store.get_state_len("s").unwrap())),
        ("the newest 1,000", |store, _, len| drop(store.get_state_slice("s", len - 1000, 1000).unwrap())),
        ("the first 100", |store, _, _| drop(store.get_state_slice("s", 0, 100).unwrap())),
        ("100 times 25, denser to the end", |store, dice, len| {
            for _ in 0..100 {
                let back = (dice.next() % 1000).pow(2) as usize * (len - 25) / 1_000_000;
                store.get_state_slice("s", len - 25 - back, 25).unwrap();
            }
        }),
        ("25 single ones", |store, dice, len| {
            for _ in 0..25 {
                store.get_state_item("s", dice.next() as usize % len).unwrap();
            }
        }),
        ("400 single ones", |store, dice, len| {
            for _ in 0..400 {
                store.get_state_item("s", dice.next() as usize % len).unwrap();
            }
        }),
        ("the same 400 in one call", |store, dice, len| {
            let wanted: Vec<usize> = (0..400).map(|_| dice.next() as usize % len).collect();
            let found = store.get_state_items_by_ordinal("s", &wanted).unwrap();
            assert!(found.iter().all(Option::is_some));
        }),
        ("400 single ones, in order", |store, _, len| {
            for n in 0..400 {
                store.get_state_item("s", n * (len / 400)).unwrap();
            }
        }),
    ];
    for (what, call) in kinds {
        cold();
        let start = Instant::now();
        let store = Store::open(config(dir)).unwrap();
        let opened = start.elapsed();
        let len = store.get_state_len("s").unwrap().unwrap();
        let counted = start.elapsed() - opened;
        let start = Instant::now();
        store.get_state_item("s", len - 1).unwrap();
        let first = start.elapsed();
        let start = Instant::now();
        call(&store, &mut Dice(11), len);
        println!(
            "  {what}: open {:.0} ms, length {:.0} ms, first read {:.0} ms, then {:.0} ms",
            opened.as_secs_f64() * 1e3,
            counted.as_secs_f64() * 1e3,
            first.as_secs_f64() * 1e3,
            start.elapsed().as_secs_f64() * 1e3,
        );
    }
    println!("  opening: {}", peak());
}

/// `count` reads of `size` bytes all over the log, in its order, by `threads`.
fn raw(threads: usize, count: usize, size: usize, dir: &str) {
    cold();
    let file = File::open(Path::new(dir).join("records.log")).unwrap();
    let step = (log_len(dir) - size as u64) / count as u64;
    let start = Instant::now();
    std::thread::scope(|scope| {
        for t in 0..threads {
            let file = &file;
            scope.spawn(move || {
                let mut bytes = vec![0; size];
                for i in (t..count).step_by(threads) {
                    file.read_exact_at(&mut bytes, i as u64 * step).unwrap();
                }
            });
        }
    });
    println!("  raw   {count} reads of {size} B by {threads} threads: {:.0} ms", start.elapsed().as_secs_f64() * 1e3);
}

/// Bytes of one copy of 10,000 small items, by how they came to stand.
fn copies() {
    for appended in ["one record", "a record each"] {
        for edits in [0usize, 1_000, 10_000] {
            let dir = std::env::temp_dir().join(format!("copies-{}-{edits}", appended.len()));
            let store = Store::create(config(dir.to_str().unwrap())).unwrap();
            store
                .register_state(StateRegistration { id: "s".into(), strategy: StateStrategy::List, initial_value: None })
                .unwrap();
            store.set_auto_snapshot(false);
            let mut dice = Dice(7);
            let items: Vec<Vec<u8>> = (0..10_000).map(|_| dice.item(120)).collect();
            if appended == "one record" {
                store.update_state("s", StateOperation::AppendMany(items)).unwrap();
            } else {
                for item in items {
                    store.update_state("s", StateOperation::Append(item)).unwrap();
                }
            }
            let size = |record: chronicle::Record| store.get_record(record.id).unwrap().unwrap().payload.len();
            let first = size(store.compact_state("s").unwrap().unwrap());
            for _ in 0..edits {
                let index = dice.next() as usize % 10_000;
                let new_value = dice.item(120);
                store.update_state("s", StateOperation::Edit { index, new_value }).unwrap();
            }
            let second = size(store.compact_state("s").unwrap().unwrap());
            println!("copies: 10,000 items of 120 B in {appended}: first copy {first} B, after {edits} scattered edits {second} B");
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let n = |i: usize| args[i].parse::<usize>().unwrap();
    match args[0].as_str() {
        "write" => write(&args[1], n(2), n(3), n(4), n(5), &args[6]),
        "raw" => raw(n(1), n(2), n(3), &args[4]),
        "copies" => copies(),
        "opening" => opening(&args[1]),
        what => read(what, &args[1]),
    }
}
