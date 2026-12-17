// What the disk could hold after a power loss, from a recording of the writer's system calls.
// A killed process loses nothing that it wrote, because the kernel still has it. A power loss
// keeps only what was synced, plus any part of the rest: so each image takes a point in the
// recording, everything synced by then, and a random part of what was not.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

export const CALLS = 'open,openat,creat,write,pwrite64,writev,pwritev,pwritev2,lseek,ftruncate,fallocate,fsync,fdatasync,'
  + 'sync,syncfs,sync_file_range,rename,renameat,renameat2,unlink,unlinkat,mkdir,mkdirat,link,linkat,symlink,symlinkat,copy_file_range,sendfile,mmap,io_uring_setup';

const bytesOf = text => Buffer.from(text.replaceAll('\\x', ''), 'hex');
const nameOf = text => (text.startsWith('\\x') ? bytesOf(text).toString() : text);
const strings = text => [...text.matchAll(/"([^"]*)"/g)].map(([, inside]) => inside);

/** The recording as calls in the order they finished, each `{ name, args, ret, thread }`. */
export function parse(record) {
  const waiting = new Map();
  const calls = [];
  for (const line of record.split('\n')) {
    const [, thread, rest] = /^(\d+)\s+(.*)$/s.exec(line) ?? [];
    if (!rest || rest.startsWith('+++') || rest.startsWith('---')) continue;
    let text = rest;
    if (text.endsWith('<unfinished ...>')) { waiting.set(thread, text.slice(0, -16)); continue; }
    const resumed = /^<\.\.\. \w+ resumed>(.*)$/s.exec(text);
    if (resumed) { text = (waiting.get(thread) ?? '') + resumed[1]; waiting.delete(thread); }
    const call = /^(\w+)\((.*)\)\s+= (-?\d+)(?:<([^>]*)>)?/s.exec(text);
    if (call && !call[3].startsWith('-')) calls.push({ name: call[1], args: call[2], ret: Number(call[3]), path: call[4] && nameOf(call[4]), thread });
  }
  return calls;
}

const write = (data, at, bytes) => {
  const grown = data.length >= at + bytes.length ? Buffer.from(data) : Buffer.concat([data, Buffer.alloc(at + bytes.length - data.length)]);
  bytes.copy(grown, at);
  return grown;
};
const replayed = (data, change) => change.cut === undefined ? write(data, change.at, change.bytes)
  : change.cut <= data.length ? data.subarray(0, change.cut) : write(data, change.cut, Buffer.alloc(0));

/**
 * Which syncs saved no state file, so that the log alone holds what they promised: `lone`, one answer for each sync in turn.
 * `who` counts the syncs of the log by the operation that waits for them, as [with the state files, the log alone].
 * `less` are the calls without the log's syncs in those, for a build that is broken on purpose. `gone` of `all` syncs of the log are missing there.
 */
export function loneLogSyncs(calls, acks) {
  const on = call => { const [, target] = /^\d+<([^>]*)>/.exec(call.args) ?? []; return target && nameOf(target); };
  const lone = [], less = [], who = {};
  let [all, gone, since, waits] = [0, 0, [], 'opening'];
  const close = () => {
    // A save is written under a passing name and then takes the place of state.bin. Opening state.bin says nothing: a build looks at it to decide whether a save is due.
    const saves = since.some(call => call.name.startsWith('rename') && nameOf(strings(call.args).at(-1)).endsWith('/state.bin'));
    for (const call of since) {
      const log = ['fsync', 'fdatasync'].includes(call.name) && on(call)?.endsWith('/records.log');
      if (log) { all++; (who[waits] ??= [0, 0])[saves ? 0 : 1]++; }
      if (log && !saves) gone++; else less.push(call);
    }
    since = [];
    return !saves;
  };
  for (const call of calls) {
    if (call.name !== 'write' || on(call) !== acks) { since.push(call); continue; }
    const alone = close();
    less.push(call);
    for (const line of bytesOf(strings(call.args)[0]).toString().split('\n').filter(Boolean)) {
      if (line.startsWith('s ')) lone.push(alone);
      waits = line.startsWith('b ') ? line.split(' ')[2] : line.startsWith('e') ? 'closing' : 'nobody';
    }
  }
  close();
  return { lone, less, who, all, gone };
}

/** Follows the calls that touch `root`, and calls `at(disk, n)` after each one. `line(text)` gets what is written to `acks`. */
export function follow(calls, { root, acks, line, at, start = new Map() }) {
  const under = path => path === root || path?.startsWith(`${root}/`);
  // `start` is what a cleanly closed store left there before the recording, so it was synced.
  const first = [[root, 'dir'], ...[...start].map(([path, data]) => [path, data === 'dir' ? 'dir' : { data, kept: data, changes: [] }])];
  const disk = { live: new Map(first), kept: new Map(first), names: [] };
  const files = new Map();
  const rename = change => {
    disk.names.push(change);
    move(disk.live, change);
  };
  const syncNames = dir => {
    const last = disk.names.findLastIndex(change => [change.path, change.from].some(path => path && dirname(path) === dir));
    for (const change of disk.names.splice(0, last + 1)) move(disk.kept, change);
  };
  const keep = file => { file.kept = file.data; file.changes = []; };
  const change = (file, one) => { file.changes.push(one); file.data = replayed(file.data, one); };
  let n = 0;
  for (const { name, args, ret, path } of calls) {
    const [, fd, target] = (name === 'mmap' ? /(\d+)<([^>]*)>/ : /^(\d+)<([^>]*)>/).exec(args) ?? [];
    const on = target && nameOf(target).replace(/ \(deleted\)$/, '');
    if (name === 'write' && on === acks) { bytesOf(strings(args)[0]).toString().split('\n').filter(Boolean).forEach(line); continue; }
    if (['open', 'openat', 'creat'].includes(name)) {
      if (!under(path)) { files.delete(String(ret)); continue; }
      let file = disk.live.get(path);
      if (!file) rename({ path, file: file = { data: Buffer.alloc(0), kept: Buffer.alloc(0), changes: [] } });
      if (file !== 'dir' && args.includes('O_TRUNC') && file.data.length) change(file, { cut: 0 });
      files.set(String(ret), { file, path, position: 0, append: args.includes('O_APPEND') });
    } else if (['mkdir', 'mkdirat', 'unlink', 'unlinkat', 'rename', 'renameat', 'renameat2', 'link', 'linkat', 'symlink', 'symlinkat'].includes(name)) {
      const [one, two] = strings(args).map(nameOf);
      if (!under(one) && !under(two)) continue;
      if (name.startsWith('mkdir')) rename({ path: one, file: 'dir' });
      else if (name.startsWith('unlink')) rename({ from: one });
      else if (name.startsWith('rename')) rename({ from: one, path: two, file: disk.live.get(one) });
      else if (name.startsWith('link')) rename({ path: two, file: disk.live.get(one) });
      else throw new Error(`the store called ${name}, which the images don't model`);
    } else if (name === 'sync' || (name === 'syncfs' && under(on))) {
      for (const one of disk.names.splice(0)) move(disk.kept, one);
      for (const file of disk.live.values()) if (file !== 'dir') keep(file);
    } else if (!under(on)) continue;
    else if (name === 'mmap' && !(args.includes('MAP_SHARED') && args.includes('PROT_WRITE'))) continue;
    else {
      const handle = files.get(fd);
      if (!handle) throw new Error(`${name} on ${on}, which no recorded call opened`);
      const { file } = handle;
      if (name === 'lseek') { handle.position = ret; continue; }
      if (name === 'copy_file_range') {
        // copy_file_range(in, its offset or NULL, out, its offset or NULL, length, flags): the bytes come from the first file.
        const [, from, out, offset] = /^\d+<[^>]*>, ([^,]*), (\d+)<[^>]*>, ([^,]*),/.exec(args) ?? [];
        const to = files.get(out);
        if (!to || from !== 'NULL' || offset !== 'NULL') throw new Error('the store called copy_file_range in a way the images don\'t model');
        change(to.file, { at: to.position, bytes: Buffer.from(file.data.subarray(handle.position, handle.position + ret)) });
        handle.position += ret; to.position += ret;
      } else
      if (name === 'fsync' || name === 'fdatasync') { if (file === 'dir') syncNames(handle.path); else keep(file); }
      else if (name === 'ftruncate') change(file, { cut: Number(args.split(', ').at(-1)) });
      else if (name === 'write' || name === 'writev') {
        const start = handle.append ? file.data.length : handle.position;
        change(file, { at: start, bytes: Buffer.concat(strings(args).map(bytesOf)).subarray(0, ret) });
        handle.position = start + ret;
      } else if (name.startsWith('pwrite')) {
        const start = Number((name === 'pwrite64' ? args : args.replace(/, [^,]*$/, '')).split(', ').at(-1));
        change(file, { at: start, bytes: Buffer.concat(strings(args).map(bytesOf)).subarray(0, ret) });
      } else throw new Error(`the store called ${name}, which the images don't model`);
    }
    at(disk, n++, name, path ?? on ?? strings(args).map(nameOf).join(' '));
  }
  return disk;
}

function move(names, { from, path, file }) {
  if (from) names.delete(from);
  if (path) names.set(path, file);
}

/** Every file and directory under `root`, for `follow`'s `start`. */
export const snapshot = root => new Map(readdirSync(root, { recursive: true }).map(name => join(root, name)).map(path => [path, statSync(path).isFile() ? readFileSync(path) : 'dir']));

/** The recording must end at what is really on the disk, or it missed something and proves nothing. */
export function checkAgainst(disk, root) {
  const real = readdirSync(root, { recursive: true }).map(name => join(root, name)).filter(path => statSync(path).isFile());
  const seen = [...disk.live].filter(([, file]) => file !== 'dir');
  const wrong = seen.filter(([path, file]) => !real.includes(path) || !readFileSync(path).equals(file.data)).map(([path]) => path);
  const missed = real.filter(path => !disk.live.has(path));
  if (wrong.length || missed.length) throw new Error(`the recording doesn't match the disk: ${[...wrong, ...missed].map(path => relative(root, path)).join(', ')}`);
}

/** How the unsynced part of a file can come back. A filesystem may write its pages in any order. */
export const MODES = {
  lost: file => file.kept,
  cut: (file, r) => {
    const whole = r.int(file.changes.length + 1);
    let data = file.changes.slice(0, whole).reduce(replayed, file.kept);
    const next = file.changes[whole];
    if (next?.bytes && r.int(2)) data = write(data, next.at, next.bytes.subarray(0, r.int(next.bytes.length)));
    return data;
  },
  zeros: (file, r) => {
    const data = MODES.cut(file, r);
    return file.data.length > data.length ? Buffer.concat([data, Buffer.alloc(file.data.length - data.length)]) : data;
  },
  hole: (file, r) => {
    const from = file.changes.find(one => one.bytes)?.at;
    if (from === undefined) return file.data;
    const page = Math.floor((from + r.int(Math.max(1, file.data.length - from))) / 4096) * 4096;
    const data = Buffer.from(file.data), end = Math.min(page + 4096, data.length);
    data.fill(0, Math.max(page, from), end);
    // A page that was synced before and written again in place comes back as it was, not empty.
    if (page < file.kept.length) file.kept.copy(data, page, page, Math.min(end, file.kept.length));
    return data;
  },
};

export function writeImage(disk, root, to, mode, r) {
  const names = new Map(disk.kept);
  for (const change of disk.names.slice(0, r.int(disk.names.length + 1))) move(names, change);
  mkdirSync(to, { recursive: true });
  for (const [path, file] of names) {
    const target = join(to, relative(root, path));
    if (file === 'dir') { mkdirSync(target, { recursive: true }); continue; }
    if (!names.has(dirname(path))) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, MODES[mode](file, r));
  }
}
