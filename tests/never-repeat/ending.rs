//! ending DIR    end the states of the made-up jobs, for the kill test of `convert`. One goes on afterwards.
use chronicle::{StateOperation, Store, StoreConfig};

fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let store = Store::open(StoreConfig { path: dir.into(), blob_cache_size: 10, create_if_missing: false }).unwrap();
    println!("ended {} and {}", store.end_states("job/1").unwrap(), store.end_states("job/2").unwrap());
    store.update_state("job/2/notes", StateOperation::Set(b"{\"after\":\"the end\"}".to_vec())).unwrap();
    store.sync().unwrap();
}
