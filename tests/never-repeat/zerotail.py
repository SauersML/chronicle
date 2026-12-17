#!/usr/bin/env python3
"""Does the log of a chronicle store end in a record that was never finished, its rest being zeros?

    python3 -I zerotail.py COPY           looks and changes nothing
    python3 -I zerotail.py COPY --cut     cuts the unfinished record and the zeros off, in the copy
    python3 -I zerotail.py COPY --hide    where more was written behind it: gives it a type that nobody asks for, one byte

Only ever on a COPY of the store's folder, with no program having it open. --cut and --hide want a file named THIS-IS-A-COPY in it,
which you put there right after copying; it is taken away at the end. A power cut can leave zeros where the end of the log
should be. If they begin right behind the name of a record's type, they read as "no content, checksum 0", and 0 is the checksum
of no content: so half a record passes for a whole, empty one. Mostly nobody was told that it is saved. branches.bin shows it:
there stands, for each branch, the number up to which everything was saved. If the log ends before that, something promised is
gone, and the tool changes nothing.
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
    """Empty, where no empty content can be: JSON and MessagePack (0 and 1) have none. An empty raw record (2) can be meant and
    promised, also where zeros follow, since those can be the record after it."""
    _, named, end, _, _, _, length, checksum = one
    return not (length or checksum or any(log[named + 1:end])) and log[named] in (0, 1)

def zeros(log, begin):
    return all(not any(log[at:at + (1 << 20)]) for at in range(begin, len(log), 1 << 20))

def unpack(data, at=0):
    """One MessagePack value and where it ends: whole numbers, text, lists, maps and nil, which is all that branches.bin holds."""
    kind = data[at]; at += 1
    if kind < 0x80: return kind, at
    if kind >= 0xe0: return kind - 256, at
    if kind == 0xc0: return None, at
    if kind in (0xc2, 0xc3): return kind == 0xc3, at
    if 0xcc <= kind <= 0xd3:
        size = 1 << (kind & 3)
        return int.from_bytes(data[at:at + size], 'big', signed=kind >= 0xd0), at + size
    def many(short, mask, wide):
        if kind & ~mask & 0xff == short: return kind & mask, at
        size = wide.get(kind)
        if size is None: return None
        return int.from_bytes(data[at:at + size], 'big'), at + size
    got = many(0xa0, 0x1f, {0xd9: 1, 0xda: 2, 0xdb: 4})
    if got: return data[got[1]:got[1] + got[0]].decode(), got[1] + got[0]
    for short, wide, pairs in ((0x90, {0xdc: 2, 0xdd: 4}, 1), (0x80, {0xde: 2, 0xdf: 4}, 2)):
        got = many(short, 0x0f, wide)
        if got:
            items, at = [], got[1]
            for _ in range(got[0] * pairs):
                item, at = unpack(data, at); items.append(item)
            return (dict(zip(items[::2], items[1::2])) if pairs == 2 else items), at
    raise ValueError(f'branches.bin holds a kind of value ({kind:#x}) that this tool does not know')

def saved(store):
    """What branches.bin says for each branch: its name, up to which number everything was saved, and where it left its parent."""
    data = open(os.path.join(store, 'branches.bin'), 'rb').read()
    if data[:4] != b'BRI\0' or data[4] != 1: raise ValueError('branches.bin has another form than this tool knows')
    index, _ = unpack(data[21:21 + struct.unpack_from('<Q', data, 13)[0]])
    return {ident: (one[1], one[2], one[4] or 0) for ident, one in index[0].items()}

def main():
    if len(sys.argv) < 2: sys.exit(__doc__)
    path, held, marker = (os.path.join(sys.argv[1], name) for name in ('records.log', 'LOCK', 'THIS-IS-A-COPY'))
    if os.path.exists(held):
        lock = open(held, 'rb')
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError: print('NO: a program has this store open. Work on a copy.'); return 1
    with open(path, 'rb') as file:
        log = mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ)
        many, empty, last, newest = 0, [], None, {}
        for one in records(log):
            many += 1; last = one
            branch = struct.unpack_from('<Q', log, one[0] + 22)[0]
            if not unfinished(log, one): newest[branch] = max(newest.get(branch, 0), one[5])
            if unfinished(log, one): empty.append(one)
        size = len(log)
        if not empty: print(f'NO: {many} records, and none of them is unfinished. This is not that case.'); return 1
        begin, named, end, kind, ident, sequence, _, _ = empty[-1]
        print(f'record {ident} (number {sequence}, type {kind.decode(errors="replace")!r}) at byte {begin} has no content')
        # A program that opened the store after the cut has taken the zeros behind the record away and may have saved its number.
        fresh = empty[-1] is last and end < size and zeros(log, end)
        ahead = [(name, head, max(newest.get(ident, 0), base)) for ident, (name, head, base) in saved(sys.argv[1]).items() if head > max(newest.get(ident, 0), base)]
        for name, head, whole in ahead: print(f'on branch {name!r} everything up to number {head} was saved, and the last whole record has number {whole}')
        if ahead and fresh:
            print('NO: something that was promised is gone. Nothing is cut, because this is not only an unfinished record. Take the standby, and ask.'); return 1
        if ahead: print('A program has opened this store since. Whether that record had been promised can no longer be told: look at the newest messages with care.')
        if {'--cut', '--hide'} & set(sys.argv) and not os.path.exists(marker):
            print(f'NO: there is no file {os.path.basename(marker)} in this folder. Is this really the copy? Then put one there.'); return 1
        if empty[-1] is not last or not zeros(log, end):
            if '--hide' not in sys.argv: print(f'NO: something was written behind it, up to byte {size}. Cutting would take that along, so nothing is cut. --hide is for this.'); return 1
            log.close()
            with open(path, 'r+b') as file:
                for one in empty:
                    if one[3]: file.seek(one[0] + 40); file.write(b'~')
                file.flush(); os.fsync(file.fileno())
            os.remove(marker)
            print(f'HIDDEN: {len(empty)} empty record(s) in this copy have a type now that begins with "~". Nothing else changed.'); return 0
        print(f'YES: behind its name there are only zeros, {size - named} bytes up to the end. Whole records before it: {many - 1}.')
        if '--cut' not in sys.argv: print(f'With --cut the log would end at byte {begin}.'); return 0
        log.close()
    with open(path, 'r+b') as file:
        file.truncate(begin); file.flush(); os.fsync(file.fileno())
    os.remove(marker)
    print(f'CUT: the log of this copy ends at byte {begin} now.')
    return 0
sys.exit(main())
