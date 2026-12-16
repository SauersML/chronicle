// Prints one table from the lines merges.mjs wrote: the median process of each group.
import { readFileSync } from 'node:fs';

const rows = readFileSync(process.argv[2], 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const median = (key, all) => all.map((row) => row[key]).sort((a, b) => a - b)[all.length >> 1];
console.log('| Summaries | Engine | Build | ms per merge | ms per compression | longest merge, ms | peak added, MiB | whole-list reads per merge | per compression | runs |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const [name, all] of Map.groupBy(rows, (row) => `${row.slotMiB} MiB, ${row.rows} rows | ${row.engine} | ${row.build}`)) {
  console.log(`| ${name} | ${['mergeMs', 'compressMs', 'longestMergeMs', 'addedPeakMiB', 'readsPerMerge', 'readsPerCompress'].map((key) => median(key, all)).join(' | ')} | ${all.length} |`);
}
