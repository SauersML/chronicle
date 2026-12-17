#!/usr/bin/env python3
"""Does the log of a chronicle store end in a record that was never finished, its rest being zeros?

    python3 -I zerotail.py COPY           looks and changes nothing
    python3 -I zerotail.py COPY --cut     cuts the unfinished record and the zeros off, in the copy
    python3 -I zerotail.py COPY --hide    where more was written behind it: gives it a type that nobody asks for, one byte

Only ever on a COPY of the store's folder, with no program having it open. A power cut can leave zeros where the end of the log
should be. If they begin right behind the name of a record's type, they read as "no content, checksum 0", and 0 is the checksum
of no content: so half a record passes for a whole, empty one. It was never synced, so nobody was told that it is saved.
The sign: a host that no longer starts and says "Unexpected end of JSON input".
"""
import fcntl, mmap, os, struct, sys

def records(log):
    """Every record as (begin, end of its type name, end, type, id, sequence, length of its content, checksum)."""
    at, size = 0, len(log)
    while at + 40 <= size and log[at:at + 4] == b'REC\0':
        ident, sequence = struct.unpack_from('<QQ', log, at + 6)
        name = struct.unpack_from('<H', log, at + 38)[0]
        named = at + 40 + name
        if named + 5 > size: return
        length = struct.unpack_from('<I', log, named + 1)[0]
        spot = named + 5 + length
        for _ in range(2):
            if spot + 2 > size: return
            spot += 2 + 8 * struct.unpack_from('<H', log, spot)[0]
        if spot + 4 > size: return
        yield at, named, spot + 4, bytes(log[at + 40:named]), ident, sequence, length, struct.unpack_from('<I', log, spot)[0]
        at = spot + 4

def unfinished(log, one):
    """Empty, where no empty content can be: JSON and MessagePack (0 and 1) have none, nor has a change of a state. Any other empty
    raw record (2) can be meant and promised, also where zeros follow, since those can be the record after it."""
    _, named, end, kind, _, _, length, checksum = one
    return not (length or checksum or any(log[named + 1:end])) and (log[named] in (0, 1) or kind == b'state_update')

def zeros(log, begin):
    return all(not any(log[at:at + (1 << 20)]) for at in range(begin, len(log), 1 << 20))

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    path, held = os.path.join(sys.argv[1], 'records.log'), os.path.join(sys.argv[1], 'LOCK')
    if os.path.exists(held):
        lock = open(held, 'rb')
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError: print('NO: a program has this store open. Work on a copy.'); return 1
    with open(path, 'rb') as file:
        log = mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ)
        many, empty, last = 0, [], None
        for one in records(log):
            many += 1; last = one
            if unfinished(log, one): empty.append(one)
        size = len(log)
        if not empty: print(f'NO: {many} records, and none of them is unfinished. This is not that case.'); return 1
        begin, named, end, kind, ident, sequence, _, _ = empty[-1]
        print(f'record {ident} (number {sequence}, type {kind.decode(errors="replace")!r}) at byte {begin} has no content')
        if empty[-1] is not last or not zeros(log, end):
            if '--hide' not in sys.argv: print(f'NO: something was written behind it, up to byte {size}. Cutting would take that along, so nothing is cut. --hide is for this.'); return 1
            log.close()
            with open(path, 'r+b') as file:
                for one in empty:
                    if one[3]: file.seek(one[0] + 40); file.write(b'~')
                file.flush(); os.fsync(file.fileno())
            print(f'HIDDEN: {len(empty)} empty record(s) in this copy have a type now that begins with "~". Nothing else changed.'); return 0
        print(f'YES: behind its name there are only zeros, {size - named} bytes up to the end. Whole records before it: {many - 1}.')
        if '--cut' not in sys.argv: print(f'With --cut the log would end at byte {begin}.'); return 0
        log.close()
    with open(path, 'r+b') as file:
        file.truncate(begin); file.flush(); os.fsync(file.fileno())
    print(f'CUT: the log of this copy ends at byte {begin} now.')
    return 0
sys.exit(main())
