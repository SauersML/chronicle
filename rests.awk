/^\[life\]/ { life = $0; order[++n] = life }
/^\[rest\]/ { count[life]++; bytes[life] += $2 }
/^\[again\]/ { again[life]++ }
END {
  for (i = 1; i <= n; i++) if (order[i] ~ /from_log/)
    printf "  %s: %d leftovers stored as text, %.1f kB in all; %d patches didn't read back as their value\n", order[i], count[order[i]], bytes[order[i]] / 1000, again[order[i]]
}
