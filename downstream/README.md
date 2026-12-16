# Downstream suites

Real projects' own test suites, unmodified, run on jsdom (their setup) and on @ctrl/dom. Each
suite directory holds its runner (`run.ts`), the pinned upstream commit (`manifest.json`), its
latest results (`README.md`), what the runner does differently for that project (`HARNESS.md`),
open and fixed failure clusters (`TRIAGE.md`) and standalone repros (`repros/`).

| suite | runner | upstream |
| --- | --- | --- |
| [base-ui](base-ui/) | Vitest | mui/base-ui `@base-ui/react` |
| [radix](radix/) | Vitest | radix-ui/primitives `unit` project |
| [tanstack-query](tanstack-query/) | Vitest | TanStack/query React adapter packages |
| [react-hook-form](react-hook-form/) | Jest | react-hook-form `Web` project |
| [react-router](react-router/) | Jest (native ESM) | remix-run/react-router `packages/react-router` |
| [react-aria](react-aria/) | Jest (Yarn) | adobe/react-spectrum `react-aria`, `react-aria-components` |
| [carbon](carbon/) | Bun canary | carbon-design-system/carbon-components-svelte Svelte 5 DOM tests |
| [sentry](sentry/) | Jest | getsentry/sentry frontend |

## Run

```bash
pnpm downstream:radix --install           # first time: clone the pinned commit, install its lockfile
pnpm downstream:radix                     # smoke preset, every mode
pnpm downstream:radix --preset all        # what downstream/baseline.json tracks
node downstream/track.ts                  # compare the latest runs with the baseline
pnpm downstream:repros                    # standalone repros (downstream/vitest.config.ts)
```

Run one suite at a time and nothing else heavy alongside: the runs are measurements.

## Modes

| mode | DOM | Testing Library |
| --- | --- | --- |
| `jsdom` | upstream's config, unchanged | stock, from upstream's lockfile |
| `ctrl-dom` | @ctrl/dom: `ctrlDom({ testingLibrary: false })` (Vitest), `testEnvironment: "@ctrl/dom-jest-environment"` (Jest) | stock |
| `ctrl-dom-full` | @ctrl/dom: `ctrlDom()` (Vitest), `preset: "@ctrl/dom"` (Jest) | ours for `@testing-library/{react,dom,user-event,jest-dom}` |

Carbon compares only `jsdom` and `ctrl-dom` with stock Svelte Testing Library. See its [Bun setup](carbon/HARNESS.md).

Both ctrl-dom modes are configured as packages/dom's README tells users. The suite's HARNESS.md
lists every difference from what a user would write.

## Options

Every runner takes these; a suite's HARNESS.md lists its own additions.

| option | purpose |
| --- | --- |
| `--preset NAME`, `--files a,b` | what to run: the suite's presets (default `smoke`; `all` is tracked), or test paths relative to the checkout |
| `--modes jsdom,ctrl-dom,ctrl-dom-full` | which modes, in order (jsdom first: the others are compared with it) |
| `--workers N` | `--maxWorkers`, the same in every mode (default 4 unless the suite says otherwise) |
| `--rounds N` | run the modes N times, interleaved; wall and peak RSS become medians, and tests that change status between rounds are listed |
| `--grep PATTERN` | `--testNamePattern` |
| `--shims react,dom,...` | ctrl-dom-full substitutes only these Testing Library packages (bisect a failure to one of ours) |
| `--install` | install upstream's frozen lockfile with its exact package manager, lifecycle scripts off |
| `--latest` | the branch head instead of the pin; the report flags the difference |
| `--checkout PATH` | another checkout directory (default `checkout/`) |
| `--no-build` | install what `release/` already holds instead of running `pnpm build` |
| `--no-report` | skip `results/<date>-<label>.md` |

`CTRL_DOM_SENTRY_REPORTER=1` (Base UI and Sentry) also installs @ctrl/sentry-tests and reports to
`SENTRY_DSN` / `SENTRY_SPOTLIGHT`. Opt-in, so a DSN in the shell never reports harness runs.

## How a run works

[`lib/runner.ts`](lib/runner.ts) does the same for every suite; `run.ts` describes the project.

1. **Mirror** the pinned commit into the gitignored `checkout/` (shallow fetch, detached HEAD).
   Tracked upstream files with local changes stop the run, and every preset path must exist.
2. **Install** (`--install`) and record the versions the tests resolve.
3. **Release**: for the ctrl-dom modes, `pnpm build`, then [`release.ts`](release.ts) copies the
   published packages into `checkout/node_modules/.ctrl-dom/` and links `@ctrl/*` there. Their
   React, and Jest's packages for the environment, are the checkout's own. Never our TypeScript
   sources, and no warm-up rounds.
4. **Wrap** upstream's config: per mode, the runner writes a config in
   `checkout/.ctrl-dom-harness/` (deleted afterwards) that imports upstream's own config and
   changes only the mode's settings ([`lib/vitest.ts`](lib/vitest.ts), [`lib/jest.ts`](lib/jest.ts)).
   It lives in the checkout so the config, the probe and @ctrl/* resolve as upstream's files do.
   One cache directory per mode: the mappings differ.
5. **Run** each mode with this process's Node (26, whatever the checkout's `.nvmrc` says) under
   `/usr/bin/time -l` (CPU, peak process RSS), sampling the process tree's RSS every 500 ms.

## Guards

The probe runs first in every test file ([`lib/vitest/probe.ts`](lib/vitest/probe.ts),
[`lib/jest/probe.cjs`](lib/jest/probe.cjs)) and appends a receipt to `environments.jsonl`. It
fails the file, with `error` in its receipt, when:

- jsdom mode does not run on jsdom, or a ctrl-dom mode on @ctrl/dom;
- @ctrl/dom (or, for Jest, the environment) is not the installed package, or the environment and
  the tests see two instances;
- a substituted Testing Library package is not ours in ctrl-dom-full, or (Jest) one left in place
  is not stock;
- (Jest) rendering a hook through `@testing-library/react` with the tests' React fails.

The resolution recorder ([`lib/vitest/receipts.ts`](lib/vitest/receipts.ts), a Vite plugin;
[`lib/jest/resolver.cjs`](lib/jest/resolver.cjs), wrapping upstream's resolver) writes
`modules.jsonl`: where `react` and `react-dom` resolved, modules resolved into this repository
outside the checkout, and imports of substituted Testing Library packages that reached the stock
copy (Jest: bare and public-subpath imports only; add-ons may reach into stock `dist/` files).

A guard fails, and the runner exits 1, on a probe error, a mode without receipts, two copies of
`react` or `react-dom`, any module from this repository, or any stock substituted package. It also
exits 1 when a mode wrote no report or ran a different set of tests than jsdom. Failing tests
alone do not: `track.ts` compares them with the baseline.

## Repros

`*/repros/*.test.ts` are minimal differential repros, one per failure cluster: the same scenario
on jsdom and on the built @ctrl/dom ([`lib/engines.ts`](lib/engines.ts); React Aria's drive Jest
environments through `react-aria/repros/engines.ts`). A repro still open on @ctrl/dom is declared
with `test.fails` and points at its TRIAGE.md entry; fixed ones stay as regression guards.
`pnpm downstream:repros` runs them ([`vitest.config.ts`](vitest.config.ts)); they are not in the
root Vitest projects.

## Output

- `output/<label>/<mode>/` (gitignored; the label is the preset plus any suite flags that change
  what is measured): `report.json` (the runner's JSON report), `run.log`, `summary.json`
  (counts, wall, CPU, RSS, versions, commit), `environments.jsonl`, `modules.jsonl`.
- `results/<date>-<label>.md` (gitignored): per-mode counts and resources, tests that pass on
  jsdom but fail in a ctrl-dom mode, failures by area and by error signature.
- [`track.ts`](track.ts) compares the latest `all` runs with [`baseline.json`](baseline.json)
  (`--update` rewrites it, `--readme` regenerates the results tables from it).
