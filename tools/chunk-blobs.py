#!/usr/bin/env python3
# Say what a store's JSON blobs take on disk, and what they would take as chunks (storeBlobAsync with chunked: true).
# With --apply, on a closed store, rewrite each one as chunks under the same hash. JSON that repeats other JSON then
# shares its chunks, also with what is stored later, since this cuts where chronicle cuts. unchunk-blobs.py goes back.
#   chunk-blobs.py <store> [--apply]
# Every hash reads back as before, but only in a release that has storeBlobAsync. A run can be stopped at any point and
# started again: a blob stays whole until its chunks are on disk, and one rename then puts the list of them in its place.
import hashlib, os, runpy, struct, sys, zlib

shared = runpy.run_path(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'unchunk-blobs.py'))
read_blob, whole_file, write_file, sync_directory = (
    shared[name] for name in ('read_blob', 'whole_file', 'write_file', 'sync_directory'))

JSON_HEAD = b'BLB\0\x01' + struct.pack('<H', 16) + b'application/json'
CHUNK_TYPE = b'application/octet-stream'

# Where a chunk ends, as src/blobs/chunks.rs has it. Another rule would read back too, but share nothing with later stores.
MIN_CHUNK, MAX_CHUNK, CUT_BELOW, U64 = 2 * 1024, 64 * 1024, 1 << (64 - 13), (1 << 64) - 1

def gear(state=0x6368726f6e69636c):
    for _ in range(256):
        state = z = state + 0x9e3779b97f4a7c15 & U64
        z = (z ^ z >> 30) * 0xbf58476d1ce4e5b9 & U64
        z = (z ^ z >> 27) * 0x94d049bb133111eb & U64
        yield z ^ z >> 31

GEAR = list(gear())

def chunk_end(content, start):
    end, rolling = min(start + MAX_CHUNK, len(content)), 0
    for at in range(start + MIN_CHUNK, end):
        rolling = (rolling << 1) + GEAR[content[at]] & U64
        if rolling < CUT_BELOW: return at + 1
    return end

def cut(content, seen):
    """The (hash, bytes) of each chunk. `seen` holds chunks by how they begin: one that comes again needs no search."""
    start = 0
    while start < len(content):
        begins = hashlib.sha256(content[start:start + MIN_CHUNK]).digest()
        size, digest = seen.get(begins, (0, None))
        piece = content[start:start + size]
        if not size or hashlib.sha256(piece).digest() != digest:
            end = chunk_end(content, start)
            piece = content[start:end]
            digest = hashlib.sha256(piece).digest()
            if end < len(content): seen[begins] = len(piece), digest
        yield digest, piece
        start += len(piece)

def chunk_list(content_type, content, chunks):
    checked = (struct.pack('<H', len(content_type)) + content_type + struct.pack('<QI', len(content), len(chunks))
               + b''.join(digest for digest, _ in chunks))
    return b'BLB\0\x02' + checked + struct.pack('<I', zlib.crc32(checked))

def take_lock(store):
    try: import fcntl
    except ImportError: sys.exit('--apply needs the lock that keeps a host from opening the store, which this script takes on macOS and Linux only.')
    fd = os.open(os.path.join(store, 'LOCK'), os.O_WRONLY | os.O_NOFOLLOW)
    try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: sys.exit('The store is open. Close it first.')

def on_disk(size): return -(-size // 4096) * 4096

def main():
    if len(sys.argv) < 2 or sys.argv[1].startswith('-'): sys.exit('usage: chunk-blobs.py <store> [--apply]')
    store, apply = sys.argv[1], '--apply' in sys.argv[2:]
    blobs = os.path.join(store, 'blobs')
    path_of = lambda digest: os.path.join(blobs, digest.hex()[:2], digest.hex())
    shards = [os.path.join(blobs, name) for name in sorted(os.listdir(blobs)) if len(name) == 2]
    shards = [shard_dir for shard_dir in shards if os.path.isdir(shard_dir)]
    if apply:
        take_lock(store)
        for directory in [blobs, *shards]: sync_directory(directory)  # chunks that a stopped run left count as on disk
    seen, stored = {}, set()
    found = whole = chunked = files = left = 0
    for shard_dir in shards:
        for name in sorted(os.listdir(shard_dir)):
            path = os.path.join(shard_dir, name)
            if os.path.islink(path) or not os.path.isfile(path): continue
            with open(path, 'rb') as f:
                if f.read(len(JSON_HEAD)) != JSON_HEAD: continue
            size = os.path.getsize(path)
            try:
                _, content_type, content = read_blob(path)
                if hashlib.sha256(content).hexdigest() != name: raise ValueError('it holds other bytes than its name says')
                chunks = list(cut(content, seen))
                if len(chunks) < 2: continue
                missing = {}
                for digest, piece in chunks:
                    if digest in stored or digest in missing: continue
                    if os.path.lexists(path_of(digest)):
                        try: version, _, held = read_blob(path_of(digest))
                        except ValueError as e: raise ValueError(f'its chunk {digest.hex()} can not be read: {e}')
                        if version == 1 and held == piece: stored.add(digest); continue
                    missing[digest] = whole_file(CHUNK_TYPE, piece)
            except ValueError as e:
                print(f'{path}: {e}. It is left as it is.', file=sys.stderr)
                left += 1
                continue
            names = chunk_list(content_type, content, chunks)
            if apply:
                for digest, data in missing.items():
                    if not os.path.isdir(os.path.dirname(path_of(digest))):
                        os.mkdir(os.path.dirname(path_of(digest)))
                        sync_directory(blobs)
                    write_file(blobs, path_of(digest), data)
                for directory in {os.path.dirname(path_of(digest)) for digest in missing}: sync_directory(directory)
                write_file(blobs, path, names)
            stored.update(missing)
            found += 1
            whole += on_disk(size)
            chunked += on_disk(len(names)) + sum(on_disk(len(data)) for data in missing.values())
            files += 1 + len(missing)
        if apply: sync_directory(shard_dir)
    print(f'{found} JSON blob(s) of more than one chunk: {whole:,} bytes on disk whole, {chunked:,} as chunks in {files:,} files'
          + ('. Rewritten.' if apply else '. --apply rewrites them.'))
    if left: sys.exit(f'{left} blob(s) could not be read and are left as they are.')

main()
