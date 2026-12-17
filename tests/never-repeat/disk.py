# What a real ext4 leaves after a power cut while chronicle writes: sudo python3 disk.py --build <package> --name <text> --dir <folder>
#     [--beside <package>] [--lives 4] [--images 400] [--calm] [--set '{"turns":40}'] [--node <node>]
# Linux, as root, on a machine that can be thrown away. images.mjs works out what a disk COULD hold from the writer's calls. Here the
# kernel says it: dm-log-writes records every write that ext4 sends to the disk, and every flush. A power cut keeps all that was
# written before a flush, and any part of what came after it. Without --calm the system writes unsynced pages out at once and a
# neighbour writes and syncs a file of its own, so that what takes a machine hours happens in seconds.
import argparse, json, os, random, shutil, struct, subprocess, sys, threading, time

o = argparse.ArgumentParser()
for name, default in (('build', None), ('beside', None), ('name', ''), ('dir', None), ('lives', '4'), ('images', '400'), ('set', '{}'), ('node', shutil.which('node') or 'node')):
    o.add_argument('--' + name, default=default)
o.add_argument('--calm', action='store_true')
o = o.parse_args()
assert o.build and o.dir and os.geteuid() == 0, 'say --build and --dir, as root'
HERE = os.path.dirname(os.path.abspath(__file__))
DIR = os.path.join(os.path.realpath(o.dir), 'disk-%d' % os.getpid())
os.makedirs(DIR + '/mount')
SECTOR, SIZE = 512, 1 << 30
FLUSH, FUA, DISCARD, MARK = 1, 2, 4, 8
say = lambda text: print(time.strftime('%H:%M:%S', time.gmtime()), text, flush=True)


def run(*args, check=True, **more):
    r = subprocess.run([str(a) for a in args], capture_output=True, text=True, **more)
    if check and r.returncode:
        raise SystemExit('%s failed: %s' % (' '.join(map(str, args))[:200], (r.stderr or r.stdout)[:500]))
    return r


def wipe(path):
    assert path.startswith(DIR + '/'), path
    shutil.rmtree(path, ignore_errors=True)


def loop(path, size, *flags):
    with open(path, 'wb') as f:
        f.truncate(size)
    return run('losetup', '--find', '--show', *flags, path).stdout.strip()


def life(seed):
    code = "import { settings } from %s; console.log(JSON.stringify(settings('day', 'tiny', %s)))" % (json.dumps('file://' + HERE + '/life.mjs'), json.dumps({'seed': seed, 'body': 'whole', 'turns': 60, 'syncEvery': 6, **json.loads(o.set)}))
    return json.loads(run(o.node, '--input-type=module', '-e', code).stdout)


def step(mode, params, name):
    path = '%s/%s.json' % (DIR, name)
    with open(path, 'w') as f:
        json.dump(params, f)
    r = run(o.node, HERE + '/drive.mjs', mode, path, check=False)
    try:
        return json.loads(r.stdout.strip().split('\n')[-1])
    except ValueError:
        return {'failed': '%s: %s' % (r.returncode, r.stderr[-400:])}


def record(seed):
    """One life on a fresh ext4, with everything the disk was sent. Gives back the recording's file and what was acknowledged when."""
    data, log = loop(DIR + '/data.img', SIZE), loop(DIR + '/log.img', 24 * SIZE)
    run('dmsetup', 'create', 'yardlog', '--table', '0 %d log-writes %s %s' % (SIZE // SECTOR, data, log))
    mount, acks, marks = DIR + '/mount', DIR + '/acks', {}
    try:
        run('mkfs.ext4', '-q', '-E', 'nodiscard,lazy_itable_init=0,lazy_journal_init=0', '/dev/mapper/yardlog')
        run('mount', '-o', 'commit=5' if o.calm else 'commit=1', '/dev/mapper/yardlog', mount)
        open(acks, 'w').close()
        config = life(seed)
        over = threading.Event()

        def neighbour():
            dice, n = random.Random(seed), 0
            with open(mount + '/neighbour', 'ab', 0) as f:
                while not over.is_set():
                    f.write(os.urandom(dice.randrange(500, 40000)))
                    n += 1
                    if n % 4 == 0:
                        os.fsync(f.fileno())
                    time.sleep(dice.random() * 0.02)

        def mark():
            before, heard = os.path.getsize(acks), len(marks)
            run('dmsetup', 'message', 'yardlog', '0', 'mark', 'm%d' % heard)
            marks['m%d' % heard] = (before, os.path.getsize(acks))

        mark()
        beside = None if o.calm else threading.Thread(target=neighbour)
        if beside:
            beside.start()
        with open(DIR + '/write.json', 'w') as f:
            json.dump({'module': os.path.realpath(o.build), 'store': mount + '/store', 'acks': acks, 'config': config}, f)
        writer = subprocess.Popen([o.node, HERE + '/drive.mjs', 'write', DIR + '/write.json'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        seen = 0
        while writer.poll() is None:
            if os.path.getsize(acks) > seen:
                seen = os.path.getsize(acks)
                mark()
            time.sleep(0.002)
        over.set()
        if beside:
            beside.join()
        assert writer.returncode == 0, writer.stderr.read()[-500:]
        mark()
        shutil.copy(mount + '/store/records.log', DIR + '/whole.log')
        extents = run('filefrag', mount + '/store/records.log').stdout.strip().split(': ')[-1]
        run('umount', mount)
    finally:
        run('umount', mount, check=False)
        run('dmsetup', 'remove', '--retry', 'yardlog', check=False)
        for one in (data, log):
            run('losetup', '-d', one, check=False)
    return config, open(acks).read(), marks, extents


def entries():
    """The recording: (sector, bytes, flags, where its bytes lie in the file, the mark's name)."""
    with open(DIR + '/log.img', 'rb') as f:
        magic, version, count, size = struct.unpack('<QQQI', f.read(28))
        assert magic == 0x6a736677736872 and version == 1, 'not a recording: %x %d' % (magic, version)
        at, all_ = size, []
        for _ in range(count):
            f.seek(at)
            head = f.read(size)
            sector, many, flags, length = struct.unpack('<QQQQ', head[:32])
            at += size
            all_.append((sector * size, many * size, flags, at, head[32:32 + length].rstrip(b'\0').decode() if flags & MARK else None))
            if not flags & (DISCARD | MARK):
                at += many * size
    return all_


def shape(path):
    """How the log on the cut disk differs from the whole log, whose first part it should be."""
    with open(path, 'rb') as a, open(DIR + '/whole.log', 'rb') as b:
        got = a.read()
        want = b.read(len(got))
    if got == want:
        return 'the log is a clean beginning', None
    first = next(i for i in range(0, len(got), 512) if got[i:i + 512] != want[i:i + 512])
    first += next(i for i in range(512) if got[first + i:first + i + 1] != want[first + i:first + i + 1])
    # From the end back to the last wrong byte: right bytes behind it make it a hole.
    last = len(want)
    while last > first and got[last - 1:last] == want[last - 1:last]:
        last -= 1
    behind = len(want) - last
    zeros = not any(got[first:last])
    if behind > 64:
        return 'A HOLE in the log, whole bytes behind it', '%d wrong bytes at %d%s, %d right ones behind them' % (last - first, first, ' (all zeros)' if zeros else '', behind)
    return 'the end of the log is %s' % ('zeros' if zeros else 'wrong'), '%d bytes' % (len(got) - first)


tally, worst, bad = {}, [], []
def count(what, n=1):
    tally[what] = tally.get(what, 0) + n


def images(seed, many):
    config, acks, marks, extents = record(seed)
    log = entries()
    flushes = [i for i, (_, _, flags, _, _) in enumerate(log) if flags & FLUSH]
    start = next(i for i, one in enumerate(log) if one[4] == 'm0')
    # An epoch is what the disk was sent between two flushes. A crash just before the second one may lose any part of it.
    epochs = [(a, b) for a, b in zip(flushes, flushes[1:]) if a > start]
    writes = lambda a, b: [i for i in range(a + 1, b) if not log[i][2] & (MARK | DISCARD | FLUSH) and log[i][1]]
    full = [(a, b) for a, b in epochs if writes(a, b)]
    say('life %d: %d writes to the disk, %d flushes, %d stretches with something to lose; records.log %.1f MB in %s; %d acknowledged steps' % (seed, len(log), len(flushes), len(full), os.path.getsize(DIR + '/whole.log') / 1e6, extents, acks.count('\na ') + acks.count('\ns ')))
    if not full:
        raise SystemExit('NOT COVERED: no writes between two flushes were recorded')
    dice = random.Random(seed)
    chosen = sorted(dice.sample(full, min(len(full), max(1, many // 4))))
    base, cow = loop(DIR + '/base.img', SIZE), loop(DIR + '/cow.img', SIZE)
    disk, source = open(DIR + '/base.img', 'r+b'), open(DIR + '/log.img', 'rb')

    def put(i, undo=None):
        where, length, flags, at, _ = log[i]
        if flags & MARK or not length:
            return
        if undo is not None:
            disk.seek(where)
            undo.append((where, disk.read(length)))
        source.seek(at)
        disk.seek(where)
        disk.write(bytes(length) if flags & DISCARD else source.read(length))

    names = [(i, one[4]) for i, one in enumerate(log) if one[4]]
    done = 0
    try:
        for a, b in chosen:
            for i in range(done, a + 1):
                put(i)
            done = a + 1
            lost = writes(a, b)
            # What was heard before the second flush had to be safe by the first. What had begun by the next mark may be there.
            low = marks[[name for i, name in names if i < b][-1]][0]
            high = marks[next((name for i, name in names if i > b), names[-1][1])][1]
            promised = acks[:low].rfind('\ns ') if '\ns ' in acks[:low] else -1
            lines = [line for line in acks[:high].split('\n') if line]
            before = len([line for line in acks[:promised + 1].split('\n') if line]) if promised >= 0 else 0
            lines = [line for n, line in enumerate(lines) if n <= before or line[0] not in 'sec']
            for kind in ('all of it lost', 'one write lost', 'one write lost', 'any half lost'):
                keep = {'all of it lost': [], 'any half lost': [i for i in lost if dice.random() < 0.5]}.get(kind)
                if keep is None:
                    gone = dice.choice(lost)
                    keep = [i for i in lost if i != gone]
                undo = []
                for i in range(a + 1, b):
                    if i in keep or log[i][2] & (FUA | DISCARD):
                        put(i, undo)
                disk.flush()
                judge(base, cow, config, lines, 'life %d, before flush %d of %d, %s (%d writes)' % (seed, flushes.index(b), len(flushes), kind, len(lost)))
                for where, old in reversed(undo):
                    disk.seek(where)
                    disk.write(old)
                disk.flush()
    finally:
        disk.close()
        source.close()
        for one in (base, cow):
            run('losetup', '-d', one, check=False)


def judge(base, cow, config, lines, where):
    count('images')
    mount = DIR + '/mount'
    run('dmsetup', 'create', 'yardsnap', '--table', '0 %d snapshot %s %s N 8' % (SIZE // SECTOR, base, cow))
    try:
        r = run('mount', '-t', 'ext4', '/dev/mapper/yardsnap', mount, check=False)
        if r.returncode:
            count('BAD premise: ext4 itself does not mount')
            bad.append('%s: %s' % (where, r.stderr[:200]))
            return
        if not os.path.exists(mount + '/store'):
            count('no store yet')
            return
        for name in ('mine', 'beside'):
            wipe('%s/%s' % (DIR, name))
        shutil.copytree(mount + '/store', DIR + '/mine')
    finally:
        run('umount', mount, check=False)
        run('dmsetup', 'remove', '--retry', 'yardsnap')
    log = DIR + '/mine/records.log'
    kind, detail = shape(log) if os.path.exists(log) else ('no log yet', None)
    count(kind)
    if o.beside:
        shutil.copytree(DIR + '/mine', DIR + '/beside')
    asked = {'config': config, 'acks': '', 'lines': lines, 'power': True}
    mine = step('check', {'module': os.path.realpath(o.build), 'store': DIR + '/mine', **asked}, 'check')
    wrong = mine.get('bad') or mine.get('failed')
    if detail and 'HOLE' in kind and len(worst) < 12:
        worst.append('%s: %s; then: %s' % (where, detail, wrong or 'opens, moment %s' % mine.get('match')))
    if wrong:
        count('it refuses to open after a hole' if 'HOLE' in kind and 'does not open' in wrong else 'BAD')
        if len(bad) < 12:
            bad.append('%s; %s: %s' % (where, kind, wrong))
    else:
        count('nothing there yet' if 'unborn' in mine else 'right')
    if o.beside:
        other = step('check', {'module': os.path.realpath(o.beside), 'store': DIR + '/beside', **asked}, 'check-beside')
        count('both packages: ' + ('the same' if bool(other.get('bad') or other.get('failed')) == bool(wrong) else 'BAD, only this build fails' if wrong else 'only the other fails'))


for module in ('dm-log-writes', 'dm-snapshot'):
    r = run('modprobe', module, check=False)
    if r.returncode:
        raise SystemExit('NOT COVERED: this kernel has no %s: %s' % (module, r.stderr.strip()[:200]))
if not o.calm:
    for name, value in (('dirty_writeback_centisecs', 3), ('dirty_expire_centisecs', 3)):
        with open('/proc/sys/vm/' + name, 'w') as f:
            f.write(str(value))
say('=== %s on ext4, kernel %s, %s' % (o.name, os.uname().release, 'the usual settings, nobody beside it' if o.calm else 'pages written out at once, a neighbour that syncs'))
lives = int(o.lives)
for seed in range(1, lives + 1):
    images(seed, int(o.images) // lives)
    say(', '.join('%s %d' % one for one in tally.items()))
for one in worst + bad:
    print(one)
# A control for the comparison itself: a gap made by hand must be seen, and seen as a gap.
size = os.path.getsize(DIR + '/whole.log')
with open(DIR + '/whole.log', 'rb') as a, open(DIR + '/by-hand', 'wb') as b:
    part = bytearray(a.read())
    part[size // 2:size // 2 + 700] = bytes(700)
    b.write(part)
assert 'HOLE' in shape(DIR + '/by-hand')[0], 'the control, a gap made by hand, was not seen'
say('control, a gap made by hand: seen')
wipe(DIR + '/mine')
wipe(DIR + '/beside')
sys.exit(1 if any(name.startswith('BAD') or 'BAD,' in name for name in tally) else 0)
