//! What one append and a sync cost in a store with a journal: time, and bytes written beyond the record.
//! `held_cost DIR SYNCS FLUSH`: made-up data, 20,000 states on 14 branches. FLUSH is `never` or the seconds
//! between two flushes of `branches.bin`, 0 for one at each sync.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::time::{Duration, Instant};

fn written() -> u64 {
    let io = std::fs::read_to_string("/proc/self/io").unwrap_or("wchar: 0".into());
    io.lines().find_map(|line| line.strip_prefix("wchar: ")).unwrap().parse().unwrap()
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (path, syncs) = (std::path::PathBuf::from(&args[1]), args[2].parse::<u64>().unwrap());
    let config = StoreConfig { path: path.clone(), blob_cache_size: 4, create_if_missing: true };
    let store = Store::create(config).unwrap();
    store.register_state(StateRegistration { id: "list".into(), strategy: StateStrategy::List, initial_value: None }).unwrap();
    for n in 0..20_000 {
        store.update_state(&format!("state-{n}"), StateOperation::Set(b"0".to_vec())).unwrap();
    }
    for n in 1..14 {
        store.create_branch(&format!("branch-{n}"), None).unwrap();
    }
    store.checkpoint().unwrap();
    let log = || std::fs::metadata(path.join("records.log")).unwrap().len();
    let flush = args[3].parse().ok().map(Duration::from_secs);
    let (mut times, mut flushed) = (Vec::new(), Instant::now());
    let (before, start) = (written(), log());
    for n in 0..syncs {
        store.append(RecordInput::raw("message", vec![b'a' + (n % 26) as u8; 300])).unwrap();
        let from = Instant::now();
        store.sync().unwrap();
        if flush.is_some_and(|every| flushed.elapsed() >= every) {
            let file = std::fs::File::options().read(true).write(true).open(path.join("branches.bin")).unwrap();
            file.sync_data().unwrap();
            flushed = Instant::now();
        }
        times.push(from.elapsed());
    }
    let (bytes, new) = (written() - before, log() - start);
    times.sort();
    let at = |part: usize| times[times.len() * part / 100].as_secs_f64() * 1e3;
    println!(
        "COST flush={} {syncs} syncs: {:.1} bytes each beyond the log; mean {:.3} ms, median {:.3} ms, 90 % under {:.3} ms",
        args[3],
        bytes.saturating_sub(new) as f64 / syncs as f64,
        times.iter().sum::<Duration>().as_secs_f64() * 1e3 / syncs as f64,
        at(50),
        at(90)
    );
}
