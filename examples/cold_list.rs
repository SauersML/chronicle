//! A list in a long log, read by a process that starts with an empty disk cache.
//! `cold_list build DIR CHANGES BESIDE` writes a list of 500 large and 1,500 small entries, then CHANGES small edits with
//! BESIDE bytes of other records between two of them. `cold_list read DIR` opens it and reads the list.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use serde_json::{json, Value};
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let config = StoreConfig { path: args[2].clone().into(), blob_cache_size: 1, create_if_missing: true };
    if args[1] == "build" {
        let (changes, beside): (usize, usize) = (args[3].parse().unwrap(), args[4].parse().unwrap());
        let store = Store::create(config).unwrap();
        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        store.register_state(StateRegistration { id: "l".into(), strategy, initial_value: None }).unwrap();
        let text = "lorem ipsum dolor sit amet, ".repeat(12_000);
        let list: Vec<Value> = (0..2_000).map(|n| json!({"n": n, "text": text[..if n < 500 { 300_000 } else { 200 }]})).collect();
        store.update_state("l", StateOperation::Snapshot(serde_json::to_vec(&list).unwrap())).unwrap();
        let start = std::fs::metadata(format!("{}/records.log", args[2])).unwrap().len();
        for i in 0..changes {
            if beside > 0 {
                store.append(RecordInput::raw("other", vec![i as u8; beside])).unwrap();
            }
            let new_value = serde_json::to_vec(&json!({"n": 500 + i * 7 % 1_500, "text": text[..150 + i % 100]})).unwrap();
            store.update_state("l", StateOperation::Edit { index: 500 + i * 7 % 1_500, new_value }).unwrap();
        }
        store.sync().unwrap();
        let end = std::fs::metadata(format!("{}/records.log", args[2])).unwrap().len();
        println!("built: list 150 MB, {changes} small changes, {beside} bytes beside each; the log grew by {} MB", (end - start) / 1_000_000);
    } else {
        // Open reads the log whole on this build, which fills the disk cache. The time that counts is the list's read
        // after the cache has been emptied again, by the script between the two lines this prints.
        let store = Store::open(config).unwrap();
        println!("opened");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).unwrap();
        for what in ["cold", "warm"] {
            let t = Instant::now();
            let value = store.get_state("l").unwrap().unwrap();
            println!("{what} read of {} MB: {} ms, checksum {:08x}", value.len() / 1_000_000, t.elapsed().as_millis(),
                value.iter().fold(0u32, |sum, &b| sum.rotate_left(5) ^ u32::from(b)));
            store.clear_state_caches();
        }
    }
}
