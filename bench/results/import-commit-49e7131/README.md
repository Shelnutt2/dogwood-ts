# Measured on the import commit, not on current main

These two files are the first full-matrix run of the benchmark suite. They
were measured on the prototype as imported (`49e7131`: no history stores, no
type checker, no providers) with version 1 of the workload generators.

They are kept for one purpose: to show what the engine did before the history
stores landed. The current results are the newest `*-full.json` one directory
up: measured on main with incremental evaluation and version 2 of the
generators, every scenario by the default evaluator and by the rescanning one
(`docs/performance.md`).

`node bench/compare.ts` will line the two up by scenario id. It says that the
workloads differ and does not compare verdicts between them.
