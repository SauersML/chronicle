sync
if [ "$(uname)" = Darwin ]; then sudo purge; else echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; fi
