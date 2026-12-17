//! A made-up store whose jobs ended, for a release that knows no endings to
//! read once it is converted back.
//!
//! ended_jobs DIR JOBS

use chronicle::{StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let jobs: usize = args[1].parse().unwrap();
    let config = StoreConfig { path: (&args[0]).into(), blob_cache_size: 10, create_if_missing: true };
    let store = Store::open_or_create(config).unwrap();
    for job in 0..jobs {
        let id = |name: &str| format!("job/{job}/{name}");
        for (name, strategy) in
            [("table", StateStrategy::Snapshot), ("patched", StateStrategy::Patch), ("list", StateStrategy::List)]
        {
            store.register_state(StateRegistration { id: id(name), strategy, initial_value: None }).unwrap();
        }
        let mut rows: Vec<String> =
            (0..200).map(|i| format!(r#"{{"id":{i},"job":{job},"text":"{:0100x}"}}"#, i * 7919)).collect();
        for n in 0..70 {
            rows[n * 7919 % 200] = format!(r#"{{"changed":{n}}}"#);
            let table = format!("[{}]", rows.join(",")).into_bytes();
            for name in ["table", "patched"] {
                store.update_state(&id(name), StateOperation::Set(table.clone())).unwrap();
            }
            let item = format!(r#"{{"n":{n},"job":{job}}}"#).into_bytes();
            store.update_state(&id("list"), StateOperation::Append(item)).unwrap();
        }
        if job == jobs / 2 {
            store.create_branch("fork", None).unwrap();
        }
        assert_eq!(store.end_states(&format!("job/{job}")).unwrap(), 3);
    }
    store.sync().unwrap();
}
