# python3 builds.py <chronicle clone> <folder for the packages> <name>...: builds #100 in several forms, one after the other.
# Each package is only what npm would publish. Every edit must match once, or the build stops.
import glob
import os
import shutil
import subprocess
import sys

HEAD = '45e824bc32952df7edd67542dc0272334425fd9e'
INDEX, LOG = 'src/records/index.rs', 'src/records/log.rs'
SMALL = (INDEX, 'const BLOCK_ROWS: usize = 8 * 1024;', 'const BLOCK_ROWS: usize = 16;')
BUILDS = {
    'plain': (HEAD, []),
    # The index goes to the disk every 16 records instead of every 8,192, so that kills land there.
    'small': (HEAD, [SMALL]),
    # Broken on purpose. In the first an append doesn't raise the limit of a read, in the second an open forgets the limit
    # that the saved blocks hold.
    'broken-append': (HEAD, [SMALL, (LOG, '*longest = (*longest).max(new_size - offset);', '*longest = (*longest).max(1);')]),
    'broken-load': (HEAD, [SMALL, (INDEX, 'longest: last.longest,', 'longest: 0,')]),
    # The two commits that wrote records.idx in the earlier format.
    'b7c5785': ('b7c57855cdeee4609a4bc0864ba843dcf770594d', []),
    '3bc3a24': ('3bc3a245e08c1b535d092e69740ecadc42c21dc7', []),
}

clone, out = map(os.path.abspath, sys.argv[1:3])
run = lambda *words: subprocess.run(words, cwd=clone, check=True)
installed = False
for name in sys.argv[3:]:
    commit, edits = BUILDS[name]
    run('git', 'checkout', '--quiet', '--force', commit)
    for path, old, new in edits:
        text = open(os.path.join(clone, path)).read()
        assert text.count(old) == 1, f'{name}: {old!r} is in {path} {text.count(old)} times'
        open(os.path.join(clone, path), 'w').write(text.replace(old, new))
    if not installed:
        run('npm', 'ci', '--no-audit', '--no-fund')
        installed = True
    print(f'=== build {name} from {commit[:7]}', flush=True)
    run('git', 'diff', '--unified=0', '--', 'src')
    run('npm', 'run', 'build')
    to = os.path.join(out, name)
    os.makedirs(to)
    for path in ['package.json', 'index.js', 'index.d.ts', *glob.glob('*.node', root_dir=clone)]:
        shutil.copy(os.path.join(clone, path), to)
    binary, = glob.glob(os.path.join(to, '*.node'))
    run('shasum', '-a', '256', binary)
