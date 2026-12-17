
#[cfg(test)]
mod lock_count {
use crate::{Store, StoreConfig, StoreError};

/// A process that starts another program lends it its open files until that one runs, a store's lock among them. So a store that
/// was closed just then can still be locked for a moment.
#[test]
fn lock_held_while_another_program_starts() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let dir = tempfile::TempDir::new().unwrap();
    let path = dir.path().join("store");
    let config = || StoreConfig { path: path.clone(), blob_cache_size: 10, create_if_missing: true };
    drop(Store::open_or_create(config()).unwrap());
    for starting in [false, true] {
        let done = AtomicBool::new(false);
        let began = std::time::Instant::now();
        let (mut opens, mut locked, mut longest) = (0, 0, 0.0f64);
        std::thread::scope(|scope| {
            for _ in 0..if starting { 2 } else { 0 } {
                scope.spawn(|| {
                    while !done.load(Ordering::SeqCst) && began.elapsed().as_secs() < 60 {
                        drop(std::process::Command::new("true").output());
                    }
                });
            }
            while opens < 3_000 && began.elapsed().as_secs() < 50 {
                opens += 1;
                let refused = std::time::Instant::now();
                let mut first = true;
                loop {
                    match Store::open_or_create(config()) {
                        Ok(store) => break drop(store),
                        Err(StoreError::Locked) if refused.elapsed().as_secs() < 5 => {
                            locked += usize::from(std::mem::take(&mut first));
                            longest = longest.max(refused.elapsed().as_secs_f64());
                        }
                        Err(error) => panic!("{error}"),
                    }
                }
            }
            done.store(true, Ordering::SeqCst);
        });
        println!("ATTACK lock: {opens} opens, each right after a close, other programs starting meanwhile: {starting}; {locked} refused as locked, for at most {:.1} ms", longest * 1e3);
        assert!(locked == 0 || std::env::var("NONE_LOCKED").is_err(), "a closed store was still locked");
    }
}
}
