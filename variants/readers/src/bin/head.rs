mod here {
    use new::*;
    pub fn look(p: &std::path::Path) -> String {
        match Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }) {
            Err(e) => format!("refuses the store: {e}"),
            Ok(s) => match s.get_state("list") {
                Err(e) => format!("opens, reading fails: {e}"),
                Ok(v) => format!("opens, the list is {}", v.map_or("not there".into(), |v| String::from_utf8_lossy(&v).into_owned())),
            },
        }
    }
}
mod old60 {
    use v060::*;
    pub fn look(p: &std::path::Path) -> String {
        match Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }) {
            Err(e) => format!("refuses the store: {e}"),
            Ok(s) => match s.get_state("list") {
                Err(e) => format!("opens, reading fails: {e}"),
                Ok(v) => format!("opens, the list is {}", v.map_or("not there".into(), |v| String::from_utf8_lossy(&v).into_owned())),
            },
        }
    }
}
mod old81 {
    use v081::*;
    pub fn look(p: &std::path::Path) -> String {
        match Store::open_or_create(StoreConfig { path: p.into(), blob_cache_size: 1, create_if_missing: true }) {
            Err(e) => format!("refuses the store: {e}"),
            Ok(s) => match s.get_state("list") {
                Err(e) => format!("opens, reading fails: {e}"),
                Ok(v) => format!("opens, the list is {}", v.map_or("not there".into(), |v| String::from_utf8_lossy(&v).into_owned())),
            },
        }
    }
}

fn main() {
    use new::*;
    let dir = tempfile::TempDir::new().unwrap();
    for (name, look) in [("this build", here::look as fn(&std::path::Path) -> String), ("0.6.0", old60::look), ("0.8.1", old81::look)] {
        // A store of its own for each, so that nothing one of them repairs helps the next.
        let p = dir.path().join(name);
        let s = Store::open_or_create(StoreConfig { path: p.clone(), blob_cache_size: 1, create_if_missing: true }).unwrap();
        let strategy = StateStrategy::AppendLog { delta_snapshot_every: 50, full_snapshot_every: 10 };
        s.register_state(StateRegistration { id: "list".into(), strategy, initial_value: None }).unwrap();
        for i in 0..5 { s.update_state("list", StateOperation::Append(i.to_string().into_bytes())).unwrap(); }
        s.sync().unwrap();
        drop(s);
        println!("a head with one more field, {name}: {}", look(&p));
    }
}
