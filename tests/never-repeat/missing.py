#!/usr/bin/env python3
"""Does a chronicle store still hold every record that it had reported as saved?

    python3 -I missing.py STORE      only reads; on a copy, or before the first open after a crash

A sync puts the log onto the disk first and then saves branches.bin, which counts every branch's records. So the log has to
hold as many as branches.bin says. An open cuts a damaged end off and corrects branches.bin at its next save. After that
nothing in the store shows any more that something was there, so this has to look before, or at a copy from before.

First line, and exit code:
    NOTHING MISSING      0
    N RECORDS MISSING    1   (or RECORDS MISSING, where only state.bin knows of them and nothing says how many)
    DON'T KNOW           2   (a file can't be read, damage with whole records behind it, or an empty last record that
                             branches.bin counts: an earlier open may have taken it over, promised or not)
Looks at records only, not at the files in blobs/. Prints numbers and times, never a name or a content. Everything from the last save of state.bin on, at least the last 256 MB,
is checked against its checksums; further up only the frame of each record is read.
"""
import os, struct, sys, time, zlib

NUMBERS = {0xCA: '>f', 0xCB: '>d', 0xCC: '>B', 0xCD: '>H', 0xCE: '>I', 0xCF: '>Q', 0xD0: '>b', 0xD1: '>h', 0xD2: '>i', 0xD3: '>q'}
TAIL = 256 << 20


def unpack(b, i=0):
    """One MessagePack value; a map comes as a list of pairs."""
    t = b[i]; i += 1
    if t < 0x80: return t, i
    if t >= 0xE0: return t - 256, i
    if t in (0xC0, 0xC2, 0xC3): return {0xC0: None, 0xC2: False, 0xC3: True}[t], i
    if t in NUMBERS:
        n = struct.calcsize(NUMBERS[t])
        return struct.unpack_from(NUMBERS[t], b, i)[0], i + n
    if 0xA0 <= t < 0xC0: return b[i:i + (t & 31)], i + (t & 31)
    for kind, first in (('bytes', 0xC4), ('bytes', 0xD9), ('list', 0xDC), ('map', 0xDE)):
        wide = 1 if kind == 'bytes' else 2
        if first <= t < first + (3 if wide == 1 else 2):
            k = wide << (t - first)
            n = int.from_bytes(b[i:i + k], 'big'); i += k
            if kind == 'bytes': return b[i:i + n], i + n
            break
    else:
        if t >= 0xA0: raise ValueError(f'type byte {t:02x}')
        kind, n = ('map' if t < 0x90 else 'list'), t & 15
    out = []
    for _ in range(n):
        value, i = unpack(b, i)
        if kind == 'map':
            other, i = unpack(b, i)
            value = (value, other)
        out.append(value)
    return out, i


def saved(path, magic, version, skip):
    b = open(path, 'rb').read()
    if b[:4] != magic or b[4] != version: raise ValueError(f'{os.path.basename(path)} has another format')
    at = 5 + skip
    n = struct.unpack_from('<Q', b, at)[0]
    if at + 8 + n > len(b): raise ValueError(f'{os.path.basename(path)} is cut short')
    return unpack(b[at + 8:at + 8 + n])[0]


class Log:
    def __init__(self, path):
        self.fd = os.open(path, os.O_RDONLY)
        self.size, self.at, self.data = os.fstat(self.fd).st_size, 0, b''
        if sys.platform == 'darwin':
            import fcntl
            fcntl.fcntl(self.fd, 48, 1)  # F_NOCACHE: leave the system's cache to others

    def get(self, at, n):
        if at + n > self.size: raise EOFError
        if not self.at <= at <= at + n <= self.at + len(self.data):
            near = self.at <= at <= self.at + len(self.data) + 65536
            self.at, self.data = at, os.pread(self.fd, max(n, 1 << 20 if near else 1 << 14), at)
            if len(self.data) < n: raise EOFError
        return self.data[at - self.at:at - self.at + n]

    def record(self, at, check):
        """(id, sequence, branch, time, end, encoding if it's empty, else None) of the record at `at`; raises if there's no whole one."""
        head = self.get(at, 40)
        if head[:5] != b'REC\0\1': raise ValueError('no record begins here')
        ident, sequence, branch, when = struct.unpack('<QQQq', head[6:38])
        body = at + 40 + struct.unpack('<H', head[38:40])[0] + 5
        kind, n = struct.unpack('<BI', self.get(body - 5, 5))
        if kind > 2: raise ValueError('no such encoding')
        end = body + n
        for _ in range(2): end += 2 + 8 * struct.unpack('<H', self.get(end, 2))[0]
        checksum = struct.unpack('<I', self.get(end, 4))[0]
        if check:
            crc = 0
            for i in range(body, body + n, 1 << 20): crc = zlib.crc32(self.get(i, min(1 << 20, body + n - i)), crc)
            if crc != checksum: raise ValueError('checksum')
        return ident, sequence, branch, when, end + 4, None if n or checksum else kind

    def whole_after(self, at, newest):
        """Does a whole record newer than all before it begin behind `at`? Then an open refuses and cuts nothing."""
        while at + 40 < self.size:
            piece = os.pread(self.fd, (1 << 20) + 3, at)
            i = piece.find(b'REC\0')
            while i >= 0:
                try:
                    if self.record(at + i, True)[0] > newest: return True
                except (ValueError, EOFError): pass
                i = piece.find(b'REC\0', i + 1)
            at += 1 << 20
        return False


def look(store):
    """(exit code, lines)"""
    try: return compare(store)
    except Exception as error: return 2, [f"DON'T KNOW: {type(error).__name__}: {error}"]


def compare(store):
    branches = {b[0]: b for _, b in saved(os.path.join(store, 'branches.bin'), b'BRI\0', 1, 8)[0]}
    path = os.path.join(store, 'state.bin')
    heads = [h[0] for _, h in saved(path, b'STI\0', 2, 0)[0]] if os.path.exists(path) else []
    log = Log(os.path.join(store, 'records.log'))
    last_head = max(heads, default=-1)
    check_from = min(max(last_head, 0), max(0, log.size - TAIL))
    at, many, newest, last, hollow, notes = 0, 0, 0, {}, 0, []
    final = None  # the last record: where it begins, itself, and what its branch had before it
    while at < log.size:
        try: record = log.record(at, at >= check_from)
        except (ValueError, EOFError): break
        final = at, record, last.get(record[2])
        if record[1] > last.get(record[2], (0, 0))[0]: last[record[2]] = record[1], record[3]
        newest = max(newest, record[0]); many += 1; at = record[4]
        hollow += record[5] in (0, 1)
    if at < log.size and log.whole_after(at + 1, newest):
        return 2, [f"DON'T KNOW: damage at byte {at} with whole records behind it. An open refuses this store and changes nothing."]
    opens_to, doubt = at, False  # an open takes everything up to here for whole
    if final and final[1][5] is not None:
        # No JSON and no MessagePack is empty: this is the front of a record whose rest came back as zeros, or which an open
        # has taken over since. An empty raw one can be meant, and then another record begins behind it, or nothing is there.
        begin, record, before = final
        behind = log.get(at, min(4, log.size - at))
        raw = record[5] == 2
        doubt = at == log.size and not raw or raw and at < log.size and not any(behind)
        if not raw or at < log.size and any(behind) and not b'REC\0'.startswith(behind):
            hollow -= not raw
            notes.append('The last record is only the front of one. A host may stop at it with "Unexpected end of JSON input".')
            if not doubt:
                at, many = begin, many - 1
                if before: last[record[2]] = before
                else: last.pop(record[2], None)
        doubt = doubt and record[2] in branches and branches[record[2]][2] >= record[1]
    if hollow: notes.append(f'{hollow} empty record(s) with others behind them, from an earlier time. A host may stop at them too.')
    if opens_to < log.size: notes.append(f'{log.size - opens_to} bytes behind byte {opens_to} are no whole record. An open cuts them off.')
    lost = []
    for number, branch in sorted(branches.items()):
        held, when = last.get(number, (0, branch[5]))
        gone = branch[2] - max(held, branch[4] or 0)
        if gone > 0: lost.append((when, gone, number))
    stamp = lambda us: time.strftime('%d %b %Y %H:%M:%S', time.localtime(us / 1e6))
    read = f'{many} whole records, {len(branches)} branches'
    if last_head >= opens_to: notes.append('state.bin names a record that is missing, so an open refuses this store. Leave it as it is.')
    if lost:
        first = f'{sum(gone for _, gone, _ in lost)} RECORDS MISSING since {stamp(min(when for when, _, _ in lost))}. They had been reported as saved. ({read})'
        return 1, [first] + [f'branch {number}: the last {gone}, after {stamp(when)}' for when, gone, number in lost] + notes
    if last_head >= at: return 1, [f'RECORDS MISSING, and nothing says how many. ({read})'] + notes
    if doubt: return 2, [f"DON'T KNOW: the last record is empty, and branches.bin counts it. Nothing tells whether it had been saved with a content. ({read})"] + notes
    return 0, [f'NOTHING MISSING. ({read})'] + notes


if __name__ == '__main__':
    if len(sys.argv) != 2: sys.exit(__doc__)
    code, lines = look(sys.argv[1])
    print('\n'.join(lines))
    sys.exit(code)
