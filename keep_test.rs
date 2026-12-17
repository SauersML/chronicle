
/// One record brings two messages, and the bodies after the next have only one
/// of them. Its checksum covers both, so a body that copies nothing names
/// neither, and damage to the message that left ends there.
#[test]
fn damage_to_a_message_that_left_ends_though_one_from_its_record_stays() {
    let long: String = (1..4).map(|n| message(8_000_000 + n).replace('"', "'")).collect();
    let pair = [message(8_000_000), format!(r#"{{"role":"user","content":"{long}"}}"#)];
    for stays in [0, 1] {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("store");
        let store = store_of_bodies(&path);
        let log = |operation| drop(store.update_state("messages", operation).unwrap());
        let mut bodies = vec![store_body(&store, &path, body(&[]))];
        log(StateOperation::AppendMany(pair.iter().map(|text| text.clone().into_bytes()).collect()));
        bodies.push(store_body(&store, &path, body(&pair)));
        for n in 0..300 {
            log(StateOperation::Append(message(n).into_bytes()));
            bodies.push(store_body(&store, &path, body(&[pair[stays].clone(), message(n)])));
        }
        let end = *alone(&bodies).iter().find(|n| **n > 1).unwrap();

        store.sync().unwrap();
        damage(&path, &pair[1 - stays]);
        check_reach(&store, &bodies, 1..end);
    }
}
