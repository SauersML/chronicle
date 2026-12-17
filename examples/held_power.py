"""Power cuts on a real ext4: the disk's image is copied while a program saves, and the copy is mounted and read.
A copy holds what the file system had written out, so exactly the unflushed bytes are gone. PROGRAM WORK, as root."""
import os
import random
import signal
import statistics
import subprocess
import sys
import time

PROGRAM, WORK = sys.argv[1:]
CUTS = 24


def run(*command):
    done = subprocess.run(command, capture_output=True, text=True)
    if done.returncode:
        sys.exit(f'{command}: {done.stdout}{done.stderr}')
    return done.stdout


random.seed(7)
for name in ('dirty_expire_centisecs', 'dirty_writeback_centisecs'):
    print(name, open(f'/proc/sys/vm/{name}').read().strip())
for mode in ('even', 'burst', 'quiet'):
    image, there, promised = f'{WORK}/{mode}.img', f'{WORK}/{mode}', f'/dev/shm/promised-{mode}'
    os.makedirs(there)
    with open(image, 'wb') as file:
        file.truncate(1 << 30)
    run('mkfs.ext4', '-q', '-F', image)
    run('mount', '-o', 'loop', image, there)
    writer = subprocess.Popen([PROGRAM, 'write', f'{there}/store', '400', '10', mode, promised])
    while not (os.path.exists(promised) and os.path.getsize(promised)):
        assert writer.poll() is None, 'the writer ended early'
        time.sleep(0.2)
    cuts = []
    for cut in range(CUTS):
        time.sleep(random.uniform(3, 10))
        assert writer.poll() is None, 'the writer ended early'
        writer.send_signal(signal.SIGSTOP)
        copy = f'{WORK}/{mode}-{cut}'
        run('cp', '--sparse=always', image, f'{copy}.img')
        said = open(promised).read()
        writer.send_signal(signal.SIGCONT)
        for part in ('disk', 'store', 'scratch'):
            os.makedirs(f'{copy}/{part}')
        with open(f'{copy}/promised', 'w') as file:
            file.write(said[:said.rindex('\n') + 1])
        run('mount', '-o', 'loop', f'{copy}.img', f'{copy}/disk')
        run('cp', '-a', f'{copy}/disk/store/.', f'{copy}/store')
        run('umount', f'{copy}/disk')
        line = run(PROGRAM, 'look', f'{copy}/store', f'{copy}/promised', f'{copy}/scratch').strip()
        print(f'flush={mode} cut={cut} {line}', flush=True)
        cuts.append(dict(part.split('=') for part in line.split()[1:]))
    writer.kill()
    writer.wait()
    run('umount', there)
    behind = [int(cut['behind']) for cut in cuts]
    late = [int(cut['ms']) / 1000 for cut in cuts]
    noticed = ', '.join(
        f"last {lost}: {sum(cut.get(f'lost{lost}') == 'true' for cut in cuts)} of {sum(f'lost{lost}' in cut for cut in cuts)}"
        for lost in (1, 10, 100))
    print(f'SUM flush={mode}: whole note in {sum(cut["note"] == "true" for cut in cuts)} of {CUTS}; saves behind: '
          f'median {statistics.median(behind)}, worst {max(behind)}; seconds: median {statistics.median(late):.1f}, '
          f'worst {max(late):.1f}; losses noticed: {noticed}', flush=True)
