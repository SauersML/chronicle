//! ending DIR    for the kill test of `convert`: requests as a state whose text the log holds already, a list that is written
//!               once and twice set whole, and then the states of the made-up jobs end. One goes on afterwards.
use chronicle::{RecordInput, StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use sha2::{Digest, Sha256};

fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let store = Store::open(StoreConfig { path: dir.into(), blob_cache_size: 10, create_if_missing: false }).unwrap();
    store.register_state(StateRegistration { id: "requests".into(), strategy: StateStrategy::PatchFromLog, initial_value: None }).unwrap();
    store.register_state(StateRegistration { id: "written once".into(), strategy: StateStrategy::List, initial_value: None }).unwrap();
    let mut messages = Vec::new();
    for turn in 1..=20 {
        let text = (0..60).map(|part| format!("{:x} ", Sha256::digest(format!("message/{turn}/{part}")))).collect::<String>();
        store.append(RecordInput::json("made-up/message", &text).unwrap()).unwrap();
        messages.push(serde_json::to_string(&text).unwrap());
        store.update_state("written once", StateOperation::Append(messages[turn - 1].clone().into_bytes())).unwrap();
        if turn % 10 == 0 {
            messages[turn / 2] = format!("\"changed in turn {turn}\"");
            store.update_state("written once", StateOperation::Set(format!("[{}]", messages.join(",")).into_bytes())).unwrap();
        }
        store.update_state("requests", StateOperation::Set(format!("[{{\"turn\":{turn}}},{}]", messages.join(",")).into_bytes())).unwrap();
    }
    println!("ended {} and {}", store.end_states("job/1").unwrap(), store.end_states("job/2").unwrap());
    store.update_state("job/2/notes", StateOperation::Set(b"{\"after\":\"the end\"}".to_vec())).unwrap();
    store.sync().unwrap();
}
