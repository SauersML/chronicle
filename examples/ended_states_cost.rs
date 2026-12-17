//! What states that nobody writes any more cost a store: makes many short
//! jobs of 13 states each, with and without `end_states` after each job, and
//! prints what `state.bin` holds, what all its saves wrote and how long an
//! open takes. `cargo run --release --example ended_states_cost -- 1000 4000`

use chronicle::{StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::fs;
use std::path::Path;
use std::time::Instant;

const STATES: usize = 13;

fn run(jobs: usize, end: bool) {
    let dir = tempfile::TempDir::new().unwrap();
    let config = || StoreConfig { path: dir.path().join("store"), ..Default::default() };
    let size = |file: &str| fs::metadata(Path::new(&config().path).join(file)).unwrap().len();
    let store = Store::create(config()).unwrap();
    let (mut saved, start) = (0, Instant::now());
    for job in 0..jobs {
        for state in 0..STATES {
            let strategy = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
            let id = format!("worker/job-{job:06}/state-{state:02}");
            store.register_state(StateRegistration { id, strategy, initial_value: None }).unwrap();
            saved += size("state.bin");
        }
        for state in 0..STATES {
            let id = format!("worker/job-{job:06}/state-{state:02}");
            store.update_state(&id, StateOperation::Append(b"{\"made\":\"up\"}".to_vec())).unwrap();
        }
        if end {
            store.end_states(&format!("worker/job-{job:06}/")).unwrap();
        }
        store.sync().unwrap();
        saved += size("state.bin");
    }
    let wrote = start.elapsed();
    let (state, log) = (size("state.bin"), size("records.log"));
    drop(store);
    let start = Instant::now();
    let store = Store::open(config()).unwrap();
    let open = start.elapsed();
    let start = Instant::now();
    let value = store.get_state("worker/job-000000/state-05").unwrap();
    assert_eq!(value.as_deref(), Some(b"[{\"made\":\"up\"}]".as_slice()));
    println!(
        "| {jobs} | {} | {:.1} kB | {:.1} MB | {:.1} MB | {:.1} s | {:.1} ms | {:.2} ms |",
        if end { "ended" } else { "kept" },
        state as f64 / 1e3,
        saved as f64 / 1e6,
        log as f64 / 1e6,
        wrote.as_secs_f64(),
        open.as_secs_f64() * 1e3,
        start.elapsed().as_secs_f64() * 1e3,
    );
}

fn main() {
    println!("| jobs of {STATES} states | after a job | state.bin | all its saves | log | time | open | first read of an old state |");
    println!("|---|---|---|---|---|---|---|---|");
    for jobs in std::env::args().skip(1).map(|n| n.parse().unwrap()) {
        run(jobs, false);
        run(jobs, true);
    }
}
