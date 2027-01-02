# Measured on the import commit, not on current main

These two files are the first full-matrix run of the benchmark suite. They
were measured on the prototype as imported (`49e7131`: no history stores, no
type checker, no providers) with version 1 of the workload generators.

They are kept for one purpose: to show what the engine did before the history
stores landed. They are **not** the baseline for incremental evaluation. That
baseline is the newest `*-full.json` one directory up, measured on main with
version 2 of the generators.

`node bench/compare.ts` will line the two up by scenario id. It says that the
workloads differ and does not compare verdicts between them.
