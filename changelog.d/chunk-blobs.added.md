- `tools/chunk-blobs.py <store>` says what a store's JSON blobs would take as
  chunks, and with `--apply` rewrites them that way on a closed store, under
  the same hashes, as `storeBlobAsync` with `chunked: true` stores them. A run
  can be stopped at any point and started again, and `tools/unchunk-blobs.py`
  goes back. Releases from before `storeBlobAsync` can't read a chunked blob.
