# Benchmarks

@ctrl/dom vs **jsdom** and **happy-dom**, including stock `@testing-library/*` on both.
Run under Node or Bun.

## Run

```sh
pnpm bench                                   # every workload, default configs, 5 samples
pnpm bench --list                            # workloads and configs
pnpm bench --workloads dom/,react/form       # ids or id prefixes, comma separated
pnpm bench --skip react/fill                 # exclude ids/prefixes
pnpm bench --configs jsdom,ctrl-dom --samples 3   # subset of configurations
pnpm bench --iterations 5 --warmup 1         # override per-workload iteration counts
pnpm bench --name before-cache               # results file name suffix
pnpm bench --keep-going                      # keep sampling a config after it errors

pnpm build                                   # bundle packages/*/dist
pnpm bench --workloads startup/              # startup timings

```

For Bun, build first and launch the runner with Bun so each worker uses the same executable.
The ctrl-dom modes use `@ctrl/dom/register`. Reports include the Bun version, use a `bun-`
filename prefix and omit V8 allocation and GC counters. Heap and peak RSS are still measured.

```sh
bun bench/run.ts --workloads dom/create-4k,react/form
```

The jsdom worker loads jsdom's installed undici when Bun's built-in version lacks
`interceptors.decompress`. The timed import includes that cost. The alias applies only
in that worker. [Carbon](../downstream/carbon/README.md) uses Bun's test runner with
its own pinned jsdom.

Git-ignored results: `bench/results/<date>-<name>.md` (tables) and `.json` (all raw samples).
Copy numbers worth keeping into a doc.

## Configurations

| config | DOM | testing stack |
| --- | --- | --- |
| `jsdom` | jsdom, installed by Vitest's own `jsdom` environment code | stock `@testing-library/{dom,react,user-event,jest-dom}` |
| `happy-dom` | happy-dom, via Vitest's own `happy-dom` environment code | stock |
| `ctrl-dom` | `@ctrl/dom` via `@ctrl/dom/vitest-environment` | stock (the "swap only the environment" path) |
| `ctrl-dom-full` | `@ctrl/dom` | `@ctrl/dom/testing-library`, `@ctrl/dom/react`, `@ctrl/dom/user-event`, `@ctrl/dom/jest-dom` |
| `ctrl-dom-dist`, `ctrl-dom-full-dist` | aliases of `ctrl-dom` / `ctrl-dom-full` kept for `bench/compare.ts` compatibility against older checkouts | |

Package `exports` point directly at `packages/*/dist/`, so all `ctrl-dom*` configs run the built
bundles with no resolution hooks. The runner warns if `packages/dom/dist` is older than `src/`.
`dom/*` uses `jsdom`, `happy-dom`, `ctrl-dom` (no testing stack needed), React the first four
configs, startup all six.

## Workloads

Startup (one cold sample per fresh process, timed from before the first import):

- `startup/import`: `await import()` of the DOM library alone (for @ctrl/dom, the bundle its
  environment imports, not the `@ctrl/dom` bridge).
- `startup/env`: import, create window, install globals (Vitest per-file setup).
  Extras: `importMs`, `setupMs`.
- `startup/first-render`: `startup/env` + import React, react-dom and the testing stack, render and
  query one button with `getByRole`. Extras: `stackImportMs`, `renderQueryMs`.

React + testing-library (unmodified development React 19; unmount and resets untimed):

- `react/form-10-getByRole`: render a 20-field form, run 10 `getByRole(…, { name })` queries
  + `toBeInTheDocument`. Skip the hidden duplicate form.
- `react/fill-10-submit`: same form, `user.type` into 10 fields, click submit; verifies
  `FormData`, change counts and focus.
- `react/form-20-rerender`, `react/form-100-rerender`: mount + 3 rerenders, each followed by
  named role queries.
- `react/keyed-list-1000`: reorder 200 and replace 100 of 1,000 keyed rows; verifies order and
  node identity.
- `react/list-page` adds and removes a page of 100 rows before a fixed footer in a
  1,000-row list. The test holds the live `childNodes` list across renders.
- `react/grid-indices` reverses 500 keyed table rows and checks every row's position
  in both the table and its section.
- `react/grouped-picker` rerenders a controlled select with a new value and reads the
  indices of 600 options across 12 groups.
- `react/filter-options` mounts a listbox with 200 options, each with an escaped
  React key and ten attributes including selection, position and group information.
- `react/stack-trace` mounts 200 frames with function names, source locations
  and SVG icons. It checks the last frame by ID and verifies SVG case and namespace.
- `react/article-links` renders HTML with 500 links. A layout effect checks each
  link's origin and sets `target` and `rel` on the external links.
  `react/article-links-base-target` does the same with a `<base target>` (no `href`),
  so unrelated attribute writes must not invalidate the cached document base URL.
- `react/optional-props` toggles `disabled` and `aria-busy` on 1,000 mounted buttons,
  matching the changes in `dom/attr-toggle`.
- `react/text-queries`: 10 each of `getByText`, `getByLabelText`, `getByTestId` over a mounted
  200-row tree (query time only).
- `react/text-queries-after-edit-N` changes one label before each timed run and looks up
  the new text on the same 200 rows. Each run issues N queries of each kind. The counts
  (3, 10, 13, 16, 20, 21, 30) cover short bursts, index build costs and longer batches.
- `react/label-queries` looks up ten inputs by their wrapping labels and ten buttons by
  `aria-label`. `react/attribute-queries` finds ten inputs by placeholder and ten images by
  alt text on the same 200-row fixture.
- `react/icon-button-queries` finds ten buttons by accessible name in a 200-row list, changing
  each button’s star/unstar label before the next lookup.
- `react/icon-text-button-queries` finds ten text buttons with icons by accessible name in a
  200-row list, renaming each one before the next lookup. `react/icon-text-button-queries-unchanged`
  repeats the same lookups without edits to measure reuse of cached names.
  `react/icon-text-button-queries-split` renames the first of two spans in each matching label.
- `react/jest-dom-matchers`: ten jest-dom matchers (visibility, accessible name and description,
  role, disabled, checked, required, text content) on a login form, after a mutation that
  invalidates cached roles, names and styles.
- `react/findby-waitfor`: `findByRole` after an async load, then 5 click → `waitFor` async
  saves, then `findByText`. With real timers, DOMs whose MutationObserver doesn't drive
  `waitFor` pay the 50 ms polling interval.
- `react/mount-unmount-churn`: 200 render → `cleanup()` cycles. `heapSlopeKBPerMount`: least-squares
  slope of heap-after-GC every 20 cycles (≈0 without leaks).

DOM micro workloads from `~/gh/dom-bench` and `~/gh/vibedom/bench/dom-bench`:

- Create 4,000 elements, build 1,000 attributed rows, make 4×4 attribute revisions on
  1,000 elements, deep-clone 1,000 rows and parse 250 rows with `innerHTML`.
- `dom/filter-keys` escapes the same 200 filter keys across 30 list rebuilds.
- `dom/svg-icons` builds 1,000 SVG icons, each with one group and two paths.
- `dom/innerhtml-article` parses 250 paragraphs with links, emphasis and inline code.
  `dom/innerhtml-svg` parses 250 SVG icons with namespaced references.
- `dom/performance-now` reads the environment clock 100,000 times from a separate
  Node VM context, matching how React's scheduler calls it in Jest.
- `dom/document-listeners` dispatches ten bubbling `mouseup` events from a button
  and checks delivery to 2,500 document listeners in registration order.
- `dom/attr-toggle` adds `disabled` and `aria-busy` to 500 buttons and removes them from
  another 500. The two groups switch each iteration. All buttons keep three other attributes.
- `dom/live-children` and `dom/live-children-large` remove 1,000 and 16,000 elements through
  `children[0]` and check that their interleaved text siblings remain.
- `dom/live-children-mixed` removes 4,000 elements, alternating indexed, `item`, named and iterator
  reads. The large and mixed stress rows run only on ctrl-dom; the 1,000-element row compares engines.
- `dom/table-append` builds 500 rows with five cells each using `insertRow()` and
  `insertCell()`. Clearing the previous rows is untimed.
- `dom/row-positions-shuffled-{1024,8192}` reads every table and section row position in
  shuffled order after moving one row. Unlike `react/grid-indices`, this cannot use the
  adjacent-position shortcut; the timed pass includes rebuilding the position index.
  `dom/row-positions-shuffled-churn` replaces and removes 1,024 rows per cycle while
  holding both live collections. It measures post-GC heap growth with no rows present
  and without reading either collection after removal; setup, cleanup and forced GC
  are untimed. See the [row position performance report](./row-position-index.md).
- `dom/selector-siblings` checks `:first-child`, `:last-child` and `:only-of-type` on 500 spans.
- `dom/selector-nth-of-type` checks forward and reverse type indices on 2,000 interleaved
  siblings after a move. Wide queries count siblings directly at first, then build a temporary
  index by namespace and local name if repeated scans would do more work.
- `dom/selector-large` runs `Array.from(container.querySelectorAll("*"))` with 2,000 matches
  to catch slowdowns when a NodeList grows past V8's fast initial index range.
- `dom/selector-has-{nested,flat,dense,sparse}` toggle a marker before each
  `.panel:has(.marker)` query, bypassing the result cache. The nested case measures overlapping
  searches; flat checks overhead without overlap; dense returns about 1,000 matches; sparse
  limits matches to one branch despite markers throughout the tree.
- `dom/shadow-slot-rename` renames the first of 251 slots (250 distinct names), moving a light child
  between duplicate slots without disturbing the other assignments. Named reassignment indexes
  the first slot of each name, then walks the host's children once instead of once per slot.
- Warm selector queries, attribute mutation + queries, 30-level capture/bubble propagation
  (10 dispatches) and MutationObserver streaming of 50 appends.
- `dom/stylesheet-selectors` installs 500 component rules and checks the computed display of
  two siblings. Each iteration generates fresh class names before timing so the measurement
  includes selector compilation and the first style reads.
- `dom/inline-style-churn`: rewrite 11 properties on 50 connected elements.
- `dom/inline-style-mount`: write 8 properties one at a time on 500 new elements, as React does.
- `dom/inline-style-shorthand-mount`: same mount with Base UI's visually hidden input style.
  Border, padding and margin shorthands expand to 21 longhands.
- `dom/inline-style-positions`: write new left/top/width values, as layout-based positioning and
  animation do.
- `dom/window-churn`: create a window from a 250-row form document, query, focus, add a listener
  and close (10 times per iteration, modeling a reused worker per file). `heapSlopeKBPerWindow` is
  the least-squares slope of heap-after-GC per closed window (≈0 if `close()` releases everything).
  The leak suite (`tests/compat/test/leaks`) asserts retention.
  Run `pnpm test --project compat:leaks`.
- `dom/sanitize-then-render`: 20 DOMPurify-style passes (parse into a throwaway document, walk it with
  a held NodeIterator, remove a node), then replace 250 rows with `innerHTML` on the page.

Every iteration verifies its result untimed. Skipped work fails. The table and `## Errors`
show the error. By default only the failing config stops sampling.

  On Linux with Node 26.15.0, `dom/shadow-slot-rename` went from 3.31 ms [2.98–3.48]
  to 0.041 ms [0.032–0.055] across nine interleaved fresh processes per build (25 warmups,
  75 timed iterations). Estimated allocation per rename fell from 3.57 to 0.10 MiB.
  Heap after GC stayed at 22.8 MiB, and median peak RSS fell from 150 to 135 MiB.
  jsdom ran the same workload in 0.051 ms [0.044–0.057]; happy-dom is excluded because
  its `assignedSlot` did not match the expected assignment after a rename.

## Methodology

- `run.ts` spawns `node --expose-gc worker.ts <workload> <config>` per sample to isolate module
  caches, JIT state and heap growth. Each sample index runs every config for each workload,
  rotating config order and reversing it on odd samples to spread thermal and background drift.
- The worker deletes `console.createTask` and `console.timeStamp` before imports to match
  Vitest's and Jest's `new Console()`. See “React's development build and V8” for the cost.
- Each process runs `warmup` untimed iterations and `iterations` timed ones and reports their
  median. Each cell reports the median and `[min–max]` of those values (default 5 samples,
  with IQR in the details table). `vs jsdom` compares medians for the same workload.
- `heap MB` is `heapUsed` after two forced GCs at sample end with the fixture alive.
  `peak RSS MB` is the process maximum. Startup rows measure a freshly set-up environment.

### Reading results

- Check ranges first. Overlapping `[min–max]` ranges show no win.
- Sub-millisecond rows (event propagation, MutationObserver) are dominated by per-call
  overhead; treat differences under ~10% as noise.
- Implementation caches count. Cite `happy-dom`’s `querySelectorAll` cache when quoting
  near-zero `selector-warm` times.

## Vitest suite benchmark

`node comparison/suite.ts` runs `vitest run` over 100 generated React test files per DOM and
pool. This harness generates the README table. See [comparison/README.md](../comparison/README.md).

## Worker startup: where a fresh Vitest worker's time goes

Vitest's default pool forks once per test file. Measured 2026-10-23 at e68c6fc on a shared
Apple M4 Max, Node 26.12.1: medians of fresh interleaved processes and profiles from 100
comparison/ suite workers (`COMPARE_EXEC_ARGV="--cpu-prof ..."`).

These timings use published bundles, as `downstream/*` has since 2026-11-30
(`downstream/release.ts` installs the built packages into each checkout). Before that,
Node stripped @ctrl/dom's TypeScript in every downstream worker (~150 ms more per file), and in
`ctrl-dom-full` Vite also transformed our Testing Library sources (~90 ms more, and all of them
whenever its transform cache was empty), which skewed full vs ctrl-dom comparisons on short
files (downstream/tanstack-query/HARNESS.md). An empty transform cache also raises the peak
RSS a downstream run reports for the ctrl-dom modes, because the largest process is then
Vitest's main one rather than a worker: Base UI reads 496 to 573 MiB cold and about 330 MiB warm
(downstream/base-ui/HARNESS.md, "Caveats"). Environment `setup()` per file: ~22 ms with
@ctrl/dom's Testing Library (compile cache on) and ~32 ms with stock (off).

| step | ms | notes |
| --- | ---: | --- |
| import `@ctrl/dom` (1.4 MB bundle) | 8.7 cached / 19 uncached | ~10 ms of the uncached import is V8 compiling the bundle; evaluation ~4 ms (class creation, prototype mixins). ~0.8 ms of that was rolldown's ~260 namespace getters, compiled at first read and not kept by the compile cache; postbuild now passes a plain object (2026-12-08, below) |
| `installGlobals` | 11 | 10.7 ms of it is Node loading undici (below); our own work ~0.5 ms |
| `createWindow` | 2 | first window per process includes `preparePrototype` (interface objects, ~0.3 ms real) |
| clock, handlers | 0.3 | since #23 the virtual Date's install also built the process's first finite Date (ICU time zone detection, 0.4–1.3 ms); it starts invalid now (2026-12-08) |

**undici.** Reading lazy `FormData`/`MessageEvent`/`CloseEvent`/`ErrorEvent` descriptors loads
Node's bundled undici (agent, pool, client, `node:http2`, `node:tls`): 10.7 ms. `installGlobals`
does this before replacing `Event`/`EventTarget` (window/globals.ts header). Undici extends the
classes global at first load. Without the early load, a test's first `fetch()` (MSW) or
`new Response()` would bind Node's WebSocket/MessageEvent to ours even after uninstall.

Reading values or descriptors or redefining these V8 lazy data properties loads undici.
Assignment and `delete` lose the lazy property. Node's `fetch` wrapper loads it only on call
and no public synchronous API returns its classes. Startup snapshots cannot hold it (below).
Our `FormData` needs the original class for `fetch` and `Request` to send multipart. React Router
gives FormData directly to `new Request()` for multipart and converts its default urlencoded
path to `URLSearchParams`. Vitest 4 and 5's jsdom setup also pays the load by reading Node's
`FormData` and `Request` for fetch compatibility.

Static test-file scan (2026-10-26): `fetch`, `Request`, `Response`, WebSocket and EventSource
appear in none of Base UI's, Radix's or React Aria's files, 1 of Sentry's 2,493, and 74 of React
Router's 243. React Router data routers also build `Request`s internally. A handful of form
tests per suite use FormData.

**The rest of a full-mode test file.** Scratch script, 2026-10-26 at 92076ba,
`release/ctrl-dom` with React 19.3.1, medians of 11 fresh processes.

| step | ms, warm compile cache | ms, no cache |
| --- | ---: | ---: |
| environment `setup()`: DOM import + window, undici included | 20.0 | 29.9 |
| `react` + `react-dom/client` | 11.4 | 16.2 |
| `@ctrl/dom/react` (with testing-library and aria) | 4.7 | 6.0 |
| `@ctrl/dom/user-event` | 0.9 | 1.6 |
| `@ctrl/dom/jest-dom/matchers` | 1.3 | 1.7 |
| first `render()` + `getByRole` (mostly react-dom compiling on first call) | 6.1 | 6.4 |
| total | 45 | 63 |

Of the warm total, ~30 ms is ours, ~9 ms of it undici. No other step of ours exceeds ~5 ms. The minified 854 KB DOM bundle takes ~3–4 ms to evaluate.

**Imports between our bundles** (2026-11-21, Node 26.13.1, scratch copy of `release/ctrl-dom`
with React 19.3.1). Warm `@ctrl/dom/react` + `/user-event` + `/jest-dom/matchers` after environment
and React: 16 modules of ours, ~1 ms of 7.5 ms in evaluation. The rest was `ModuleWrap`, file
opens and package.json lookups. Sampled at 40 µs with compile cache via `node:inspector`
(`--cpu-prof` disables it).

- **Self-references.** Bare imports such as `@ctrl/dom/aria` (21 edges) resolve via `exports`.
  Each `read()` in lib/internal/modules/package_json_reader.js parses the JSON anew (25 entries).
  packages/dom/scripts/postbuild.ts rewrites them to relative paths (`relativizeSelfReferences`): 8.31 → 7.56 ms.
  The CommonJS bundles' `require("@ctrl/dom/...")` calls get the same rewrite since 2026-12-08.
- **`@ctrl/dom/react`'s `export *` shim.** `dtl.ts` re-exported Testing Library via `__reExport`,
  defining ~100 getters at import and putting one behind each Testing Library call from
  `render()`. Importing `@ctrl/dom/testing-library` directly: import 1.21 → 0.90 ms,
  render + cleanup 8.24 → 7.81 µs, rerender 3.26 → 3.07 µs.

Both changes: 8.71 [8.47–9.03] → 7.86 ms [7.61–8.26] per file (medians and quartiles, 40 fresh
interleaved processes, release at 33707d9 vs after both). Linux (`node:26-slim` under OrbStack,
Node 26.7.0 aarch64, same trees copied onto the container filesystem): 6.58 [6.06–7.00] →
5.67 ms [5.39–6.21], self-references alone 6.35 → 5.77 ms.

**Skipped `.mjs` renames.** For `.js`, Node finds the nearest package.json for the format
(once per directory, ten across `dist/<member>/` and `_chunks/`). With relative imports,
renaming to `.mjs` took 7.54 → 6.96 ms on macOS and 5.77 [5.49–6.02] → 5.50 ms [5.10–6.00]
on Linux, where failed lookups cost less. A quarter of a millisecond on CI did not justify renaming
every published file and reference (member exports, Jest preset, plugin environment, tests/pack).

**What `@ctrl/dom/react` adds to React per call** (same setup, warm, medians of 7 × 20,000, one
small component): render + cleanup 12.7 µs against 10.9 µs for `createRoot` + `act(render)` +
`act(unmount)` on one container; `rerender` 6.08 against 5.99 µs for `act(() => root.render())`;
`fireEvent.click` 8.58 against 8.39 µs for `act(() => button.click())`. What is left of ours in a
render is the result object with its ~50 bound queries, the container and the root bookkeeping.

### Window and style setup (2026-12-12)

Compared with 0.5.2 (`f574e247`), workers install event handlers from shared descriptors,
define Window interfaces on a null-prototype holder before attaching it, and copy whole
words when converting dashed CSS names. The two event handler caches keep body and
frameset forwarding separate from handlers on the element itself.

On Node 26.15.0 with a warm compile cache, 60 pairs of fresh processes alternated which
build ran first. Median wall times for the built packages on an Apple M4 Max:

| Operation | 0.5.2 | Updated | Pairs faster |
| --- | ---: | ---: | ---: |
| First window and `createElement("div")` | 1.113 ms | 0.922 ms | 51/60 |
| First `div.style.display = "flex"` | 1.545 ms | 1.460 ms | 47/60 |
| DOM import through that style write | 14.64 ms | 13.87 ms | 40/60 |
| Separate run from `loadEnv("ctrl-dom-full")` through a React button render, role query and cleanup | 50.27 ms | 49.72 ms | 35/60 |

After forced GC in 20 more pairs, median heap growth from before DOM import through
the first style write fell by 23,272 bytes. This measures retained heap. Total bytes
allocated through React cleanup varied too much to establish a reduction.

Base UI `interactions` with seven isolated workers in `ctrl-dom-full` showed no consistent
suite speedup. After one warmup per build, each won two of four alternating pairs.
Median wall time went from 11.82 to 11.95 s and CPU from 101.18 to 101.81 s. All 5,116
active tests passed in every run across 156 files.

**Keyboard and pointer follow-up.** Removing two registry wrappers, sharing mouse
dispatch code and reusing unchanged pointer locations saved another 1,015 bytes of
built JavaScript across both formats. The timing comparison here uses the startup
changes above in both builds. For `react/fill-10-submit` the first five pairs showed
a 4% slowdown. With 12 alternating pairs of fresh processes, 55 warmups and 90
measured iterations each, the median of process medians was 4.86 → 4.84 ms.
The updated build won seven pairs. Neither result establishes a consistent speedup.

**Combined changes.** A fresh set of 60 pairs against the same 0.5.2 build
included the later keyboard, CSS, shadow host and attribute changes.
Creating the first window and div took 0.932 → 0.788 ms (59 pairs faster),
the first display write took 1.355 → 1.256 ms (54 pairs faster), and the full
React render through cleanup took 47.33 → 47.31 ms (33 pairs faster).
Median cumulative V8 allocation from before `loadEnv` through React cleanup
increased from 65.06 to 68.23 MB in this run. This includes temporary objects.

Across nine more pairs, mounting a React toggle in a shadow root, querying it
by role, focusing, clicking and unmounting took 46.6 → 47.1 µs. A narrower
test of 200,000 composed root lookups on 32 shadow trees with 12 different
wrapper shapes took 1.78 → 1.13 ms (five pairs). The host lookup now reads
the same internal metadata shape on every node.

### V8 startup snapshot: works, does not pay

`node --snapshot-blob x --build-snapshot entry.cjs` snapshots the evaluated DOM bundle.
`node bench/startup-snapshot.ts [--warm] [--keep]` rebuilds it and times fresh processes.

- Forks and vmForks pass all 100 suite files with `--snapshot-blob` in `execArgv`. Node runs the
  ESM entry after deserialization. `module.registerHooks` from
  `v8.startupSnapshot.addDeserializeCallback` serves DOM URLs as re-exports, sharing the snapshot
  instance across environment, tests and Testing Library. Node 26.12 drops `console.Console`
  on deserialization. Save and restore it in the entry or Vitest fails every file with
  `TypeError: Console is not a constructor`. `threads`/`vmThreads` reject the flag
  (`ERR_WORKER_INVALID_EXEC_ARGV`).
- undici aborts snapshot builds (`global handle not serialized` from HTTP parser/http2 bindings).
  `installGlobals` still pays 10.7 ms.
- Blob: 11.6 MB (Node alone 6.8 MB, warmed 12.0 MB). Build ~0.25 s plus ~55 ms to bundle as one
  CommonJS file (the builder cannot `require` user files). Node requires the exact binary, so a
  release would build lazily on each machine and cache by Node version + bundle hash.
- Fresh process (import, `createWindow`, `installGlobals`): generated re-export imports in
  1.9 ms vs 8.7 ms cached / 19 ms uncached. Deserializing the DOM adds 4.9 ms to boot (empty
  userland snapshot 0.6 ms), 0.4 MB heap and 9 MB RSS. Net saving ~2 ms cached / ~12 ms uncached.
  Uncalled functions compile on first call. `--warm` exercises the DOM to compile before first render.

Warmed blob, comparison/ 100-file suite, 3 workers, 9 interleaved runs per variant:

| Metric | Whole stack | Stock Testing Library |
| --- | ---: | ---: |
| Per-file environment setup | 23.1 → 14.0 ms | 33.0 → 13.8 ms |
| Per-file test import overhead | +1.8 ms | +4.4 ms |
| Total CPU | 18.31 → 18.13 s | 30.32 → 30.37 s |
| Wall time | 5.01 → 5.08 s | 8.81 → 8.69 s |
| Worker RSS | 108 → 123 MB | 119 → 140 MB |

Skipped: no other stage sped up, CPU stayed flat, wall time stayed within noise and worker RSS
rose 14–20 MB. Deserialization eats most of the ~4 ms bundle evaluation saving. Node boot,
Vitest worker modules, undici and test-file imports are outside the DOM snapshot.

### Worker flags

Self time per worker across 100 profiles: Node resolution and compilation ~31 ms, @ctrl/dom
import and tests ~17 ms, Vitest ~12 ms, react-dom ~10 ms, undici ~5 ms, GC ~4.4 ms. Profiling
inflates times but preserves proportions. Flag runs: comparison/ suite, whole stack, 3 workers,
9 interleaved runs each, selected with `COMPARE_EXEC_ARGV`.

| flags | worker CPU per file | CPU over the run | wall | worker RSS |
| --- | ---: | ---: | ---: | ---: |
| none | 201.6 ms [184.5–232.3] | 21.27 s [19.83–24.45] | 5.94 s [5.54–7.09] | 108.5 MB |
| compile cache from start | 197.6 ms [156.9–207.9] | 20.87 s [16.50–22.13] | 5.86 s [4.55–6.41] | 108.9 MB |
| `--min-semi-space-size=16` | 186.1 ms [148.0–207.8] | 19.76 s [15.69–21.88] | 5.87 s [4.67–6.56] | 121.2 MB |
| both | 187.0 ms [145.3–222.2] | 19.86 s [15.50–23.41] | 5.93 s [4.54–7.60] | 121.7 MB |

Worker CPU per file is end-of-file `process.cpuUsage()` (lib/suite-setup.ts), least sensitive to
load. Wall time stayed flat on a saturated machine (load ~10 on 14 cores). An earlier comparison
measured total CPU 18.24 → 16.67 s (young generation), 17.22 s (compile cache from start), 16.13 s
(both). Before vs after in `pnpm compare --only startup,suite` (4 workers, 3 runs): whole-stack wall
3.92 → 3.73 s, cold start 56.1 → 53.2 ms. Unchanged ctrl-dom with stock Testing Library went
7.00 → 6.78 s in those runs, so ~2% was the machine.

- **Compile cache from process start** (an `--import=data:` preload calling
  `module.enableCompileCache()`): it also caches Vitest's runner, chai and the module runner.
  Vitest 5 calls `module.flushCompileCache()` before stopping workers; Vitest 4 kills forks with
  SIGTERM before Node writes the cache, so every module misses (TanStack Query full mode on
  Vitest 4: 3.54 s with, 3.17 s without). On Base UI ctrl-dom-full (13 workers, 3 interleaved
  runs) it is flat on `forks` (21.5 s with, 21.4 s without) and slower on vitest-pool-fastforks
  (14.8 s with, 13.3 s without), whose processes keep compiled code across files. This
  repository's own suite on fastforks: 23.4 s with `NODE_COMPILE_CACHE`, 22.0 s without (medians,
  4 interleaved pairs).
- **`--min-semi-space-size=16`.** Most allocations in one-file workers die young. Starting at
  16 MB instead of growing from 1 MB skips most scavenges. Forks only (`forks`, `vmForks`) because
  threads reject V8 flags in `execArgv`.

Skipped experiments:

- `--single-threaded-gc`, `--max-lazy`, `--no-opt`, `--v8-pool-size=1` and
  `--max-semi-space-size=32`: within noise at 4 and 15 workers.
- `--no-lazy-feedback-allocation` (2026-11-21): fresh first `render()` 4.35 → 3.7–4.0 ms,
  second 0.30 → 0.21 ms, because react-dom functions get feedback on first call. The 100-file
  Vitest suite did not speed up (2.07–2.13 s without vs 2.09–2.16 s with, six interleaved pairs).
  `--always-sparkplug` was slower.
- `NODE_COMPILE_CACHE` for Vitest's main process: ~5% on a one-file run, and the plugin loads
  after the modules it would cache.

On this machine's `powersave` governor the first worker batch takes twice the CPU time of
later ones (cold cores). `--cpu-prof` makes V8 reject the compile cache.

The young generation flag saved 6% worker CPU with no wall gain and +13 MB RSS per worker
(+11%), against the memory half of priority 1. Pass `--min-semi-space-size=16` in `execArgv` if
CPU matters more than memory.

## Where real suites spend their time

Profile downstream before optimizing. bench/ workloads exaggerate the DOM's share.

**Base UI, `interactions` preset, ctrl-dom-full** (2026-10-26 at 92076ba).
`node downstream/base-ui/run.ts --preset interactions --modes ctrl-dom-full --workers 4 --profile
<dir>` writes one `.cpuprofile` per worker (Vitest kills workers before
`--cpu-prof` can write). Self time, 153 workers, 72.5 s non-idle CPU:

| where | share |
| --- | ---: |
| Node internals (module loading; includes stripping our TypeScript sources, which only the harness pays) | 23.1% |
| Vitest | 14.1% |
| Base UI's own source | 14.1% |
| native (V8 builtins, bindings) | 13.4% |
| react-dom | 11.9% |
| @ctrl/dom's DOM | 7.3% |
| react | 4.4% |
| vite (module runner) | 2.9% |
| GC | 2.1% |
| @ctrl/dom/user-event | 1.4% |
| @ctrl/dom/testing-library | 0.8% |
| @ctrl/dom/react, aria, jest-dom and the environment | 0.8% |

Ours is ~10% and flat. Top function: `addEventListener` at 0.2% (React adds 142 listeners per
root). Largest clusters: inline style reserialization (~0.5 s, `_changed` in
css/CSSStyleDeclaration.ts), event dispatch (~0.45 s), virtual clock (~0.15 s), and per-file
window setup/CSS accessor installation (~0.3 s).

Inline style changes since 2026-10-28:

| Workload | Change | Time |
| --- | --- | ---: |
| `dom/inline-style-mount` | Append declarations to the serialized attribute on mounts, including shorthands | 1.18 → 0.80 ms |
| `dom/inline-style-shorthand-mount` | Cache expanded shorthand values | 3.0 → 1.5 ms |
| `dom/inline-style-churn` | Splice changes outside shorthand families | 1.69 → 0.96 ms |
| `dom/inline-style-positions` | Skip tokenizing canonical numbers, dimensions, percentages and keywords on normalization memo misses (every value in a fresh worker) | 1.30 → 0.91 ms |

Checking canonical values before the memo cost more than the hits it replaced. Across 153
`interactions` profiles, React style writes took 685 ms after the append change and 406 ms
after shorthand caching.

Inline style writes set `F_STYLE_DIRTY` and defer serialization until something reads the
`style` attribute value (`syncStyleAttribute` in nodes/attributes.ts). Only custom elements
serialize the new value eagerly for `attributeChangedCallback`. Matching `MutationObserver`
registrations still receive records. A write snapshots the previous text only if a matching
registration requests `attributeOldValue`.

We dropped lazy serialization on 2026-10-26 because about 20 files read records directly.
Since 2026-11-29, nodes/attributes.ts lookups synchronize themselves and
`NodeImpl.attrs` value readers (serialization, clone, isEqualNode, selector attribute matchers,
`inspect`, custom element upgrades, Testing Library's `prettyDOM`) synchronize first.
packages/dom/test/css/lazy-style-attribute.test.ts checks every read after a write. Add every
new record-value reader to both.

| Workload | Time | Allocation per iteration |
| --- | ---: | ---: |
| `react/styled-form-rerender` | 3.64 → 2.53 ms | 2.86 → 1.57 MB |
| `dom/inline-style-mount` | 0.76 → 0.58 ms | |
| `dom/inline-style-shorthand-mount` | 0.82 → 0.67 ms | |

`uaRuleIndex` (css/cascade.ts) builds on each worker's first full cascade, once per file.
Parsing the UA sheet cost ~2 ms per file (315 ms over 153 `interactions` files), mostly
first-call compilation of the tokenizer, parser and normalizer. Splitting normalized sheet
text directly (a test checks both against the parser) cut it to 135 ms, now mostly first
selector compiles and cold cascade. A fresh process writing inline styles then reading
`display`, `overflow` and `visibility` via `getComputedStyle`: 3.9 → 2.4 ms.

Same profiles by entry point (innermost packages/ frame called from outside):

| Entry point | Time |
| --- | ---: |
| React inline style writes | 762 ms |
| floating-ui reads like `getComputedStyle(el).overflow` | 507 ms |
| Testing Library queries | 408 ms |
| user-event `pointer`, including our dispatch | 405 ms |
| First `element.style` per worker | 244 ms (~196 ms per-file accessor installation) |
| `userEvent.setup()` | 207 ms |

Native and Node time by nearest caller of ours:

- undici in `installGlobals`: 1.9 s, deliberate (see “Worker startup”).
- DOM TypeScript imports: 0.5 s, a harness cost.
- Clock `now()`: 289 ms from React scheduler volume. Bound `performance.now()` is Node 26's
  fastest monotonic source here (20 ns vs 24–27 ns for `hrtime` or `Date.now()`).
- `armHost`: 130 ms re-arming host timers.

Dropped 2026-10-26:

- Caching `CSS.supports`: Base UI calls once per file at module load (68 ms of cold calls).
- Caching parsed selectors: already cached by string. Profiles show each fresh worker's first parse.
- Hiding `console.createTask`: 19% faster React 19 dev renders in plain Node, with no benefit
  for Vitest or Jest. Only `node:test` and Bun via `@ctrl/dom/register` see Node's global console.
  See “React's development build and V8” for the later change.

React Hook Form and React Router Jest suites (2026-10-26, one worker): ours ~8% and ~5%, flat.
React Router constructs jsdom windows: `jsdom` 1.6 s and `defineProperties` in our guard.

Clock: Vitest's deadline pattern (`setTimeout`, `unref()`, `clearTimeout`) costs 0.36 µs vs
Node's 0.054 µs. A skipped `setTimeout(0)` hop costs 27 µs vs 1.16 ms of real waiting, nearly
all two event-loop turns (~12.6 µs each). The per-turn `busy()` probe led clock self time in
Base UI (~110 ms over 153 files). Dropping its resource-type Map tally on 2026-10-28 cut
0.31 → 0.18 µs warm and 0.83 → 0.34 µs over the first 2,000 probes in a fresh process
(`process.getActiveResourcesInfo()` itself ~0.16 µs). The turns still bound hop time.

**React Aria (Jest), all, ctrl-dom-full, one worker** (2026-10-26, `NODE_OPTIONS=--cpu-prof`
with `--workers 1`). 34.1 s CPU: React Aria source 24%, native 20%, react-dom 16%, ours ~11%.
Excluding the `defineProperty` trap (1.4 s, below), ours ~6.5%, spread like Base UI.
Per-file environment ~1.5 ms, including ~1 ms to delete and restore 44 members jsdom-26 hides
(churn removed in 8df07dc). One-worker peak RSS: 1,503 MiB vs jsdom 1,990 MiB (CPU profile
inflates ours to 3.1 GB).

**Sentry, three of its slowest spec files, ctrl-dom-full** (2026-10-26, after the CSS survivors cache).
`NODE_OPTIONS=--cpu-prof node downstream/sentry/run.ts --files ... --workers 1` leaves one Jest
profile (15.7 s sampled). react-dom ~15%, Jest resolution and reads ~13%, emotion ~8%, GC ~5%,
@ctrl/dom self ~3%. CSS cascade ~40 ms (0.2%), Testing Library queries ~20 ms. Our
`defineProperty` guard (window/isolation.ts, ~1 s self) is charged for React dev work. Native
`now` (~250 ms) is React's scheduler reading host `performance.now()` through the virtual clock.

**Sentry's CSS-in-JS** (2026-10-28, `smoke`, 15 component-heavy files, ctrl-dom-full, one
worker, 19.5 s sampled). Emotion serialization, hashing and stylis take 10% CPU. Jest loads
emotion's non-development build in speedy mode: every rule uses `insertRule` (45 ms, 0.23%).
React inline style writes take ~38 ms (0.19%). Upstream replaces `getComputedStyle` with
`el.style`, so only visibility checks cascade. Our self time: 16%, 6 points in the guard.

**Sentry's rule index** (2026-10-28, `perf`, 39 files, ctrl-dom-full). The first cascade question
after an emotion insert (`focus()` or Testing Library visibility) rebuilt the author rule index
(104 ms in one worker's `ruleIndexFor` profile). `extendIndex` (css/cascade.ts) indexes just
appended rules (emotion speedy, one sheet per cache) or trailing new sheets (development,
one `<style>` per rule). Across the preset, 183 questions extended and 26 rebuilt (sheet removed
or inserted before others). `ruleIndexFor` fell to 60 ms, mostly unavoidable first selector compiles.

Scratch loop, 2,000 inserts with a computed style read after every second insert:

| Setup | Time per insert | RSS |
| --- | ---: | ---: |
| Two alternating caches | 64.1 → 11.5 µs | 188 → 146 MB |
| One `<style>` per rule | 75.3 → 19.5 µs | |
| One sheet | 11.5 µs before and after | |

**Sentry, where it stands** (2026-11-09 at 0f009cd, `perf` preset, ctrl-dom-full; one worker with
`NODE_OPTIONS=--cpu-prof`, 35.8 s sampled vs jsdom's 45.2 s). No further savings in our stack:

| where | ours | jsdom |
| --- | ---: | ---: |
| react-dom | 6.7 s | 7.1 s |
| react, with its `defineProperty` calls (charged to our guard on our stack) | 4.5 s | 4.5 s |
| Sentry's own source | 4.7 s | 4.8 s |
| emotion | 4.1 s | 4.2 s |
| Jest | 3.0 s | 3.1 s |
| GC | 2.1 s | 2.6 s |
| other dependencies | 4.4 s | 13.3 s (jsdom among them) |
| @ctrl/dom, testing-library, user-event, aria, react (without the guard) | 2.0 s | |

React, Sentry, emotion and Jest do the same work on both stacks. The run is idle for 0.75 s.
Our 2.0 s (5.6%) is flat. Excluding the guard, virtual `Date` leads at 0.5%, as fast as
native (30 ns), called by the app and moment. The guard adds 5% to `defineProperty` (645 vs
616 ns for React's four calls per element), ~130 ms of its 2.65 s. React reads
`performance.now()` 25 million times (0.6 s, 382 MB boxed numbers). Allocation, sampled the same way: 23.6 GB,
6.8% ours, mostly React's property storage under the guard. Container reuse, control state,
turnless yields and other changes that day moved CPU 63.5 → 61.7 s and wall ~12.4 → 11.9 s
(four workers, three interleaved runs).

In `smoke` (13.8 s wall), `searchQueryBuilder/index.spec.tsx` takes 12.5 s: react-dom 22%,
react-aria and other dependencies 15%, ours 7% excluding the guard. Only `addEventListener`
exceeds 0.5% in our code (1.1%). Sentry's `useSelectOnDrag` adds a document `mouseup` listener,
removes `mousedown` and leaves one per mount. Step 5 of add-an-event-listener scans that
growing list for duplicates on each add, as jsdom does.

**Labels** (2026-11-02). Stock `*ByRole` with `name` reads `element.labels` via
dom-accessibility-api for each candidate. That walked the tree per document version. Aria's
`labelsOf` likewise rebuilt a whole-tree index, even for an ID-less `<button>`. It now calls
`labelsFor` (html/forms/form-associated.ts): ancestor labels without `for` plus connected labels
whose `for` matches the ID (`Document[$forLabels]`, maintained by HTMLLabelElement's connected,
disconnected and attribute change steps). Only a detached control with ID still walks.

| 3,800-element document, mutation before every read | Time |
| --- | ---: |
| `labels` | 31 → 0.09 µs |
| Stock `getAllByRole('radio', { name })` | 9.0 → 0.74 ms |
| Our `getAllByRole('radio', { name })` | 228 → 164 µs |

Unmutated repeats stayed flat. Label insert/remove costs ~60 ns more (8% in a 200-control
churn loop). Base UI's whole ctrl-dom-full suite reads 1,781 label lists, half ID-less, so
wall time stays flat. Large forms queried by name gain.

**Forms** (2026-11-02). A scaling probe after mutation (1k vs 10k unrelated elements) found two
whole-document walks:

- Click dispatch reads `_hasActivationBehavior` along the path. On `<form>` the missing property
  searched controls and did an uncached `<img>` name walk. Element now defines it as false.
- Form controls (`elements`, named access, FormData, constraint validation, submission, form
  radio groups) walked the tree per document version. Only a `form` attribute naming the ID
  or the parser's form element pointer can associate outside the subtree. ID-less forms now
  walk only themselves (`formOwnerScope` in html/forms/form-associated.ts).

| Operation at 10k elements with ID-less form | Time |
| --- | ---: |
| `form.elements` | 129 → 1.5 µs |
| `checkValidity()` | 378 → 3.6 µs |
| Submit click | 384 → 5.3 µs |
| Radio checks and `validity` | 111 → 0.2 µs |
| `userEvent.click` | 458 → 63 µs |
| `userEvent.type` | 322 → 88 µs |

Forms with IDs still walk (see “Forms, worst cases” below), and `userEvent.tab` needs every
focusable element. Connected radio groups use `Document[$radios]` by name, filtered by form
owner and tree. Connected/disconnected and `name`/`type` change steps maintain it.
`connectingRoot()` (nodes/tree.ts) exposes the whole inserted subtree to insertion steps so
the first checked radio in tree order wins (radio-groups.test.ts checks against jsdom).
At 10k elements outside a form: insert checked radio 113 → 0.47 µs, check 110 → 0.14 µs,
`validity` 115 → 0.17 µs. Radio insert/remove costs ~100 ns more (15% in a 100-radio churn loop).

**Quadratic loops** (2026-11-02). Probe per-item costs of expected linear loops at n = 1k and 10k:

- Live `children`, `getElementsByTagName`, `select.options` and `table.rows` rebuilt on each
  member mutation because attributes and form state bump `Document._version`. Tree/tag-only
  collections are now `structural` and stamped with `Document[$treeVersion]` (only nodes/tree.ts
  bumps it). At 10k items, add a class to each child 43.9 → 0.19 µs per item, toggle `selected`
  on each option 97 → 0.13 µs.
- Stock Testing Library's `getByLabelText` runs `[id="x"]` per `aria-labelledby` element.
  It now uses the ID index like `#x` (case-sensitive in every mode): 72 → 1.4 µs per element
  at 10k. Compiling distinct selector strings remains.
- A second pass found shadow host appends rerunning assign slottables, walking the shadow
  tree for each child and checking old nodes with `includes` (O(n²) per insert). Find slottables
  now looks up the first slot per name once and updates its list in place for a tail append
  or assigned removal (nodes/slots.ts). Append 10k children: 1,455 → 0.45 µs each.
- DOMTokenList `add()` reparses the attribute and deduped pairwise. Past 16 tokens use a Set:
  377 → 48 µs to add to 1,000 classes, now linear in tokens serialized.
- Inherited `visibility` / `pointer-events` without author styles recursively climbed per
  `*ByRole` candidate. Return the initial value if no sheet or inline style exists, otherwise
  loop to the nearest styled ancestor. `getByRole` at depth 1,000: 6.1 → 0.09 µs per element.

Remaining loops:

- After a `childNodes` read, non-tail removals update the indices following the gap
  (collections/NodeList.ts). Repeatedly removing the first child is still quadratic.
- Checking each radio in one huge group visits the group each time.
- Adding attributes one at a time copies the first six lists, then reserves one slot
  per copy until 16 attributes.
- `addEventListener` scans that type for duplicates (10k listeners of one type on one target:
  9 µs per add).
- Unmatched `.a ~ .b`, `:has()` and descendant selectors rescan siblings, subtrees or ancestors
  per candidate, as browser query paths do.

**Reading V8 bailout stacks** (Node 26.15.0). From the repository root, after building,
run one worker directly to keep its trace separate from other workers.

```sh
node --trace-deopt-verbose --trace-file-names --trace-opt --expose-gc \
  bench/worker.ts react/styled-form-rerender ctrl-dom-full 60 20 > /tmp/dom-deopt.log 2>&1
rg 'bailout \(kind:|;;; deoptimize at|reading input frame' /tmp/dom-deopt.log
```

Each bailout has one reason. `deoptimize at` starts at the failing expression and
follows the inlining chain outward. `reading input frame` lists the reconstructed
frames in the opposite order. Group by the innermost bundle position and reason.
For example, the first stylesheet in a shared React environment caused four
bailouts at the same `css.shadows` read in `mainRuleIndex`. Three came from
TurboFan callers that had inlined it. None repeated in 20 mixed rounds.
Use untraced runs for timings.

**Mixed React interactions and V8** (2026-12-11, Node 26.15.0, React 19.3.1).
The isolated runs used the built `ctrl-dom-full` stack, 40 warmups and 75 verified
iterations each. They covered click removal, form submission, labelled edits, styled
rerenders, keyed lists, optional props, filter options, text and role queries, and
mount/unmount churn. No library function repeatedly bailed out after warmup. In a
longer churn check (100 warmups, 400 iterations), the benchmark's forced collections
coincided with 13 invalidations for cleared weak references. Without `--expose-gc`
there were none in that run.

To expose transitions across tests, run `click-remove`, `fill-10-submit`,
`edit-labelled-fields` and `pointer-release` in one environment, first 85 iterations
of each and then 150 rounds alternating the four, setting up and closing each fixture.
Use `--trace-opt --trace-deopt-verbose --log-ic --log-deopt` on the build. Inspect
call feedback separately with `%DebugPrint` and match slots to `--print-bytecode`.
A megamorphic feedback slot can hit the stub cache. Counting logged misses alone
missed the event factory problem.

- The first keyboard event after clicks deoptimized `createNativeEvent`. Six named
  loads shared feedback across init dictionaries (`view`, `detail`, `which`,
  `isComposing`, `modifierHyper`, `modifierSuper`). Four more in `setLayoutMembers`
  read coordinates even for keyboard and input events. Splitting the dictionaries
  by family and reading coordinates only on mouse and pointer events took these
  ten megamorphic loads to zero. The main function went from 1,462 to 845 bytecode
  bytes, excluding helpers. It reached TurboFan and stayed optimized through the
  switch.
- In three paired runs of those 150 rounds, the first document ID index rebuild
  after warmup deoptimized `indexedDescendantById` on the inlined `new Map` in
  all three baseline runs (7141340e). Moving the rebuild out of the lookup kept
  both the selector and the event factory optimized in all three reruns. Other
  functions still saw occasional bailouts and invalidations during GC.
- The ID and label indexes resolve duplicates in tree order on read. On removal
  they can fill the gap with the last entry and pop it. With three labels for
  input `f`, changing the first label's `htmlFor` to `g` and back to `f` used
  about 65 B per pair of writes, down from 119 B. Each of three processes per
  build measured `getHeapStatistics().total_allocated_bytes` over seven sets of
  30,000 pairs after three warmup sets and reported the median.
- The behavior plugin lookup still has a generic call and the returned default
  action has polymorphic feedback. Both depend on event type. The native constructor
  and modifier metadata now share one event table lookup. The window constructor
  and target's `dispatchEvent` are still read live so tests can override them.
- `%HaveSameMap` and `%HasFastProperties` showed one fast shape per tag for the
  ten mounted rows, buttons and spans. React cleanup moved the wrappers to dictionary
  mode, while their internal records stayed fast. The 100 keyed inputs, their records
  and keyed props each shared one fast shape within their group. Miss counts for
  `target.dispatchEvent` varied widely across identical runs.
- Inspector allocation sampling (4 KiB interval, including collected objects,
  30 warmups and 45 complete cycles) pointed to event construction, React's `act`
  wrapper and attribute copies. Event listeners can retain events. Dispatch now
  shares its wrapper and skips the no-op callback for suppressed defaults. Each
  dispatch still gets a distinct event and React still owns the flush.
- Direct `userEvent.click(button)` and `userEvent.keyboard("a")` no longer bind
  all 16 methods for one call. With `delay: null` and a mounted DOM button,
  each saved about 3.3 kB of allocation against 3c03a55c in both module formats.
  ESM medians fell from 17.16 to 14.31 µs per click and 5.82 to 3.69 µs per
  keyboard call. For each build and format, take the median of three fresh
  processes, each measuring seven batches of 1,200 awaited calls after three
  warmup batches. Collect garbage before each batch and read
  `getHeapStatistics().total_allocated_bytes` before and after. These figures
  exclude React and timer delays. Reusing a session from `setup()` already
  avoids binding methods on each call.
- With `CTRL_DOM_DEBUG=aria`, a failed `getByText("Order placed")` looks for
  text split across children. Repeating `<section> <p>Order <b>placed</b></p></section>`
  2,000 times took 18.20 ms per failure at 3c03a55c and 2.36 ms with the new
  scan (three processes, eight warmups and 15 measured calls each). Checking
  just the next match in tree order keeps the deepest matches without comparing
  every pair of siblings.

The attribute list now remembers two freed slots. Toggling `disabled` and
`aria-busy` on 1,000 buttons previously copied 500 lists on every rerender.
Reserving two slots on initial growth also reduced allocation on ten-attribute
options, but slowed construction on smaller lists. New lists keep the prior
growth policy.

Seven alternating pairs of fresh workers against the build immediately before
this investigation. React used 25 warmups and 55 measured iterations, DOM used
35 and 110. These allocation estimates cover the timed portion only.

| Workload | KiB per iteration | Median ms | Faster pairs |
| --- | ---: | ---: | ---: |
| `dom/attr-toggle` | 91 → 48 | 0.060 → 0.059 | 4/7 |
| `react/optional-props` | 1,848 → 1,805 | 2.039 → 1.964 | 2/7 |
| `react/filter-options` | 901 → 899 | 0.955 → 0.976 | 2/7 |

The allocation reduction repeated across runs. Timings varied in both directions
on clicks, typing and rerenders. Filter options were 2.2% slower in this sample.
The performance evidence supports fewer copies and more stable feedback, with
no consistent end-to-end speedup.

**Repeated queries and form lookups** (Node 26.15.0, compared with 9004f726).
`react/text-queries` took 0.359 → 0.172 ms per 30 queries across 200 rows.
All nine alternating process pairs improved (150 warmups, 330 measured iterations
per process, median of process medians). Allocation was 23.8 → 24.6 KiB per batch.
The first query walks the tree. The second nonempty string query of the same kind
on an unchanged container saves the raw candidates. Callbacks keep the live walk.

The second call costs extra. In a separate 200-row fixture with a paragraph,
label, input and button per row, append and remove a marker before each burst to
invalidate the snapshot. Two text queries took 38 → 45 µs, three took 59 → 56 µs
and ten took 187 → 126 µs. Ten test-ID queries took 90 → 29 µs. The crossover
depends on the tree and the strings.

On a 200-input form React probes two property names longer than any control ID
or name. The initial scan records the longest name so the second probe can skip
building a map. Invalidating the snapshot and reading both properties took
8.42 → 4.34 µs and 19.4 → 4.5 kB per pair (three processes, nine batches of 700
after four warmup batches). The control array keeps its shape across lookups.
The first switch to a large form still caused a Maglev bailout during warmup.
The lookup reached TurboFan and stayed optimized across the mixed rounds in all
three runs.

For a single ESM click on a mounted button, using the same direct-action
measurement above, bypassing pointer parsing and sharing the dispatch functions
reduced allocations from 18.1 to 17.4 kB. Session setup allocated about 130 B
less in both formats. Whole React interaction timings moved less than query
timings in nine alternating pairs.

| React workload | Warmup / measured | KiB per iteration | Median ms | Faster pairs |
| --- | ---: | ---: | ---: | ---: |
| `edit-labelled-fields` | 150 / 330 | 430.1 → 426.8 | 0.522 → 0.506 | 7/9 |
| `validate-named-fields` | 150 / 330 | 126.7 → 126.1 | 0.116 → 0.115 | 5/9 |
| `click-remove` | 50 / 110 | 867.4 → 862.2 | 1.020 → 1.024 | 2/9 |
| `fill-10-submit` | 32 / 65 | 3,924 → 3,962 | 5.445 → 5.407 | 7/9 |

**Accessible names and label queries** (2026-12-11). Inspector allocation sampling with
collected objects included showed two costs on repeated queries. Clearing the visited set
after each accessible name replaced its backing store. A short reusable list now handles
the first eight visits, with a Set for larger traversals. Label lookups share a frozen empty
list and allocate a one-element array directly for a single match. In `collectLabelled`,
the callback for multiple labels made V8 allocate a closure context even when the query
returned early. An indexed loop avoids that allocation.

Seven alternating pairs of fresh `ctrl-dom-full` workers against `3a9c8e44` on Node 26.15.0.
Medians per iteration include ten lookups and renames for icon buttons or 30 mixed queries
for text. Allocations are estimates from `bench/worker.ts`.

| React workload | Allocated per iteration | Time per iteration | Faster pairs |
| --- | ---: | ---: | ---: |
| `icon-text-button-queries` | 316 → 19 KiB | 0.915 → 0.762 ms | 7/7 |
| `text-queries` | 276 → 26 KiB | 0.430 → 0.445 ms | 3/7 |

Heap after GC stayed within 0.1 MiB on both rows. Form rerenders, typing and repeated
mounts showed no consistent speedup. Across five alternating pairs of Base UI `all`
(360 files, seven shared workers), peak process-tree RSS was lower in all five pairs
(median 2,948 → 2,916 MiB). Wall time was mixed (median 6.7 → 6.5 s). All runs include
9,728 runnable tests, with zero to two intermittent Popover focus failures per run.

**Typing and Tab** (2026-12-11). In a controlled textarea, checking the new value for
carriage returns flattened the concatenated string on each keystroke. A user edit now
checks only the insertion when the source matches the control's normalized value.
Text, search, telephone and password inputs check both CR and LF. Raw UI values,
overridden getters that supply different text, and edits introducing line breaks take
the full sanitization path.

Tab reuses radio positions in document order until the document changes. It reads
checkedness each time because setting `.checked` can change the destination without
mutating the tree. Iterating the map with `forEach` also avoids a pair per group per press.

Seven alternating pairs against the query changes above, same setup and units.

| React workload | Allocated per iteration | Time per iteration | Faster pairs |
| --- | ---: | ---: | ---: |
| `type-multiline-notes` | 886 → 263 KiB | 0.520 → 0.461 ms | 6/7 |
| `type-search-filter` | 454 → 386 KiB | 0.695 → 0.619 ms | 7/7 |
| `tab-radio-groups` | 248 → 147 KiB | 0.207 → 0.151 ms | 7/7 |

Heap after GC changed by less than 0.1 MiB. Short edits were mixed. `fill-10-submit`
ran faster (7.05 → 6.82 ms) with higher estimated allocation (4.33 → 4.53 MiB).
`edit-labelled-fields` went from 0.790 to 0.806 ms.

**Optional attributes and mounted forms** (2026-12-11). Removing an attribute now closes
the gap in place. The next append reuses the slot, a common case when React toggles a prop.
New elements still get exact-size lists. The ARIA and CSS queries that depend on both
document and stylesheet versions share one pair of version numbers per node. This reduces
`NodeCache` from 16 fields to 10. The name precheck also looks for `aria-label` and
`aria-labelledby` in one pass.

Medians over seven alternating pairs of fresh processes against `3a9c8e44`, including
the query and input changes above. The React check rerendered the same 1,000 keyed
buttons with alternating `disabled` and `aria-busy` props using `ctrl-dom-full`.

| Workload | Allocated per iteration | Time per iteration | Faster pairs |
| --- | ---: | ---: | ---: |
| `dom/attr-toggle` | 204 → 91 KiB | 0.089 → 0.084 ms | 6/7 |
| `react/optional-props` | 1,969 → 1,853 KiB | 2.044 → 2.054 ms | 3/7 |
| `react/icon-button-queries` | 12.7 → 13.0 KiB | 0.177 → 0.169 ms | 4/7 |
| `react/styled-form-rerender` | 1,673 → 1,613 KiB | 2.569 → 2.525 ms | 3/7 |

With stock Testing Library on all three DOMs, `react/optional-props` took 2.02 ms on
`ctrl-dom`, 4.30 ms on happy-dom and 4.36 ms on jsdom (three samples, 10 warmups,
30 iterations). The attribute change reduced allocations. React rerender times
overlapped with main.

To check retained memory, each worker rendered a 5,000-row React form with a label,
textbox and delete button per row, queried the last textbox by name and all buttons
by role, then ran `cleanup()`. After two GCs at each step, heap above a warmed baseline
was 34.33 → 33.66 MiB while mounted and 0.48 → 0.49 MiB after cleanup. In three longer
pairs of `react/mount-unmount-churn` (100 warmups, 2,000 iterations), heap growth
after GC stayed around 0.21 KiB per mount on both builds.

Across three more pairs of Base UI `all` with seven shared workers, median peak
process-tree RSS was essentially unchanged (2,974 → 2,975 MiB). Wall times overlapped
(6.7–7.4 s on main, 6.6–7.0 s here). Each run had one or two focus failures. Popover
failed on both builds. Toast failed once here and passed three reruns of that file
on each build.

**Indexed collections on Bun** (2026-12-15). Adding a numeric getter to a prototype after
creating its first instance slowed unrelated arrays in the same process. In a standalone
reproduction, shifting 2,000 objects off an array went from ~0.04 ms to ~5.3 ms after
`Object.defineProperty(C.prototype, 0, { get() { return 1 } })` following `new C()`.
Defining the getter first kept the fast path even after adding more indices.

Bun now installs index zero before the first collection instance. The other getters
still install on demand. Computed NodeLists use the table on their shared prototype.
Five alternating pairs of fresh processes ran `dom/live-children` with 8 warmups and 25
iterations. Times are medians [min–max] in ms for 1,000 front removals. Memory is median
post-GC heap and peak RSS in MiB.

| Runtime | Before | After | Heap | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| Bun 1.4.5 | 1.469 [1.411–1.562] | 0.083 [0.081–0.091] | 10.57 → 10.50 | 93 → 90 |
| Bun canary 398997924 | 1.370 [1.363–1.408] | 0.078 [0.075–0.082] | 10.73 → 10.65 | 87 → 85 |
| Node 26.15.0 | 0.127 [0.124–0.127] | 0.125 [0.123–0.127] | 22.61 → 22.63 | 145 → 149 |

On both Bun stable and Node, `react/form-100-rerender` and `react/fill-10-submit`
had overlapping timing ranges across builds.

**Large live `children` collections.** Clearing a removed head slot and advancing the
start index avoids shifting the array for every `children[0].remove()`. Named and
iterator reads also honor the offset, so mixing reads with removals does not
reintroduce copying. Seven alternating pairs of fresh processes on Node 26.15.0:

| Workload | Before, ms [min–max] | After, ms [min–max] | Post-GC heap, MiB | Peak RSS, MiB |
| --- | ---: | ---: | ---: | ---: |
| 1,000 front removals | 0.192 [0.163–0.227] | 0.188 [0.143–0.216] | 22.82 → 22.90 | 134.7 → 135.1 |
| 16,000 front removals | 17.75 [17.46–18.54] | 2.09 [2.00–2.25] | 28.26 → 28.27 | 190.6 → 190.2 |
| 4,000 mixed-read removals | 0.412 [0.377–0.452] | 0.383 [0.355–0.413] | 23.98 → 24.01 | 154.6 → 154.0 |

The 16,000-element case was 87–89% faster in every pair. The two smaller cases
had overlapping ranges, as did the 1,000-row keyed React list and the 100-field
React form rerender. This is a large-collection fix, not a general render speedup.
An isolated 49-child churn loop took 1.35 → 1.45 ms per 10,000 remove-and-append
pairs, with overlapping ranges. On Bun 1.3.1-canary.23 (five alternating pairs),
16,000 removals took 2.04 [1.88–2.15] → 1.43 [1.42–1.52] ms; median
post-GC heap and peak RSS were 41.8 → 39.1 MiB and 189.5 → 185.5 MiB.

**Live child collections** (2026-12-11). An insert or removal before the last child
used to rewrite every `childNodes` index. Walking back from the new length lets an edit before a fixed
footer skip all the earlier rows. A separate cost showed up in `children[0].remove()`.
Each read rebuilt an array of the remaining elements because every removal invalidated
the document's snapshots. The parent now keeps an array of its direct child elements updated on
append and on removal from either end. Other edits discard it immediately.

Seven alternating pairs against the preceding changes on Node 26.15.0. Times and
estimated allocations are medians per iteration.

| Workload | Allocated per iteration | Time per iteration | Faster pairs |
| --- | ---: | ---: | ---: |
| `react/list-page` with `ctrl-dom-full` | 582 → 592 KiB | 1.096 → 0.522 ms | 7/7 |
| `dom/live-children` | 13,448 → 1.2 KiB | 6.779 → 0.129 ms | 7/7 |

With stock Testing Library, `react/list-page` took 0.519 ms on `ctrl-dom`, 0.772 ms on
jsdom and 0.851 ms on happy-dom (three samples each). The existing `react/keyed-list-1000`
workload reads `children` after reordering and showed no consistent speedup.

Across seven pairs of Base UI `all` with seven shared workers, median wall time went
from 6.5 s on main to 6.7 s here and median peak process-tree RSS from 2,943 to
2,994 MiB. Four pairs isolating the collection changes also had overlapping ranges
(2,896–3,024 MiB before, 2,917–2,987 MiB after). The smaller allocations in the
removal loop did not translate to lower peak memory for this suite. Both builds
had intermittent Popover focus failures. A separate run also failed a Toast focus
check that passed on rerun.

**Data grids, grouped pickers and article links** (2026-12-11). Reading each row's
position used to build a new array of all the rows. Now table and section positions
share the snapshots behind the live `rows` collections. Option indices and select
length can also reuse an existing `options` snapshot. Sequential reads check the
previous position and its neighbors before searching. Appending a row or cell
skips building a collection just to find the end.

The article's layout effect reads each link's origin and sets attributes on
external links. Each write used to make the next read search the whole document
for a `<base>`. Until a document creates or adopts one, the fallback URL or the
document clone's override is sufficient.

Medians per iteration from seven alternating pairs of fresh Node 26.15.0 processes
against the preceding live collection changes. React used `ctrl-dom-full`.

| Workload | Estimated allocation | Time | Faster pairs |
| --- | ---: | ---: | ---: |
| `react/grid-indices` | 11,558 → 275 KiB | 4.828 → 0.640 ms | 7/7 |
| `react/grouped-picker` | 128 → 18 KiB | 3.446 → 0.173 ms | 7/7 |
| `react/article-links` | 1,238 → 1,239 KiB | 2.739 → 0.789 ms | 7/7 |
| `dom/table-append` | 5,191 → 1,178 KiB | 1.529 → 0.333 ms | 7/7 |

The comparison with stock Testing Library used three samples per configuration.
Times are median milliseconds per iteration.

| Workload | `ctrl-dom` | jsdom | happy-dom |
| --- | ---: | ---: | ---: |
| `react/grid-indices` | 0.645 | 2.48 | 4.07 |
| `react/grouped-picker` | 0.181 | 0.417 | 0.467 |
| `react/article-links` | 0.796 | 6.32 | 6.97 |

The grid and picker exercise full position walks. In `react/select-project`, which
chooses a single option, the final seven pairs slowed from 1.061 to 1.114 ms.
With 40 warmups and 150 measured iterations across 13 pairs, medians were 0.773
and 0.764 ms. Heap size after GC barely moved across these React workloads.

**Sentry filter options** (2026-12-11). Sentry's search query builder and compact
select call `CSS.escape` for keys containing punctuation. Eight Jest files made
190,183 calls. Detector settings alone made 63,008 calls for 224 distinct keys.
The CSS namespace now remembers up to 256 changed results per active window for
keys of 2–64 code units. Unchanged identifiers skip the cache. When it fills,
new keys go through the serializer without evicting the earlier entries.

The same files often gave a list option ten attributes. The first six still
use exact-size arrays so a button toggling its fourth and fifth attributes
doesn't pay for spare capacity. Starting at the seventh, each copy reserves
one extra slot for the next append. This can retain one extra array slot on
a mounted element. At 16 attributes the existing `push` path takes over.

Seven alternating pairs of fresh Node 26.15.0 processes against `da145f69`,
20 warmups and 55 measured iterations per sample. The React row uses
`ctrl-dom-full`. Values are medians per iteration.

| Workload | Estimated allocation | Time | Faster pairs |
| --- | ---: | ---: | ---: |
| `dom/filter-keys` | 1,166 → 1.2 KiB | 0.303 → 0.180 ms | 7/7 |
| `react/filter-options` | 1,101 → 1,012 KiB | 0.912 → 0.880 ms | 7/7 |
| `dom/attr-toggle` | 91 → 91 KiB | 0.065 → 0.064 ms | 3/7 |
| `dom/build-1000-rows` | 1,712 → 1,712 KiB | 0.389 → 0.375 ms | 5/7 |

Replaying the eight files' key sequences with a fresh window per file took
9.37 → 6.17 ms and allocated 27.25 → 1.36 MiB after warmup (five pairs).
The cache favors repeated keys. In a separate loop of 200,000 distinct keys
containing punctuation, the misses increased time from 10.89 to 14.45 ms.
For 200,000 plain identifiers the time went from 2.75 to 3.20 ms.

The Sentry check combined `perf` with seven more files covering search query
builder, detector settings, widget visualization, spans, Discover, desktop
navigation and compact select. At the pinned `a1d17d5`, all six runs passed
1,474 tests with one skip across 44 files. Three alternating pairs used four
Jest workers and `ctrl-dom-full`. The medians were 25.34 → 24.75 s wall,
125.16 → 122.66 s CPU and 5,492 → 5,381 MiB peak process-tree RSS.
Summing V8's `total_allocated_bytes` deltas from environment setup through
teardown gave 66,087 → 65,554 MiB per run. All three pairs ran faster,
but the ranges overlapped and SearchQueryBuilder alone was flat. These
numbers cover a component-heavy sample of Sentry's frontend suite.

**Sentry SearchQueryBuilder** (2026-12-11). In the pinned
[drag selection hook](https://github.com/getsentry/sentry/blob/a1d17d5dab5f9a488790951e06ea924a6745d9f3/static/app/components/searchQueryBuilder/hooks/useSelectOnDrag.tsx#L204-L211),
cleanup removes `onMouseUp` under `mousedown`. The document's `mouseup` list grew
to 2,508 listeners in the 403-test file. A counter in the capture walk recorded
743,767 visits to long lists with no capture listeners. The existing index now
counts capture listeners so dispatch can skip that walk. The bubble phase
still invokes every registered callback. The upstream tests and hook are unchanged.

Seven alternating pairs against the filter-options build above, with 20
warmups and 55 measured iterations per process. Values are medians.

| Workload | Estimated allocation | Time | Faster pairs |
| --- | ---: | ---: | ---: |
| `dom/document-listeners` | 1.2 → 1.2 KiB | 0.247 → 0.192 ms | 6/7 |
| `dom/event-propagation-30` | 1.2 → 1.2 KiB | 0.015 → 0.016 ms | 1/7 |
| `dom/react-root-listeners` | 1,002 → 1,002 KiB | 0.165 → 0.165 ms | 3/7 |
| `react/pointer-release` | 139 → 140 KiB | 0.156 → 0.153 ms | 3/7 |

Across the same 44 Sentry files, all six runs passed 1,474 tests with one
skip. The three alternating pairs ran in 30.60 → 30.95, 26.23 → 27.93
and 25.96 → 25.82 s. Median CPU was 132.12 → 138.97 s, peak process-tree
RSS 5,296 → 5,453 MiB and cumulative allocation 66,123 → 65,135 MiB.
The long-list dispatch improvement didn't translate to a suite speedup.

**Clock experiment, dropped** (2026-12-11). React read the virtual clock
millions of times across Jest's VM boundary in SearchQueryBuilder. V8 allocated
about 206 MiB of boxed numbers returning timestamps. Reusing each timestamp
for 125 µs reduced `dom/performance-now` from 2.194 to 1.765 ms and 1,564 to
1.2 KiB per 100,000 reads (seven pairs). Timer deadlines retained full precision.

Five alternating pairs on the same 44 Sentry files compared that experiment
plus the listener shortcut with the filter-options build. Total allocation
fell in all five pairs (median 65,736 → 64,314 MiB), but median wall time
rose from 25.09 to 26.94 s, CPU from 126.09 to 126.75 s and peak process-tree
RSS from 5,469 to 5,675 MiB. The experiment won two of five wall-time pairs.
Kept the VM benchmark and the original clock precision.

**Sentry stack traces and grids** (2026-12-11). A profile of 12 Sentry files
covering stack frames, variable trees, grids, Markdown, breadcrumbs and tags
attributed about 14 MiB to `Node` construction. Each node now uses one string
slot for its element ID or character data and one reference for the namespace
and prefix. Unprefixed HTML, SVG, MathML and null namespaces share fixed pairs.
For SVG names in the interface registry, `createElementNS` can use that lookup
for both validation and construction when no options are supplied.

Holding 100,000 detached nodes of one kind across forced GCs on Node 26.15.0
gave 208 → 192 B per div, text node, SVG path or custom element and
224 → 208 B per unprefixed attribute. A prefixed HTML element went from
232 to 256 B because it needs its own namespace pair. No document-provided
names are cached. A prototype using a weak map for prefixes nearly doubled
HTML `nodeName` read time after the first prefixed element in the worker.

Seven alternating pairs against the local build with the listener change
above, 20 warmups and 55 measured iterations per sample. The React workloads
use `ctrl-dom-full`. The first three rows include the SVG shortcut. The
remaining rows isolate the node layout change.

| Workload | Estimated allocation | Time | Faster pairs |
| --- | ---: | ---: | ---: |
| `dom/svg-icons` | 822 → 759 KiB | 0.248 → 0.151 ms | 7/7 |
| `react/stack-trace` | 2,838 → 2,797 KiB | 1.834 → 1.806 ms | 4/7 |
| `react/icon-button-queries` | 11.6 → 11.6 KiB | 0.126 → 0.130 ms | 3/7 |
| `dom/create-4k` | 1,087 → 1,024 KiB | 0.104 → 0.110 ms | 3/7 |
| `dom/build-1000-rows` | 1,712 → 1,649 KiB | 0.377 → 0.377 ms | 2/7 |
| `dom/deep-clone` | 1,455 → 1,393 KiB | 0.189 → 0.188 ms | 4/7 |
| `dom/innerhtml-250` | 224 → 212 KiB | 0.125 → 0.124 ms | 4/7 |
| `dom/mutation-query` | 148 → 148 KiB | 0.140 → 0.151 ms | 2/7 |

All six runs passed 301 tests at Sentry `a1d17d5` with two Jest workers and
`ctrl-dom-full`. Three alternating pairs gave medians of 4.45 → 4.04 s wall,
11.01 → 10.40 s CPU, 1,453 → 1,441 MiB peak process-tree RSS and
5,786 → 5,732 MiB cumulative V8 allocation. Wall time improved in two of
three pairs and the ranges overlapped. A separate four-worker check of the
44 files above passed 1,474 tests with one skip.

Three fresh processes per configuration with the default workload settings
gave these median times on Node 26.15.0 and React 19.3.1. The React row uses
`ctrl-dom-full`, the DOM row uses `ctrl-dom`.

| Workload | @ctrl/dom | jsdom 31.2.0 | happy-dom 21.0.4 |
| --- | ---: | ---: | ---: |
| `react/stack-trace` | 2.23 ms | 6.81 ms | 10.0 ms |
| `dom/svg-icons` | 0.145 ms | 1.90 ms | 3.09 ms |

**What React does to our objects** (2026-11-09). Inspector heap sampling including collected
objects (`bench/worker.ts`, `ctrl-dom-full` React workloads): DOM 14% of mount allocation,
react-dom 47%, react 19%.

- On every `render()`, `createRoot` adds 142 listeners to a new container: 142 DOM records
  (9 KB plus slots) and 142 React bound functions. `reusableContainers` (packages/react/src/pure.ts)
  reuses a render-created container after `cleanup()` removes it if it still matches a new
  `<div>`. React skips registration. Warm three-element render + unmount: 18.8 → 12.8 µs.
- React's `trackValueOnNode` led form mount allocation (15%). Its own `value`/`checked`
  accessors on inputs and textareas force V8 dictionary mode. With 17 own state fields, a
  tracked input cost 2,238 B and wrapper reads 168 ns, vs 390 B and 27 ns untracked. One
  state object (html/forms/control-state.ts) cut this to 1,245 B and 100 ns.

Both changes in `react/mount-unmount-churn` (20-field form, two equal-path worktrees, 7 pairs):
0.381 → 0.348 ms (ratios 0.89–0.94), 0.345 → 0.290 MB allocated per mount. Other React rows
stayed within A/A spread: one mount per iteration or no `cleanup()`. At this point one
listener still needed slots up to the event type id (~600 B for React's non-delegated `invalid`
on each input). Attribute adds still copy the array (see “Quadratic loops”).

**Forms, per operation** (2026-11-09). Scratch probe: warm 20- and 200-field React forms on the
environment clock, timing user-event, queries, matchers and form APIs. Our CPU profile was flat.

- Empty turns (`await new Promise(setImmediate)`) cost ~12.6 µs on macOS with or without our
  clock (libuv polls I/O each turn). User-event yields between actions and after each call,
  and Testing Library's asyncWrapper drains again. Two to four turns took half of
  `user.click()` and nearly all of `user.clear()`. `loopTurn` (window/clock.ts) drains microtasks
  fully and skips the turn when idle (only clock immediate, baseline I/O, no timer due),
  with a real turn at least every 1 ms.
- Upstream `toHaveFormValues` ran `querySelectorAll('[name="…"]')` per control. Grouping by name
  in one walk: 23 → 16 µs at 20 fields, 1.4 ms → 76 µs at 200, 33 → 0.36 ms at 1,000.
- User-event's `isDisabled` climbs to the root for every event target, reading
  `parentElement`, `tagName` and `hasAttribute` on wrappers through the `<form>` Proxy.
  It now walks node records.
- `fireEvent.change` on one field grows with form size (38 → 84 µs). React walks the fibers
  and reads `performance.now()` ~three times per fiber in development. The native read behind
  our clock takes 14% of the workload.
- `getByLabelText` used a second `aria-label` walk and checked each element for labelability
  before looking it up among labeled controls. One walk: 40 → 36 µs at 200 fields.

| Operation | `loopTurn`, 20 fields | `isDisabled` on node records |
| --- | ---: | ---: |
| `user.clear` | 33.6 → 7.8 µs | |
| `user.click` checkbox | 77 → 27 µs | 25 → 21 µs |
| `user.click` submit | 82 → 32 µs | |
| `user.type` one character | 159 → 95 µs | 85 → 69 µs |
| `user.selectOptions` | 155 → 93 µs | |
| `user.tab` | 105 → 68 µs | 73 → 53 µs |

**Mounted inputs.** Heap per element of 5,000 mounted in React dev, fibers included:
`<span>` 1,677 B, `<input>` 4,082 B. React adds a non-delegated `invalid` listener to each
input, select and textarea. Its event type id array with V8 growth slack cost 513 B of the
difference. Targets with few types now store `[id, head]` pairs. The wrapper dictionary cost
384 B of the difference (32 entries for 12 own properties). Deferring four rarely used fields
gives 16 entries for 8 properties. New heap: input 3,226 B, textarea 3,957 → 3,100 B, select
2,597 → 2,090 B. React's tracker and the dictionary forced by its accessor account for the rest.

At this point `getByLabelText` rebuilt label associations and every label's text per call
(6.4 µs at 20 fields, 36 µs at 200 vs 2.5 and 16 µs for named `getByRole`).
`form.elements.namedItem` scanned controls, `user.tab` still needs all focusable elements, and
the `<form>` Proxy's `get` trap costs ~1% of user-event CPU. After the changes the profile is
flat, led by `dispatch` at 3%.

**Forms, worst cases** (2026-11-09). Scratch probe:

- Root state rerenders every field per keystroke, with variants for whole-form validation
  and an error element per field, or an inline style object per field (20 vs 200 fields).
- Input or textarea typed to 500 characters, pasted 10,000 and edited at 10,000.
- 1,000-option select, 500-radio group, 500 controlled checkboxes toggled together.
- Five-control form among 10,000 other nodes, with and without ID.

Cost scaled at most linearly. Typing cost 33 µs per character at 20 and 500. Whole-form
rerenders cost 65–70% React and 8–12% ours. A 200-field keystroke takes 1.8 ms, nearly all
React rendering 200 fields.

- **Radio `name`.** react-dom's `updateInput` clears and restores `name` on each update.
  Removing and reinserting in the per-name `Document[$radios]` array moved 250,000 elements
  for a 500-radio rerender, 8% of a click's CPU. Sets cut our share 21% → 16%.
- **Radio query.** The update also runs
  `document.querySelectorAll('input[name="…"][type="radio"]')`. Click cost was 159 µs at 100
  nodes and 298 µs at 10,000, where the walk took 32%.
  `elementsOfType` (selectors/index.ts) limits a document query with a typed subject to that
  type. Its tree-version stamp survives attribute and state changes. Click: 183 µs.
- **Forms with IDs.** Most forms have IDs and walked the whole tree per document version
  because a `form` attribute anywhere can name them. `Document[$formAttrSeen]` records whether
  any element has had one. Before that, only the form subtree needs walking.

| After mutation on the 10,000-node page | Time |
| --- | ---: |
| `form.elements` | 119 → 1.7 µs |
| `checkValidity()` | 113 → 3.2 µs |
| `new FormData(form)` | 115 → 2.7 µs |
| `await screen.findByRole("form")` (promise resolution looks up named property `then`) | 116 → 0.8 µs |

Left alone: validation reads attributes across 200 fields per keystroke (12% ours), and React
sets `selected` on every option when rerendering a 1,000-option select.

**React's development build and Bun** (2026-12-15, Bun 1.4.5, React 19.3.1).

Bun keeps its native `Object.defineProperty` during `installGlobals`. The V8 optimization
below adds a wrapper call and a private field for keyed props. In a focused test mounting
150 keyed inputs 600 times, keeping React's own accessors reduced median time from 138 to
123 ms on stable and from 124 to 110 ms on canary 398997924.

The broader workloads saw smaller changes. Seven interleaved pairs of fresh processes ran
the old and new builds with `ctrl-dom-full`, 10 warmups and 35 verified iterations each.
Times are medians [min–max] in ms. Memory columns show median post-GC heap and peak RSS
in MiB, shared → native. The timing ranges overlap for all four workloads.

| Workload | Shared | Native | Heap | Peak RSS |
| --- | ---: | ---: | ---: | ---: |
| `react/keyed-list-1000` | 4.61 [4.54–4.70] | 4.62 [4.57–4.69] | 13.99 → 13.91 | 163 → 162 |
| `react/form-100-rerender` | 1.88 [1.82–1.97] | 1.84 [1.77–1.85] | 12.45 → 12.43 | 158 → 157 |
| `react/fill-10-submit` | 3.08 [3.03–3.21] | 3.04 [2.98–3.12] | 15.51 → 15.48 | 143 → 147 |
| `react/optional-props` | 1.34 [1.27–1.37] | 1.28 [1.24–1.39] | 13.20 → 13.06 | 135 → 131 |

**React's development build and V8** (2026-11-21, React 19.3.1, Node 26.13.1).
`node --expose-gc --log-ic --log-deopt --logfile=<file>
--no-logfile-per-isolate bench/worker.ts <workload> ctrl-dom-full`
logs megamorphic loads that miss V8's stub cache and fall back to the runtime as `N,N`.
Resolve `pc` via `code-creation`. No deopt loop or steady-state megamorphic misses caused by
our code. React caused 749,392 misses in 160 `react/fill-10-submit` iterations: 684,300 in
react-dom and 53,000 in our DOM and user-event.

- **`key` warning getter.** `defineKeyPropWarningGetter` (react.development.js and both JSX
  runtimes) creates a `key` getter closure per keyed props object. V8 keeps one accessor pair
  per map transition. The second object of a shape goes dictionary-mode
  ("TransitionToDifferentAccessor") and `Object.freeze` copies its map
  ("SlowCopyForPreventExtensions"). Keyed props each get a map (`%HasFastProperties` false,
  `%HaveSameMap` false, 99,200 maps), so each react-dom read (`children`, `ref`, `is`,
  `dangerouslySetInnerHTML`, `contentEditable`, `hasOwnProperty`) misses. Their maps evict
  others from the stub cache, including `event.type`, `init.bubbles` and `target.dispatchEvent`.
  `installGlobals` wraps realm `Object.defineProperty` (window/shared-accessors.ts) to share
  one getter before the first keyed element takes the transition. A private field on each props
  object supplies React's getter for the same warning. Remaining misses: 11,018, all at startup.
  Plain Node creation + six reads: keyed 1,044 ns, unkeyed 508 ns, shared getter 760 ns.
  Vitest, 40 `fireEvent.change` on a keyed 60-field form: 21.7 → 19.4 ms.
- **Value tracker** (see “What React does to our objects”). One accessor pair for every input
  and textarea uses React's attributes. Defining it enumerable initially normalizes on
  React's second call. `ControlState` holds React's closures. Heap per element across 5,000
  React mounts of each type, fibers included: `<input>` 3,039 → 2,445 B, `<textarea>`
  2,788 → 2,172 B, checkbox 2,838 → 2,155 B, keyed `<span>` 1,896 → 1,699 B (key getter).

Both changes toggled in one tree, 7 pairs, no `console.createTask` (as under a runner):

| Workload | Time (ms) |
| --- | ---: |
| `react/keyed-list-1000` | 5.03 → 3.94 |
| `tab-radio-groups` | 0.421 → 0.348 |
| `select-project` | 1.15 → 0.99 |
| `form-100-rerender` | 5.85 → 5.29 |
| `form-10-getByRole` | 0.444 → 0.397 |
| `fill-10-submit` | 8.70 → 8.10 |
| `mount-unmount-churn` | 0.303 → 0.282 |
| `form-20-rerender` | 1.40 → 1.32 |
| `type-search-filter` | 0.817 → 0.767 |
| `pointer-release`, `edit-labelled-fields`, `validate-named-fields` | unchanged |

The win is for keyed list and form rerenders. Sentry `perf` stayed within spread (ctrl-dom-full,
three interleaved pairs, CPU 62.5 and 62.0 s, wall 12.3 → 12.0 s, 665 passed both ways).
Only 141,571 of its 23.0 million `Object.defineProperty` calls define a key getter. Base UI
`interactions` also stayed flat (three pairs, CPU 118.8 and 119.0 s).

- **Owner stacks.** `createElement`/`jsxDEV` capture `Error("react-stack-top-frame")` per
  element (1.2 µs of an unkeyed element's 1.7 µs). `prepareFreshStack` resets
  `recentlyCreatedOwnerStacks` after 1 s of `performance.now()`, capping captures at 10,000/s
  and cost at 12 ms per worker second. Short bench samples capture all 5,168 elements in
  `form-20-rerender` and 10% of 100,150 in `keyed-list-1000`. Skipping captures saves 6–29%
  per iteration and nothing on a long file. Pinning the counter with an accessor forces
  `ReactSharedInternals` into dictionary mode (+5–11% where the limit was already reached).
- **Node console.** `console.createTask` and `console.timeStamp` exist only on Node's global
  console, so Vitest and Jest's `new Console()` skip the task per element (9–13% of React
  workload iteration time), timestamp per component and `performance.measure` with detail
  Node structured-clones (1.2% of `fill-10-submit`) and keeps on the performance timeline.
  `installGlobals` hides both without a debugger (window/devtools-console.ts), affecting
  `@ctrl/dom/register` in node:test and runners with console interception off. Plain Node
  register, 20-field form rendered and rerendered three times: 0.38 → 0.30 ms.
  bench/worker.ts deletes both for all configurations. Rows before 2026-11-21 include the
  extra React time and cannot be compared with later rows.
- **Remaining element cost.** `ReactElement` calls `Object.defineProperty` five times and
  `Object.freeze` twice: 12.6% of `fill-10-submit` without key getters and owner stacks, and
  23.0 million calls in Sentry `perf` (~4.6 million elements). Same native work on jsdom.

**Real suites after those changes** (same day, 336bb8f):

- Base UI `interactions`, ctrl-dom-full, one profile per worker (153 files, 68.6 s sampled):
  ours 11.1%, including 1.3 points of React native `defineProperty` charged to the wrapper
  in shared-accessors.ts. `sharedAccessor` itself is 0.14%, nothing else of ours above 0.15% self.
- Sentry `perf`, one worker (37.9 s sampled): ours 12.6%, including 7.6 points of that
  native work under the isolation.ts guard. Next is virtual `Date` at 0.4%, nothing else
  above 0.15%. At its floor: `new Date(ms)` 59 ns vs native 50 ns, no args 68 vs 54 ns.
  Selecting the native call by arity instead of spreading measured the same.
- React's five `defineProperty` and two `Object.freeze` calls cost 430 ns per element in
  the main realm and Jest's `DONT_CONTEXTIFY` realm, vs 920 ns in a contextified realm that
  resolves each `Object` through sandbox interceptors. Wrapper +22 ns, guard +35 ns per element.

| Base UI entry point | Share |
| --- | ---: |
| React inline style writes | 0.76% |
| Computed style reads | 0.54% (`isOverflowElement` in floating-ui: 152 of 368 ms) |
| Environment `setup` | 0.65% |
| Testing Library queries | 0.52% |
| First `element.style` | 0.37% (1.4 ms per file) |

Every react-dom import probes `document.createElement("div").style` for vendor prefixes
(`buildTable` 0.27 ms, defining 1,700 accessors 0.7 ms, their names 0.26 ms). On-demand metadata
and simpler definitions cut the first `element.style` 1.65 → 1.28 ms (bundle, warm compile
cache). V8 still defines 1,700 dictionary accessors (0.4 ms) and their 1,400 closures. A lazy
prototype-chain Proxy would trap every new index or field store in `set`.

**Outliers of ours, by workload** (same day, `--cpu-prof-interval 100`, at least two seconds
of steady state each). None justified its change:

- `validate-named-fields`: `form.elements.namedItem` scanned controls (21% inclusive). Forms
  with ≥32 controls index ID/name at the second lookup (Blink's NamedItemCache), stamped by
  `id`/`name` changes. `updateInput` cleared and restored `name` each keystroke, rebuilding the
  first index attempt (0.40 → 0.43 ms). Now `noteNameChange` (attributes.ts) defers counting
  "" and cancels on restoration for the same element, unless a lookup or removal intervenes.
  Row 0.387 → 0.297 ms, ~5 ns per `id` or `name` write (`dom/build-1000-rows` +1%, within spread).
- `select-project`: `settleFlatOptions` walked options on each React append (6% self,
  65 µs for 250 options). Deferring to first read went stale (one local test, three WPT)
  because `_selectednessNow()` settles the select only for an option with unknown selectedness. Shipped
  `_childrenChangedSteps` (HTMLSelectElement.ts) skips the walk for one unselected append to
  a drop-down with a selected option if no selectedness changed anywhere since. 0.90 → 0.86 ms.
- `click-remove`: `compact` (traversal/live.ts) took 6% self. Removing a node a range touched
  scans every registration, and a WeakRef clears only in major GC. `retireLiveRange` retires
  replaced Selection-created ranges never returned by `getRangeAt()`. User-event mouse
  selection uses `setBaseAndExtent` in selectBoundaries.ts to avoid a cloned range per press
  and pointer move. Callers' ranges and one mouse range per press stay registered until GC.
  `removeChild` after 1,000 caret moves: 36 → 0.8 µs, after 5,000: 139 → 0.4 µs.
  Rows held fewer ranges and barely moved: `click-remove` 1.667 → 1.640 ms,
  `drag-text-selection` 0.813 → 0.801 ms.
- `tab-radio-groups`: `pruneRadioGroups` 13% self, `isDisabledImpl` 8% climbing for each of
  400 radios. Climb only for checked radios: 3%, row 0.318 → 0.308 ms.
- `edit-labelled-fields`: `buildLabelMap` (5% self) rebuilt ByLabelText's associations on
  every keystroke via the document version. Stamp with tree version and
  `Document[$labelsVersion]` (`id`, label `for`, input becoming hidden, form-associated
  custom element upgrade). The map survives typing and class changes. Row 0.976 → 0.881 ms.
- `styled-form-rerender`: ~20% cascade. Class or tree changes invalidate all records.
  `currentStyleVersion` reads window size per record (2%) because tests replace
  `innerWidth` with `Object.defineProperty`, bypassing any write hook.
- `type-multiline-notes`: regex `normalizeNewlines` took 14% of the profile, mostly untimed
  mount. For a clean textarea value, reads join and normalize child text, and setters read
  the old value. Cache last string and result (already held by text node and control).
  426 → 160 ms of a 2.4 s profile. Timed row flat (0.551 → 0.543 ms), since its ten
  keystrokes write text with no CR left.

Role, inaccessibility and accessible name caches (packages/aria) still use document version.
Role can depend on name (`section`, `form`), and inaccessibility on computed styles fed by
form state via `:checked` and similar selectors. A narrower stamp must rule out all selector
and name sources to avoid stale query results. Recompute after mutation: ~30 ns per element.

Dropped:

- User-event's two `Object.defineProperty` calls per event with a behavior: 0.45% of `fill-10-submit`.
- `replaceAll` for `normalizeNewlines`: 27 vs regex 22 µs over 1,000 CRLF lines.
- Defining CSSStyleDeclaration accessors in one `Object.create(proto, descriptors)`: 3.1 vs 1.5 ms.
- `buildTable` keyed misses: 0.06 ms per worker.
- Megamorphic wrapper `[$impl]` loads: the symbol is each wrapper's first descriptor, so
  loads never reach the runtime.

**All three suites, per file and per worker** (2026-12-08 at 53f8f5a, published build, Node
26.14, 250 µs sampling). Base UI `all` in ctrl-dom-full with one profile per test file
(`--profile`, downstream/base-ui/profile-environment.ts, 358 files); Sentry `perf` and React Aria
`all` in jsdom and ctrl-dom-full with one per Jest worker (`NODE_OPTIONS=--cpu-prof`).

- Ours is 11.4% of sampled CPU in Base UI, 9.8% in Sentry and 10.4% in React Aria. On the same
  files, react-dom, emotion, React Aria's and Sentry's own code run at 0.91–1.04× their jsdom
  time.
- No outlier files: our per-file share in Base UI has a median of 19% and a p90 of 22%, and it
  scales with react-dom's work (log-log slope 0.98).
- jest-resolve is 7.5% of Sentry ctrl-dom-full, 73% of it in each worker's boot and first file:
  cold resolution per worker. Jest 30 resolves through unrs-resolver, which takes no
  `packageFilter`, so a harness `packageFilter` that deletes `exports` never reached @ctrl/dom
  (downstream/react-aria/HARNESS.md).

What the profiles found per Vitest file, each now gone:

| cost | per file | change |
| --- | ---: | --- |
| Node's ESM loader running cjs-module-lexer over react-dom-client.development.js (1.2 MB), which `@ctrl/dom/react` imported | ~2.8 ms | required with `createRequire` (react/pure.ts), as stock @testing-library/react does |
| rolldown's ~260 getters for src/index.ts's own namespace, each compiled when tagInterfaces reads it | 0.8–1.0 ms | postbuild passes `registerDomNamespace` a plain object (`plainDomNamespace`) |
| the process's first finite Date, built by the virtual Date's install | 0.4–1.3 ms | its scratch date starts invalid (window/clock.ts) |

And per call:

- Inline-styled elements that declare no `display` (positioned popups, CSS-variable props,
  virtualized rows) took the full cascade in `isDisplayNone`/`computedDisplay`; they take the
  rule-index shortcuts now. `checkVisibility` skips the `content-visibility` cascade when no
  sheet exists.
- User-event's jsdom-26 `PointerEvent` stand-in (the Jest environment's default profile) ran
  upstream's initializers: ~30 `Object.defineProperty` getters per event, leaving each in
  dictionary mode. It is built natively with prototype getters now: 0 defineProperty calls.
- Custom queries (MUI's `createRenderer` passes ~50) bound into `{}` one computed key at a time
  ended in dictionary mode, and `render()` copied them out the slow way; they are bound into a
  spread copy now.
- The CommonJS bundles' self-requires are relative (above), which also lets `preset: "@ctrl/dom"`
  load its subpaths under a resolver that drops `exports`.

Measured together: dist trees of two equal-path worktrees (53f8f5a and the change) swapped into
the same checkout, base and head alternating, `run.ts --no-build`, ctrl-dom-full, medians of
paired ratios:

| suite | pairs | wall | CPU |
| --- | ---: | ---: | ---: |
| React Aria `all` | 3 | −5.7% (10.6 → 10.0 s) | −2.7% |
| Base UI `all` | 3 | −2.4% | −0.3% |
| Sentry `perf` | 3 | −0.9% | −0.4% |

`bench:compare`: `startup/first-render` 87.2 → 82.8 ms (−3.7%), the rest within spread. Allocation
per iteration of `fill-10-submit` read +1–3% for the user-event change alone and the CSS change
alone alike, against base medians that themselves range 4.40–4.57 MB.

## CSS (2026-11-09)

Scratch probe: sheet parsing and first cascade, `getComputedStyle` on 200 elements after a
class change under 200 and 5,000 rules (class, Tailwind-like `@media`, descendant/`:is`/`:not`),
custom properties, `getAllByRole` and `toBeVisible` under 1,000 rules, inline writes and
`insertRule`. Cascade cost stayed 132 µs for 200 elements at both sheet sizes.
`var()` with 2,000 custom properties on `:root` costs 1.7 µs per element.

- **Parsing.** A sheet cost 2.1 µs per rule (10.5 ms per loading file for 5,000 class rules).
  Two thirds went to declarations: tokenize values, normalize, expand shorthands, build blocks.
  Most rules never match. Like Blink, defer declaration-only blocks as text (`flatBlockEnd`
  in css/parser.ts, `CSSStyleRule[$block]`) until a `style`/`cssText` read or first cascade
  match (`IndexedRule.owner`). Selectors remain the cost.
  - 5,000 class rules: 10.5 → 3.8 ms.
  - 5,000 Tailwind-like rules with `@media`: 23.2 → 14.6 ms.
  - First computed style after a new 5,000-rule sheet: 16.5 → 8.9 ms.
- **Computed style invalidation.** Document-version stamps forced visibility checks to
  recascade after any mutation, even text updates or `aria-expanded` flips. css/style-deps.ts
  preserves records for text changes between non-empty strings and `aria-*`/`data-*` absent
  from indexed selectors. Attribute checks start at the first cached record: checking earlier
  cost `dom/attr-revisions` 24%. Other attributes, tree changes and form state still invalidate
  everything because they can feed selectors and pseudo-classes.
  - After one benign change under 1,000 rules: `getAllByRole("button")` over 500 rows
    776 → 87 µs, `toBeVisible` on a button 100 levels deep 104 → 21 µs.
  - `dom/computed-style-mutation`: 0.237 → 0.125 ms and 0.70 → 0.18 MB allocated (9 of 9 pairs).

### Parser and query buffers on Node.js (2026-12-16)

Node.js 26.15.0 on an Apple M4 Max. Main (`44f6695c`) and the PR ran identical workloads
in fresh processes. Times are medians of process medians [min–max]. Memory columns show
main → PR. Allocation estimates exclude typed array backing stores. Heap is measured
after two forced collections with the fixture still live. RSS is the process peak.

The DOM rows use ten pairs with alternating build order. The DOM bundle was unchanged
when the query index was removed. The React rows rotate build order over 12 rounds
for the first five query workloads and nine rounds for the three form workloads.

| Workload | Warmups / runs | Main (µs) | After (µs) | Time change | Allocated (KiB) | Heap (MiB) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `dom/innerhtml-article` | 15 / 50 | 369.9 [348.0–383.0] | 321.6 [289.2–334.3] | -13.1% | 977.3 → 564.6 | 19.75 → 19.69 | 139.8 → 139.3 |
| `dom/innerhtml-svg` | 15 / 50 | 474.8 [433.3–489.0] | 378.9 [343.3–402.1] | -20.2% | 1141.8 → 553.1 | 19.56 → 19.56 | 139.6 → 131.7 |
| `dom/innerhtml-250` | 25 / 75 | 101.6 [96.2–117.0] | 106.4 [90.0–110.1] | +4.7% | 212.4 → 201.2 | 19.21 → 19.21 | 122.9 → 121.1 |
| `dom/stylesheet-selectors` | 10 / 28 | 2004.5 [1944.7–2139.5] | 1786.9 [1685.1–1837.6] | -10.9% | 9465.9 → 4779.0 | 23.13 → 22.26 | 265.2 → 239.1 |
| `dom/selector-siblings` | 35 / 100 | 887.8 [848.0–1147.9] | 19.1 [18.5–22.2] | -97.8% | 1.4 → 103.0 | 19.06 → 19.06 | 114.8 → 115.0 |
| `dom/selector-siblings` | 250 / 200 | 924.8 [911.2–988.3] | 17.8 [15.7–18.5] | -98.1% | 1.1 → 1.1 | 19.07 → 19.06 | 115.9 → 115.9 |
| `dom/selector-warm` | 50 / 200 | 18.9 [16.5–21.1] | 18.7 [16.1–19.4] | -0.9% | 73.5 → 73.5 | 19.11 → 19.12 | 117.1 → 117.7 |
| `dom/mutation-query` | 35 / 100 | 131.1 [123.0–140.1] | 128.5 [110.7–133.2] | -2.0% | 147.5 → 76.3 | 19.20 → 19.21 | 117.0 → 117.9 |
| `dom/role-selector-query` | 35 / 95 | 231.2 [215.0–250.5] | 215.1 [210.3–221.1] | -7.0% | 261.8 → 131.4 | 19.78 → 19.80 | 130.3 → 121.4 |
| `react/text-queries` | 40 / 120 | 163.1 [157.9–184.0] | 55.2 [48.8–59.0] | -66.1% | 24.8 → 20.9 | 18.48 → 18.49 | 114.7 → 114.3 |
| `react/text-queries-after-edit-3` | 40 / 120 | 109.8 [97.5–115.4] | 73.7 [68.7–80.7] | -32.9% | 52.5 → 7.3 | 18.48 → 18.52 | 120.9 → 113.7 |
| `react/text-queries-after-edit-10` | 40 / 120 | 207.9 [198.4–228.0] | 100.3 [85.2–109.6] | -51.8% | 68.9 → 20.5 | 18.52 → 18.54 | 120.6 → 115.3 |
| `react/attribute-queries` | 35 / 100 | 257.5 [230.1–275.9] | 28.0 [25.4–31.5] | -89.1% | 17.4 → 14.2 | 18.19 → 18.22 | 114.3 → 114.5 |
| `react/label-queries` | 35 / 100 | 369.2 [349.9–411.6] | 42.6 [41.0–47.9] | -88.5% | 95.7 → 12.6 | 18.24 → 18.28 | 120.5 → 114.3 |
| `react/form-10-getByRole` | 35 / 95 | 253.6 [242.6–262.3] | 257.9 [246.5–263.8] | +1.7% | 264.7 → 262.8 | 20.37 → 20.37 | 124.5 → 126.1 |
| `react/edit-labelled-fields` | 10 / 30 | 832.3 [791.3–872.3] | 844.3 [800.8–892.2] | +1.4% | 496.9 → 496.7 | 18.63 → 18.65 | 113.5 → 113.3 |
| `react/styled-form-rerender` | 10 / 25 | 1599.4 [1500.0–1892.2] | 1479.7 [1411.2–1704.3] | -7.5% | 1185.6 → 1189.3 | 22.08 → 20.73 | 140.6 → 126.3 |

Sibling checks finish sooner with either warmup length. Estimated allocation rises
from 1.4 to 103 KiB per batch with 35 warmups and is 1.1 KiB on both builds with 250.
The ranges for plain rows and warm selectors overlap.

#### Cost of the string index

Each row uses a mounted 200-row tree. The edit cases change one label before each
batch. The indexed build (`5fd610a7`) used a suffix hash and a `Uint16Array` to narrow
exact matches. The plain scan removes just that index. The final scan also checks
the last character before comparing equal-length strings and reuses a buffer after
an edit if it answered a query. The last column shows the fraction of time saved
by the indexed build that the final scan retains, (main − final) / (main − indexed).
Values above 100% mean the scan finished sooner than the indexed build.

| Workload | Main (µs) | Indexed (µs) | Plain scan (µs) | Final (µs) | Savings kept |
| --- | ---: | ---: | ---: | ---: | ---: |
| `react/text-queries` | 163.1 | 13.5 | 66.2 | 55.2 | 72% |
| `react/text-queries-after-edit-3` | 109.8 | 78.8 | 77.4 | 73.7 | 116% |
| `react/text-queries-after-edit-10` | 207.9 | 86.6 | 110.9 | 100.3 | 89% |
| `react/attribute-queries` | 257.5 | 6.50 | 35.5 | 28.0 | 91% |
| `react/label-queries` | 369.2 | 5.99 | 47.3 | 42.6 | 90% |

In separate runs of the indexed build, the [Base UI](../downstream/base-ui/) React
suite reused candidate buffers for 1,140 of 11,936 eligible string queries. The
[Sentry](../downstream/sentry/) smoke suite reused them for 12 of 161. Neither
run built a string index.

#### CSS workloads

The Sentry smoke preset ran 12 component files with four Jest workers and
`--modes ctrl-dom-nohacks` to restore the CSS cascade. The diagnostic run counted
169,388 calls to `getComputedStyle`. Each build had a warmup and three measured
runs in rotating order. All builds passed 476 tests and failed the same nine
tab-routing tests. Wall time ranges overlap.

| Build | Wall time (s) | CPU (s) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: |
| Main | 18.92 [16.64–19.03] | 27.07 | 754 |
| Indexed | 18.23 [16.53–19.53] | 26.46 | 739 |
| Final | 17.73 [17.34–18.93] | 26.15 | 744 |

The [Carbon](../downstream/carbon/) measurement isolates stylesheet installation and
first style reads on Node. Each of 15 rounds rotated three builds in fresh processes.
The fixture loads the compiled `carbon.scss` from the pinned checkout before timing.
The timed operation sets a connected style element's `textContent` and reads display,
position, visibility and left padding on a primary button, ghost button, text input,
checkbox and tag. Each run verifies all 20 values and the 6,388-rule count.

| Build | Wall time (ms) | Allocated (MiB) | Heap (MiB) | Peak RSS (MiB) |
| --- | ---: | ---: | ---: | ---: |
| Main | 60.9 [58.5–63.1] | 56.2 | 39.58 | 164.9 |
| Indexed | 54.2 [52.1–57.5] | 28.3 | 29.67 | 139.7 |
| Final | 54.6 [50.7–56.9] | 28.4 | 29.68 | 140.3 |

To repeat a row from the first table, build both revisions and use this revision's
`bench/workloads` in both checkouts. Run the worker in each checkout with the iteration
count first and the warmup count second. Use `ctrl-dom` for DOM rows and `ctrl-dom-full`
for React.

```sh
node --expose-gc bench/worker.ts dom/innerhtml-article ctrl-dom 50 15
node --expose-gc bench/worker.ts react/text-queries-after-edit-10 ctrl-dom-full 120 40
node --run downstream:sentry -- --preset smoke --modes ctrl-dom-nohacks --workers 4
```

## Shared workers (`ctrlDom({ sharedWorkers: true })`)

Measured 2026-11-09. Short files mostly pay worker startup (see “Worker startup”).
Vitest's reported duration for the 100-file suite: 3.4 s default pool, 0.95 s vmForks,
0.28 s with `isolate: false`. Alone, `isolate: false` fails: stock and our Testing Library
register cleanup only for each worker's first file (29 of 100 files fail on every DOM).
On Base UI, 31 tests fail on jsdom and ours because `vi.mock` comes after another file
loaded the module. Leftover DOM causes more failures.

The plugin (packages/dom/src/vitest-environment/shared-workers.ts) adds per-file setup:
`vi.resetModules()` reevaluates first-party modules, window/file-reset.ts resets the window,
and Testing Library hooks register again. Base UI `all`, ctrl-dom-full, default workers
(`node downstream/base-ui/run.ts --preset all --modes ctrl-dom-full --shared-workers`): 9,197 passed, 2 failed in
7.0–7.6 s vs 9,198 passed, 1 failed in 36.1 s isolated. Both fail flaky Popover focus tests
listed in downstream/baseline.json. On `interactions`, jsdom gains less from `isolate: false`
(29.9 → 18.7 s vs our 17.0 → 4.7 s) because it spends its time running tests.

- Inline the setup file so Vitest reevaluates it for each file. Node loads node_modules
  setup files only once.
- Pending timers fire between files (immediately on the clock that skips idle time).
  Reset at file end too, in the first registered afterAll (last in default hook order).
- React 19 hoists `<style precedence>` and similar elements into `<head>` and tracks them
  in a document map. @ctrl/dom/react's `fileEnd` clears both for tests that expect no style
  element (Base UI CSPProvider).
- Keep window/document listeners and properties. Removing listeners while keeping React's
  "already listening" markers broke portals (4,125 failures). React Aria and other
  dependencies that register once per module instance would also break.

**Vitest heap growth.** After forced GC, one Base UI `interactions` worker (149 files):
163 MB after 10 files, 482 MB after 149, 2.3 MB per file. Snapshot at file 31 traces roots
via weak-map keys to chai's `used` array. `chai.use(fn)` retains every plugin. Vitest's
`createExpect(test)` calls `expect.extend()` twice per test's `expect`, passing chai new
closures over `expect`, which holds the test and its function's file module graph.
3,543 entries after 2,471 tests. Chai's array is private and Vitest 5 no longer exports
helpers to clear the finished test function (`vitest/suite`). With `isolate: true` the worker
ends with the file. Still unreported upstream.

**JSX runtime** (`jsxRuntime`, default on). Vitest's module evaluator (`shouldInterop`:
external CommonJS with `default`, excluding `.mjs`) proxies the namespace for transformed
code. Each `jsxDEV(...)` and namespace `React.useState` hits its `get` trap (3.5% of Base UI
shared-worker CPU). Resolving `react/jsx-runtime` and `react/jsx-dev-runtime` to ES modules
with the same functions and no default cuts a hooks-heavy 200-component mount + rerender
3.29 → 3.01 ms (warm median, five fresh runs). Doing it for `react` reaches 2.80 ms but
makes the namespace immutable (`vi.spyOn(React, "useState")` throws), so it stays CommonJS.
Include plugin resolution options in Vitest's on-disk module cache key
(`defineCacheKeyGenerator`) to prevent reuse across settings.

## Regression check (`compare.ts`)

`pnpm bench:compare --base <checkout> --head <checkout>` gates head against base: `ctrl-dom-full`
for React, `ctrl-dom` for DOM, bundles for startup. Both clean checkouts need dependencies
and `pnpm build`. The main tree times about 10% differently from a fresh checkout of the same
commit. Each workload samples fresh base/head processes (head first on odd samples).
Time or allocation per iteration regresses when the median paired head/base exceeds 1.10
(`--threshold`) and its medians differ by over 0.5 ms / 0.25 MB respectively (sub-ms rows are
per-call overhead). Report heap after GC and peak RSS alongside. CI runs on pull requests
(.github/workflows/bench.yml) and writes the table to the job summary.

Two identical checkouts on an M-series laptop: 220 → 45 s from sources, 31 s with `--bundles`.
The CI step was 7:45 with 30 rows and 9 samples each, and 1:41 before the screen and
`--bundles` below.

- `PLAN` has 19 rows: the ones the gate can fire on that no other row covers. A metric must grow
  by max(10%, floor / its value): +50% at 1 ms or 0.5 MB, +100% at 0.5 ms or 0.25 MB. The rest
  stay in `pnpm bench`; the comment on `PLAN` lists them with the reason. Small rows that stay
  guard a cache whose loss is a multiple (`dom/computed-style-mutation`: 0.07 MB, 0.70 MB
  without benign-mutation tracking).
- `--samples 9` is a ceiling, with two ways to stop sooner:
  - After 3 pairs, when both metrics are well clear of the gate: every ratio within 1.025, or no
    head value more than half a floor above any base value (`clear` in compare.ts). This one is a
    bet. Replaying recorded CI and laptop pairs with 12–60% regressions injected, it passed at
    most 0.2% of the rows that all 9 pairs fail, for 13–31% fewer processes on unchanged code.
  - Otherwise once the 9-sample verdict can only be a pass: 5 ratios are already within the
    threshold, or the medians can no longer end a floor apart (`decided`). This one is exact.
- `--bundles` (CI) makes a checkout from before package exports pointed at `dist/` load every row
  from its bundles too, which the workflow has just built for both checkouts: 45 → 31 s. Later
  checkouts always run from `dist/`, so rebuild an edited checkout before comparing. Allocation per iteration is the same either way; times differ per row (`react/text-queries` ran 21% lower from the bundle), and the config column says which was measured.
- `NODE_COMPILE_CACHE` for non-startup rows (one directory per checkout, deleted after).
  Timed iterations are ~5% of process time. The cache cuts about a quarter of the rest,
  Node startup and several hundred imports. Startup rows time those imports with the cache
  disabled.

What a process costs now: about 280 ms fixed (Node, imports, environment, two GCs) against a 45 ms loop on the median row, so run time is the number of processes. Looked at and left alone:

- Fewer pairs for every row. Bootstrapping the recorded CI pairs, the chance that some row
  fails on unchanged code is 17.8% at 9 pairs, 22.9% at 7 and 30.9% at 5 (the one identical-code
  CI recording ran both sides at once, so the absolute rates are high; the order is the point).
- Halving iterations on the rows with long loops (`react/keyed-list-1000`, `dom/window-churn`,
  `react/form-100-rerender`, `react/click-remove`): 3 s in all, and the first half of the
  recorded iterations runs 1–23% slower than the whole with a wider pair spread.
- DOM-only rows skipping the React and testing-library imports: saves 100 ms per process but
  moves identical-code CI timings −48% to +34% (`dom/inline-style-mount` 1.62 → 2.18 ms). A
  smaller starting heap shifts scavenges into different timed iterations.

## Bundling (`pnpm build`)

Turborepo runs each package's `tsdown` config (`packages/*/tsdown.config.ts`, sharing
`tsdown.base.ts`; `@ctrl/dom` then runs `scripts/postbuild.ts`), building ESM/CJS bundles and `.d.ts`/`.d.cts` declarations into
`packages/<pkg>/dist/`, minified by default. Bare specifiers stay external so `@ctrl/dom/react`
imports one DOM from `@ctrl/dom`. Entries within a package share chunks (`@ctrl/dom` +
`@ctrl/dom/internal`).

## Files

```
run.ts                 orchestrator (flags above), writes results/
worker.ts              one sample in a fresh process
lib/configs.ts         configurations: install DOM globals, load testing stack, matcher helper
lib/report.ts          markdown + terminal tables
lib/stats.ts           median/quantiles/formatting
workloads/*.ts         startup, react, dom workloads
compare.ts             regression check between two checkouts (CI)
```

