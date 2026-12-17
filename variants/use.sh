# Puts variant $1 in place: its state manager, and its log where it has one of its own.
cp variants/$1.rs.txt src/state/manager.rs
if [ -f variants/$1.log.txt ]; then cp variants/$1.log.txt src/records/log.rs; else cp variants/plain.log.txt src/records/log.rs; fi
touch src/lib.rs
