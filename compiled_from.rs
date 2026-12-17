
#[cfg(test)]
#[test]
fn compiled_from() {
    println!("COMPILED FROM {}", env!("CARGO_MANIFEST_DIR"));
}
