
/// A store with patches that name their text in the log, left by a later version, has to be refused and stay as it is.
#[cfg(test)]
#[test]
fn old_refuses_a_store_with_names() {
    let path = std::path::PathBuf::from(std::env::var("LEFT").unwrap()).join("store");
    let files = || -> Vec<(std::ffi::OsString, Vec<u8>)> {
        let mut files: Vec<_> = std::fs::read_dir(&path)
            .unwrap()
            .map(|file| file.unwrap())
            .filter(|file| file.path().is_file())
            .map(|file| (file.file_name(), std::fs::read(file.path()).unwrap()))
            .collect();
        files.sort();
        files
    };
    let before = files();
    let config = StoreConfig { path: path.clone(), blob_cache_size: 10, create_if_missing: false };
    let error = match Store::open_or_create(config) {
        Ok(_) => panic!("the old release opened it"),
        Err(error) => error.to_string(),
    };
    assert!(before == files(), "the refused store changed");
    println!("ATTACK old release: refused, {} files unchanged: {error}", before.len());
}
