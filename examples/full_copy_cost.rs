//! What the full copies of a list cost, on made-up lists: `cargo run --release --example full_copy_cost`.
//! Bytes in the log by kind of record, the time of a read that starts from the disk, and of reads of earlier moments.
use chronicle::{StateOperation, StateRegistration, StateStrategy, StateUpdateRecord, Store, StoreConfig};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::Instant;

struct Rng(u64);
impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % n as u64) as usize
    }
}

fn entry(n: usize, size: usize) -> Value {
    json!({"n": n, "text": "lorem ipsum dolor sit amet, ".repeat(size / 28 + 1)[..size]})
}

fn bytes(value: &Value) -> Vec<u8> {
    serde_json::to_vec(value).unwrap()
}

fn ms(from: Instant) -> f64 {
    from.elapsed().as_secs_f64() * 1e3
}

fn run(name: &str, start: Vec<Value>, changes: usize, mut change: impl FnMut(usize, &mut Vec<Value>, &mut Rng) -> StateOperation) {
    let dir = tempfile::TempDir::new().unwrap();
    let store = Store::create(StoreConfig { path: dir.path().join("s"), blob_cache_size: 1, create_if_missing: true }).unwrap();
    let strategy = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
    store.register_state(StateRegistration { id: "l".into(), strategy, initial_value: None }).unwrap();
    let mut items = start;
    if !items.is_empty() {
        store.update_state("l", StateOperation::Snapshot(serde_json::to_vec(&items).unwrap())).unwrap();
    }
    let log_len = || std::fs::metadata(dir.path().join("s/records.log")).unwrap().len();
    let first = log_len();
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut moments = Vec::new();
    let (mut worst, mut slowest) = (0.0f64, 0.0f64);
    let every = (changes / 40).max(1);
    for i in 0..changes {
        let operation = change(i, &mut items, &mut rng);
        let t = Instant::now();
        store.update_state("l", operation).unwrap();
        slowest = slowest.max(ms(t));
        if i % every == every - 1 {
            store.clear_state_caches();
            let t = Instant::now();
            let now = store.get_state("l").unwrap().unwrap();
            worst = worst.max(ms(t));
            assert!(now == serde_json::to_vec(&items).unwrap(), "{name}: the value after change {i}");
            if i / every % 5 == 0 {
                moments.push((store.current_branch().head, now));
            }
        }
    }
    let mut kinds: BTreeMap<&str, (usize, usize)> = BTreeMap::new();
    for found in store.iter_from(chronicle::Sequence(0)) {
        let record = found.unwrap().1;
        let kind = match StateUpdateRecord::decode(&record).unwrap().operation {
            StateOperation::Snapshot(_) => "full copies",
            StateOperation::DeltaSnapshot(_) => "in-between copies",
            _ => "changes",
        };
        let slot = kinds.entry(kind).or_default();
        slot.0 += 1;
        slot.1 += record.payload.len();
    }
    let t = Instant::now();
    for (at, then) in &moments {
        assert!(store.get_state_at("l", *at).unwrap().unwrap() == *then, "{name}: the value at {at:?}");
    }
    let back = ms(t) / moments.len() as f64;
    let log = log_len();
    println!("{name}: list {:.1} MB, log grew by {:.1} MB", serde_json::to_vec(&items).unwrap().len() as f64 / 1e6, (log - first) as f64 / 1e6);
    for (kind, (count, len)) in kinds {
        println!("    {kind:18} {count:7} records {:9.1} MB", len as f64 / 1e6);
    }
    println!("    slowest read of now {worst:.0} ms, an earlier moment {back:.0} ms on average, slowest write {slowest:.0} ms");
}

fn main() {
    let edit = |items: &mut Vec<Value>, index: usize, new: Value| {
        items[index] = new;
        StateOperation::Edit { index, new_value: bytes(&items[index]) }
    };
    // 1: small changes in a list whose bytes are in a few large entries.
    let list: Vec<Value> = (0..1_000).map(|n| entry(n, if n < 100 { 500_000 } else { 200 })).collect();
    run("1 small changes, large entries elsewhere", list, 5_000, |_, items, rng| {
        let index = 100 + rng.below(900);
        edit(items, index, entry(index, 180 + rng.below(40)))
    });
    // 2: entries of one size, each change writes one of them again.
    let list: Vec<Value> = (0..2_000).map(|n| entry(n, 10_000)).collect();
    run("2 entries of one size, edited", list, 10_000, |_, items, rng| {
        let index = rng.below(items.len());
        edit(items, index, entry(index, 9_900 + rng.below(200)))
    });
    // 3 and 4: a list that only grows.
    run("3 only grows, 2 kB entries", Vec::new(), 20_000, |i, items, rng| {
        items.push(entry(i, 1_900 + rng.below(200)));
        StateOperation::Append(bytes(items.last().unwrap()))
    });
    run("4 only grows, 100 byte entries", Vec::new(), 50_000, |i, items, _| {
        items.push(entry(i, 100));
        StateOperation::Append(bytes(items.last().unwrap()))
    });
    // 5: the smallest changes there are, as many as the rule lets pass.
    let list: Vec<Value> = (0..600).map(|n| if n < 100 { entry(n, 500_000) } else { json!(n) }).collect();
    run("5 the tiniest changes", list, 60_000, |i, items, rng| edit(items, 100 + rng.below(500), json!(i)));
    // 6: a window: one in, one out.
    let list: Vec<Value> = (0..1_000).map(|n| entry(n, 5_000)).collect();
    run("6 one in, one out", list, 20_000, |i, items, rng| {
        if i % 2 == 0 {
            items.push(entry(i, 4_900 + rng.below(200)));
            StateOperation::Append(bytes(items.last().unwrap()))
        } else {
            items.remove(0);
            StateOperation::Redact { start: 0, end: 1 }
        }
    });
}
