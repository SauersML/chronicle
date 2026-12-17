# Gives StateChainHead one more field at its end, to see what earlier releases do with such a state.bin.
import re
for f in ('src/state/manager.rs', 'src/store.rs'):
    s = open(f).read()
    s = s.replace('    pub item_count_at_last_full: usize,\n', '    pub item_count_at_last_full: usize,\n    #[serde(default)]\n    pub extra: u64,\n')
    s = re.sub(r'(?m)^( +)(item_count_at_last_full: .*,)$', r'\1\2\n\1extra: 7,', s)
    open(f, 'w').write(s)
