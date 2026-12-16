"""Temporary helper: files.py build <to> | copy <from> <to> | gone <folder>... | old-rule"""
import glob
import os
import shutil
import sys

what, *args = sys.argv[1:]
if what == 'build':
    os.makedirs(args[0])
    for f in ['package.json', 'index.js', 'index.d.ts', *glob.glob('*.node')]:
        shutil.copy(f, args[0])
elif what == 'copy':
    if os.path.exists(args[1]):
        shutil.rmtree(args[1])
    shutil.copytree(args[0], args[1])
elif what == 'gone':
    for folder in args:
        shutil.rmtree(folder)
elif what == 'old-rule':
    path = 'src/state/manager.rs'
    text = open(path).read()
    new = '.max(items.min(16_384.max(items / 4)));'
    assert text.count(new) == 1
    open(path, 'w').write(text.replace(new, '.max(items);'))
else:
    sys.exit(f'unknown: {what}')
