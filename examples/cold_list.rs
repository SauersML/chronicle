//! A list of 17,500 entries of 15 kB on average in a long log: what its changes and copies write, and its first read from an
//! empty disk cache. `cold_list build DIR edits|appends CHANGES BESIDE`, then `cold_list read DIR`.
//! BESIDE is how many bytes other records put into the log between two changes.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, StateUpdateRecord, Store, StoreConfig, Sequence};
use serde_json::json;
use std::time::Instant;

/// 17,500 entries unless COLD_ENTRIES says otherwise.
fn entries() -> usize { std::env::var("COLD_ENTRIES").map_or(17_500, |n| n.parse().unwrap()) }

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let config = StoreConfig { path: args[2].clone().into(), blob_cache_size: 1, create_if_missing: true };
    if args[1] == "build" {
        let (changes, beside): (usize, usize) = (args[4].parse().unwrap(), args[5].parse().unwrap());
        let store = Store::create(config).unwrap();
        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        store.register_state(StateRegistration { id: "l".into(), strategy, initial_value: None }).unwrap();
        let text = "lorem ipsum dolor sit amet, ".repeat(1_100);
        // Every second entry is small (about 500 bytes), the others about 29.5 kB.
        let entry = |n: usize, len: usize| serde_json::to_vec(&json!({"n": n, "text": text[..len]})).unwrap();
        let mut list = vec![b'['];
        for n in 0..entries() {
            if n > 0 { list.push(b','); }
            list.extend(entry(n, if n % 2 == 0 { 480 } else { 29_460 }));
        }
        list.push(b']');
        store.update_state("l", StateOperation::Snapshot(list)).unwrap();
        let from = store.current_branch().head.0;
        let mut slowest = 0;
        for i in 0..changes {
            if beside > 0 { store.append(RecordInput::raw("other", vec![i as u8; beside])).unwrap(); }
            let op = if args[3] == "edits" {
                let index = i * 7 % (entries() / 2) * 2;
                StateOperation::Edit { index, new_value: entry(index, 430 + i % 100) }
            } else {
                StateOperation::Append(entry(entries() + i, 14_960))
            };
            let t = Instant::now();
            store.update_state("l", op).unwrap();
            slowest = slowest.max(t.elapsed().as_millis());
        }
        store.sync().unwrap();
        let (mut change, mut between, mut full, mut copies) = (0, 0, 0, 0);
        for r in store.iter_from(Sequence(from + 1)) {
            let r = r.unwrap().1;
            if r.record_type != "state_update" { continue; }
            match StateUpdateRecord::decode(&r).unwrap().operation {
                StateOperation::Snapshot(_) => { full += r.payload.len(); copies += 1; }
                StateOperation::DeltaSnapshot(_) => between += r.payload.len(),
                _ => change += r.payload.len(),
            }
        }
        println!("  changes {} MB | in-between copies {} MB | {copies} full copies {} MB | slowest write {slowest} ms", change / 1_000_000, between / 1_000_000, full / 1_000_000);
    } else {
        // The open reads the log and fills the disk cache; the script empties it again between the two lines.
        let store = Store::open(config).unwrap();
        println!("opened");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
        for what in ["cold", "warm"] {
            let t = Instant::now();
            let value = store.get_state("l").unwrap().unwrap();
            println!("{what} read of {:.2} MB: {:.1} ms, checksum {:08x}", value.len() as f64 / 1e6, t.elapsed().as_secs_f64() * 1e3,
                value.iter().fold(0u32, |sum, &b| sum.rotate_left(5) ^ u32::from(b)));
            store.clear_state_caches();
        }
    }
}
