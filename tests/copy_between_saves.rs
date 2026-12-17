use chronicle::{StateOperation, StateRegistration, StateStrategy, Store, StoreConfig};
use std::path::Path;
use tempfile::TempDir;

fn config(path: &Path) -> StoreConfig {
    StoreConfig { path: path.to_path_buf(), blob_cache_size: 10, create_if_missing: true }
}

fn missing(store: &Store) -> Option<String> {
    store.recovery().and_then(|report| report.missing)
}

fn register(store: &Store, id: &str, strategy: StateStrategy) {
    store.register_state(StateRegistration { id: id.into(), strategy, initial_value: None }).unwrap();
}

/// `state.bin` from a save beside `branches.bin` from before it: a crash
/// between the two leaves that, or a copy made then. Its log can be newer.
#[test]
fn a_copy_made_between_the_files_of_one_save_opens() {
    for change in ["made", "switched", "deleted"] {
        let dir = TempDir::new().unwrap();
        let (path, to) = (dir.path().join("store"), dir.path().join("copy"));
        let store = Store::create(config(&path)).unwrap();
        register(&store, "mode", StateStrategy::Snapshot);
        let set = |to: &str| store.update_state("mode", StateOperation::Set(to.as_bytes().to_vec())).unwrap();
        set("main");
        store.create_branch("side", None).unwrap();
        store.switch_branch("side").unwrap();
        set("side");
        store.switch_branch("main").unwrap();
        store.sync().unwrap();
        std::fs::create_dir_all(to.join("blobs")).unwrap();
        for file in ["MANIFEST", "branches.bin"] {
            std::fs::copy(path.join(file), to.join(file)).unwrap();
        }
        let mut made = None;
        match change {
            "made" => made = Some(store.create_branch("new", None).unwrap().id),
            "switched" => drop(store.switch_branch("side").unwrap()),
            _ => store.delete_branch("side").unwrap(),
        }
        std::fs::copy(path.join("state.bin"), to.join("state.bin")).unwrap();
        if change == "made" {
            store.switch_branch("new").unwrap();
        }
        set("later");
        store.switch_branch("main").unwrap();
        set("later on main");
        store.sync().unwrap();
        std::fs::copy(path.join("records.log"), to.join("records.log")).unwrap();

        let opened = Store::open(config(&to)).unwrap();
        assert_eq!(missing(&opened), None, "{change}");
        assert_eq!(opened.current_branch().name, "main", "{change}");
        assert_eq!(opened.get_state("mode").unwrap(), Some(b"later on main".to_vec()), "{change}");
        let mut names: Vec<_> = opened.list_branches().into_iter().map(|branch| branch.name).collect();
        names.sort();
        assert_eq!(names, ["main", "side"], "{change}");
        let next = opened.create_branch("next", Some("side")).unwrap().id;
        assert_ne!(Some(next), made, "a new branch doesn't take over the number of the one that is missing");
        let side = if change == "switched" { "later" } else { "side" };
        assert_eq!(opened.get_state_on(next, "mode").unwrap(), Some(side.as_bytes().to_vec()), "{change}");
    }
}
