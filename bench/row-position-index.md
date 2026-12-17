# Adaptive collection position indexing

## What changed

`rowIndex`, `sectionRowIndex`, and `option.index` (when the select already has an options snapshot)
use a shared [position lookup](../packages/dom/src/html/collection.ts). A nearby lookup was already
fast, but a shuffled walk could scan the same snapshot for almost every member. Reading all `n`
positions that way can take O(n²) work.

The new path keeps single scans for fewer than 32 members and keeps the last-hit and neighbor
checks for larger snapshots. Nonlocal scans spend a budget based on the number of array entries
visited. After about eight full scans' worth of work, one pass builds an element-to-position `Map`.
On a stable snapshot, `q` reads now take O(n + q) expected total work, including any scans before
promotion. The budget is a heuristic: it avoids paying for a map on one-off reads and accounts for
native `indexOf` being cheaper per entry than a map insertion.

The snapshot array is the weak key. The index follows the exact `rows` or `options` snapshot rather
than a document-wide map of elements. It doesn't add fields to DOM nodes, change collection identity,
or run work on mutations. The existing tree version and cache removal rules still control
invalidation. Direct `option.index` reads without a cached snapshot still use the existing scan.

## Timing and resources

Node 26.15.0, Intel i5-12500H, Linux/WSL2. Baseline: `68762a2`, with the same benchmark workloads
as the adaptive build. Each side ran separately on the same machine, with five fresh processes per
configuration. Times are medians of the five per-process medians, with min–max in brackets.
Allocation is the estimated V8 allocation per timed iteration. Heap is measured after forced GC at
the end of the run with the fixture still live; RSS is process peak, not retained heap. Memory units
are MiB.

| Workload / configuration | Time before → after (ms) | Allocation before → after | Heap before → after | Peak RSS before → after |
| --- | ---: | ---: | ---: | ---: |
| 1,024 shuffled rows after moving one row | 0.485 [0.366–0.636] → 0.241 [0.194–0.515] | 0.056 → 0.249 | 22.8 → 22.9 | 131 → 133 |
| 8,192 shuffled rows after moving one row | 19.2 [18.6–24.0] → 2.62 [2.39–3.24] | 0.499 → 1.87 | 25.6 → 26.2 | 142 → 173 |
| 1,024 shuffled rows, replacing all rows each cycle | 0.458 [0.446–0.502] → 0.212 [0.202–0.216] | 0.056 → 0.227 | 23.2 → 23.2 | 133 → 134 |
| Sequential React grid / `ctrl-dom` | 1.51 [1.38–1.73] → 1.49 [1.38–1.78] | 0.283 → 0.280 | 25.8 → 25.8 | 139 → 135 |
| Sequential React grid / `ctrl-dom-full` | 1.63 [1.51–1.70] → 1.63 [1.42–1.97] | 0.265 → 0.265 | 22.5 → 22.5 | 132 → 129 |
| Grouped React picker / `ctrl-dom` | 0.377 [0.330–0.415] → 0.360 [0.297–0.482] | 0.034 → 0.035 | 24.8 → 24.8 | 136 → 138 |
| Grouped React picker / `ctrl-dom-full` | 0.363 [0.361–0.558] → 0.331 [0.278–0.558] | 0.016 → 0.016 | 21.5 → 21.6 | 127 → 127 |

The largest shuffled workload was **7.3× faster**, including index construction after every move.
The 1,024-row move and replacement workloads were about **2.0× and 2.2× faster**, respectively.
The sequential React workloads showed no clear timing or allocation regression. These numbers
do not imply a general React suite speedup.

The main drawback is O(n) auxiliary memory for each promoted snapshot. A table and a section can
each build a map for overlapping rows. The large shuffled workload allocated an extra 1.37 MiB
per measured pass, retained 0.65 MiB more heap with the fixture alive, and raised median peak RSS
by 31 MiB (five-process ranges: 140–144 MiB before, 173–179 MiB after). For a large collection that
is frequently invalidated, promotion can add allocation/GC pressure; if reads never get beyond
the budget, there is no map or asymptotic speedup. These are Node/V8 measurements, not results for
other engines or runners.

## Invalidation and retention tests

- [Table unit and WPT coverage](../packages/dom/test/html/elements.test.ts): forward, reverse and
  shuffled reads, then same-size `moveBefore` (version-only invalidation), section moves, removal
  and adoption. Live collection identities and indexing are checked after edits.
- [jsdom differential](../tests/compat/test/html/elements.test.ts): shuffled reads across two
  bodies, a header, a footer and a direct row; probes the same row objects after cross-section
  moves, replacement, removal and adoption into another document.
- [Select coverage](../packages/dom/test/html/forms/select-textarea.test.ts): shuffled option reads,
  selectedness changes, a cross-group move and group removal with a held options collection.
- [Weak-reference test](../tests/compat/test/leaks/dom.test.ts): promote the table, section and option
  snapshots and check that a removed row and a removed option collect independently, without
  refreshing their held collections first. As a negative control, changing the cache from
  `WeakMap` to `Map` failed this test with one retained row. The committed implementation uses weak keys.
- **Churn:** 200 cycles per process, replacing 1,024 rows each time, 1,024,000 rows total per build
  across five processes. The table, section and both row collections stay reachable, but each row
  batch is removed before forced-GC sampling. From cycles 60 to 200, median cleanup heap growth was
  33.2 KiB baseline versus 33.1 KiB adaptive (0.237 versus 0.236 KiB/cycle). End heap rounded to
  23.2 MiB on both builds. That is evidence against accumulating obsolete indexes in this workload,
  not a proof of leak freedom for all applications.

The full workspace run (`--maxWorkers=6`) passed all 420 files: 41,337 passed tests,
877 expected failures and 5 skips. The workspace typecheck and lint/format checks on
the edited TypeScript passed.

## Reproduce

Run the same workload version against both builds (the baseline needs the new benchmark workload,
not the new implementation). Use a quiet machine for timing. The 8,192-row and churn stress cases
are configured for `ctrl-dom` only.

```sh
pnpm build
node bench/run.ts --workloads dom/row-positions-shuffled,react/grid-indices,react/grouped-picker \
  --configs ctrl-dom,ctrl-dom-full --samples 5 --name row-index-stress
pnpm test --maxWorkers=6
pnpm typecheck
```
