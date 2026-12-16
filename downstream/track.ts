#!/usr/bin/env node
// Tracked pass counts for the downstream suites: compare each suite's latest run (the report.json its
// runner writes under downstream/<suite>/output/<preset>/<mode>/) with downstream/baseline.json,
// so a change in what passes shows up as a diff.
//
//   node downstream/track.ts --run [--suites ...] [--rounds 3]  build once, measure serially and compare
//   node downstream/track.ts [--suites base-ui,radix,...] [--markdown out.md]
//   node downstream/track.ts --update [--suites ...] [--modes ...]
//                                                       rewrite the baseline from the latest runs; modes
//                                                       left out of --modes keep their recorded entry
//                                                       (e.g. refresh ctrl-dom numbers without rerunning jsdom)
//   node downstream/track.ts --readme                   regenerate the speed table in README.md, the
//                                                       pass-count table in docs/compatibility.md and
//                                                       each suite README's results from the baseline
//
// Exits 1 when a test that passed in the baseline no longer passes (in any mode: a jsdom
// regression means the upstream run itself is broken), when a mode the baseline tracks has no
// report, or when a run used a different preset or upstream commit than the baseline. Tests that
// now pass are reported as fixed; update the baseline to keep them.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { exec, median, MODES } from "./lib/runner.ts";
import { compareFailures, parseReport, testSelection, validateSamples } from "./lib/results.ts";
import { buildRelease } from "./release.ts";

const here = import.meta.dirname;
const BASELINE = join(here, "baseline.json");

/** Each suite's tracked preset and its README row label. */
const SUITES: Record<string, { preset: string; title: string; scope: string }> = {
  "base-ui": {
    preset: "all",
    title: "Base UI",
    scope: "`@base-ui/react`, Vitest",
  },
  radix: {
    preset: "all",
    title: "Radix Primitives",
    scope: "`unit` project, Vitest",
  },
  "react-aria": {
    preset: "all",
    title: "React Aria",
    scope: "`react-aria` + `react-aria-components`, Jest",
  },
  sentry: {
    preset: "all",
    title: "Sentry",
    scope: "every spec, Jest",
  },
  "tanstack-query": {
    preset: "all",
    title: "TanStack Query",
    scope: "React adapter packages, Vitest",
  },
  "react-hook-form": {
    preset: "all",
    title: "React Hook Form",
    scope: "`Web` project, Jest",
  },
  carbon: { preset: "all", title: "Carbon Components Svelte", scope: "Svelte 5 DOM tests, Bun" },
  "react-router": {
    preset: "all",
    title: "React Router",
    scope: "`packages/react-router`, Jest in ESM mode",
  },
};

/** Where a suite's runner writes one mode's report for the tracked preset. */
function reportDir(suite: string, mode: string): string {
  return join(here, suite, "output", SUITES[suite].preset, mode);
}

/** Suites left out of README.md's speed table for now (still tracked, and in docs/compatibility.md). */
const SPEED_TABLE_SKIPS = new Set(["tanstack-query"]);

const { values: flags } = parseArgs({
  options: {
    suites: { type: "string", default: Object.keys(SUITES).join(",") },
    modes: { type: "string" },
    run: { type: "boolean" },
    install: { type: "boolean" },
    rounds: { type: "string" },
    build: { type: "boolean", default: true },
    update: { type: "boolean", default: false },
    readme: { type: "boolean", default: false },
    markdown: { type: "string" },
  },
  allowNegative: true,
});

interface ModeCounts {
  passed: number;
  failed: number;
  skipped: number;
  /** "file::full test name" of every failing test in the final round, sorted. */
  failing: string[];
  /** Tests known to be intermittent in this mode: ignored when diffing. */
  flaky?: string[];
  /** Wall time and peak RSS (largest process: the runner or a worker) of the recorded run. */
  wallMs: number;
  peakRssBytes?: number;
  /** Day this mode's recorded run started (YYYY-MM-DD); modes can be refreshed separately. */
  date?: string;
  /** jsdom mode only: the jsdom version the project's own setup ran on (summary.json `versions`). */
  jsdomVersion?: string;
  runtime?: string;
  workers?: number;
  release?: string;
  wallSamples?: number[];
  rssSamples?: number[];
  unstable?: string[];
}
interface SuiteBaseline {
  selection?: string;
  preset: string;
  commit: string;
  /** Day the recorded runs started (YYYY-MM-DD). */
  date?: string;
  modes: Record<string, ModeCounts>;
}
type Baseline = Record<string, SuiteBaseline>;

interface Run {
  runId: string;
  selection: string;
  preset: string;
  commit: string;
  counts: ModeCounts;
  /** When the run started (the JSON reporter's startTime, ms). */
  startTime: number;
}

/** A mode's latest run, from its runner's report.json (Vitest and Jest JSON share this shape) and summary.json. */
function readRun(suite: string, mode: string): Run | null {
  const dir = reportDir(suite, mode);
  const reportPath = join(dir, "report.json");
  if (!existsSync(reportPath)) return null;
  const label = `${suite}/${mode}`;
  const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf8"));
  validateSamples(summary, label);
  const report = parseReport(
    JSON.parse(readFileSync(reportPath, "utf8")),
    summary.checkout ?? join(here, suite, "checkout"),
  );
  const { passed, failed, skipped, startTime } = report;
  if (
    summary.mode !== mode ||
    summary.selection !== testSelection(report.assertions) ||
    passed !== summary.passed ||
    failed !== summary.failed ||
    skipped !== summary.skipped
  )
    throw new Error(`${label}: report and summary disagree`);
  const failing = [...report.assertions.values()]
    .filter((a) => a.status === "failed")
    .map((a) => a.key.replace(" :: ", "::"))
    .sort();
  const { runtime, workers, release, wallSamples, rssSamples, unstable } = summary;
  const counts: ModeCounts = {
    passed,
    failed,
    skipped,
    failing,
    runtime,
    workers,
    release: mode === "jsdom" ? undefined : release,
    wallMs: median(wallSamples),
    wallSamples,
    peakRssBytes: rssSamples.length ? median(rssSamples) : undefined,
    rssSamples,
    unstable: unstable.length ? unstable.map((key: string) => key.replace(" :: ", "::")).sort() : undefined,
  };
  if (mode === "jsdom") counts.jsdomVersion = summary.versions.jsdom;
  return {
    preset: summary.preset,
    commit: summary.commit,
    counts,
    startTime,
    runId: summary.runId,
    selection: summary.selection,
  };
}

const baseline: Baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, "utf8")) : {};
const suites = flags.suites.split(",").filter(Boolean);
for (const suite of suites)
  if (!Object.hasOwn(SUITES, suite))
    throw new Error(`unknown suite ${suite} (have: ${Object.keys(SUITES).join(", ")})`);

if (!suites.length || new Set(suites).size !== suites.length) throw new Error("Specify distinct suites");
if (flags.modes !== undefined && !flags.update) throw new Error("--modes is for partial --update only");
if (!flags.run && (flags.rounds !== undefined || !flags.build || flags.install))
  throw new Error("--rounds, --no-build and --install require --run");
if (flags.run) {
  if (flags.update || flags.readme) throw new Error("Review the comparison before running --update or --readme");
  buildRelease(flags.build);
  for (const suite of suites) {
    await exec(
      process.execPath,
      [
        join(here, suite, "run.ts"),
        "--preset",
        SUITES[suite].preset,
        "--rounds",
        flags.rounds ?? "3",
        "--no-build",
        ...(flags.install ? ["--install"] : []),
      ],
      here,
    );
  }
}

if (flags.update) {
  const refresh = new Set<string>(flags.modes === undefined ? MODES : flags.modes.split(",").filter(Boolean));
  if (!refresh.size) throw new Error("Specify at least one mode");
  for (const mode of refresh)
    if (!MODES.some((m) => m === mode)) throw new Error(`unknown mode ${mode} (have: ${MODES.join(", ")})`);
  for (const suite of suites) {
    const previous = baseline[suite];
    const { commit } = JSON.parse(readFileSync(join(here, suite, "manifest.json"), "utf8"));
    const modes = MODES.filter((mode) => suite !== "carbon" || mode !== "ctrl-dom-full");
    const preset = SUITES[suite].preset;
    const samePin = previous?.commit === commit && previous.preset === preset;
    const next: SuiteBaseline = { preset, commit, selection: samePin ? previous.selection : undefined, modes: {} };
    let runId: string | undefined;
    for (const mode of modes) {
      const kept = previous?.modes[mode];
      if (!refresh.has(mode)) {
        if (!samePin || !kept) throw new Error(`${suite}: refresh all modes for this pin first`);
        next.modes[mode] = kept;
        continue;
      }
      const run = readRun(suite, mode);
      if (!run) throw new Error(`${suite}/${mode}: missing tracked report`);
      if (run.preset !== preset || run.commit !== commit)
        throw new Error(`${suite}/${mode}: expected ${preset} at upstream commit ${commit}`);
      runId ??= run.runId;
      if (runId !== run.runId) throw new Error(`${suite}: refreshed modes must come from one invocation`);
      // Older baselines stored only counts. Check those until the first refresh at this pin.
      if (samePin && !previous.selection) {
        const { passed, failed, skipped } = previous.modes.jsdom;
        if (run.counts.passed + run.counts.failed !== passed + failed || run.counts.skipped !== skipped)
          throw new Error(`${suite}/${mode}: test counts changed at the same pin`);
      }
      if (next.selection && next.selection !== run.selection)
        throw new Error(`${suite}/${mode}: test names or skipped tests changed at the same pin`);
      next.selection = run.selection;
      next.modes[mode] = { ...run.counts, flaky: kept?.flaky ?? [], date: localDate(run.startTime) };
    }
    if (!runId) throw new Error(`${suite}: none of the requested modes apply`);
    next.date = next.modes.jsdom.date;
    baseline[suite] = next;
    console.log(
      `${suite}: ${Object.entries(next.modes)
        .map(([m, c]) => `${m} ${c.passed}/${c.failed}/${c.skipped}`)
        .join(", ")}`,
    );
  }
  writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 2)}\n`);
  console.log(`wrote ${relative(process.cwd(), BASELINE)}`);
  if (!flags.readme) process.exit(0);
}

if (flags.readme) {
  // Generated from the baseline alone so they always show what the tracked runs recorded, each
  // between the downstream:start/end markers: the speed table in README.md and the pass-count
  // table in docs/compatibility.md (what each suite covers, its pinned upstream commit).
  const n = (x: number) => x.toLocaleString("en-US");
  const speed = [
    "| Project's own tests | jsdom | @ctrl/dom | @ctrl/dom + its Testing Library |",
    "| --- | ---: | ---: | ---: |",
  ];
  const detailed = [
    "| Suite | Upstream | Tests | jsdom | ctrl-dom environment | ctrl-dom + its Testing Library |",
    "| --- | --- | ---: | ---: | ---: | ---: |",
  ];
  for (const [suite, meta] of Object.entries(SUITES)) {
    const tracked = baseline[suite];
    if (tracked === undefined) throw new Error(`${suite}: not in downstream/baseline.json (run with --update)`);
    const manifest = JSON.parse(readFileSync(join(here, suite, "manifest.json"), "utf8")) as { repository: string };
    const repoUrl = manifest.repository.replace(/\.git$/, "");
    const slug = repoUrl.replace(/^https:\/\/github\.com\//, "");
    const jsdom = tracked.modes.jsdom;
    const cell = (mode: string): string => {
      const c = tracked.modes[mode];
      if (c === undefined) return "—";
      const flaky = new Set([...(c.flaky ?? []), ...(c.unstable ?? [])]);
      const intermittent = c.failing.filter((k) => flaky.has(k)).length;
      return intermittent === 0 ? n(c.passed) : `${n(c.passed)} (${intermittent} intermittent)`;
    };
    const total = n(jsdom.passed + jsdom.failed);
    const fastest = Math.min(...MODES.map((m) => tracked.modes[m]?.wallMs ?? Infinity));
    const run = (mode: string): string => {
      const c = tracked.modes[mode];
      if (c?.wallMs === undefined) return "—";
      const time = c.wallMs === fastest ? `**${seconds(c.wallMs)}**` : seconds(c.wallMs);
      return c.peakRssBytes === undefined ? time : `${time} · ${memory(c.peakRssBytes)}`;
    };
    if (!SPEED_TABLE_SKIPS.has(suite))
      speed.push(
        `| [${meta.title}](downstream/${suite}/README.md) (${[/Vitest|Jest|Bun/.exec(meta.scope)?.[0], jsdom.jsdomVersion && `jsdom ${jsdom.jsdomVersion}`].filter(Boolean).join(", ")}) | ${run("jsdom")} | ${run("ctrl-dom")} | ${run("ctrl-dom-full")} |`,
      );
    detailed.push(
      `| [${meta.title}](../downstream/${suite}/README.md) (${meta.scope}) | [${slug}@${tracked.commit.slice(0, 7)}](${repoUrl}/tree/${tracked.commit}) | ${total} | ${cell("jsdom")} | ${cell("ctrl-dom")} | ${cell("ctrl-dom-full")} |`,
    );
    writeSection(join(here, suite, "README.md"), suiteResults(tracked, repoUrl, slug));
  }
  writeSection(
    join(here, "../README.md"),
    [
      ...speed,
      "",
      "<sub>Wall time · peak memory (RSS) of each project's unmodified test suite at a pinned commit. Each project's page has the details.</sub>",
      "",
    ].join("\n"),
  );
  writeSection(
    join(here, "../docs/compatibility.md"),
    [
      "Each suite runs the project's unmodified tests at a pinned commit: on **jsdom** (the project's own setup), on the **ctrl-dom environment** (only the test environment swapped; stock Testing Library), and, for React suites, on **ctrl-dom + its Testing Library** (`@testing-library/*` replaced by ours too). Columns count passing tests; skipped tests are left out. Each suite's README (linked from its name) says how to run it and has its full results; its TRIAGE.md says what still differs and why.",
      "",
      ...detailed,
      "",
    ].join("\n"),
  );
  process.exit(0);
}

/**
 * A suite README's results: per mode the tracked preset's counts, wall time and peak RSS (with the
 * change against jsdom), then the failing tests.
 */
function suiteResults(tracked: SuiteBaseline, repoUrl: string, slug: string): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const jsdom = tracked.modes.jsdom;
  const measure = (value: number | undefined, base: number | undefined, format: (v: number) => string) => {
    if (value === undefined) return "—";
    if (base === undefined || value === base) return format(value);
    const percent = Math.round(((value - base) / base) * 100);
    return percent === 0 ? format(value) : `${format(value)} (${percent > 0 ? "+" : "−"}${Math.abs(percent)}%)`;
  };
  // Modes refreshed on different days (track.ts --update --modes) name their own day.
  const otherDays = MODES.filter((m) => tracked.modes[m]?.date !== undefined && tracked.modes[m].date !== tracked.date)
    .map((m) => `${m} ${tracked.modes[m].date}`)
    .join(", ");
  const ran = tracked.date === undefined ? "" : `, run ${tracked.date}${otherDays === "" ? "" : ` (${otherDays})`}`;
  const lines = [
    `\`${tracked.preset}\` preset at [${slug}@${tracked.commit.slice(0, 7)}](${repoUrl}/tree/${tracked.commit})${ran}:`,
    "",
    "| mode | passed | failed | skipped | wall time | peak RSS |",
    "| --- | --: | --: | --: | --: | --: |",
  ];
  const failing: string[] = [];
  for (const mode of MODES) {
    const c = tracked.modes[mode];
    if (c === undefined) continue;
    const base = mode === "jsdom" ? undefined : jsdom;
    const label = mode === "jsdom" && c.jsdomVersion !== undefined ? `jsdom ${c.jsdomVersion}` : mode;
    lines.push(
      `| ${label} | ${n(c.passed)} | ${n(c.failed)} | ${n(c.skipped)} | ${measure(c.wallMs, base?.wallMs, seconds)} | ${measure(c.peakRssBytes, base?.peakRssBytes, memory)} |`,
    );
    const flaky = new Set([...(c.flaky ?? []), ...(c.unstable ?? [])]);
    for (const key of c.failing) {
      const at = key.indexOf("::");
      failing.push(
        `- ${mode}: \`${key.slice(0, at)}\` › ${escapeMarkdown(key.slice(at + 2))}${flaky.has(key) ? " (intermittent)" : ""}`,
      );
    }
  }
  lines.push(
    "",
    "**jsdom**: the project's own setup. **ctrl-dom**: the published `@ctrl/dom` as the test environment, the project's Testing Library packages unchanged." +
      (tracked.modes["ctrl-dom-full"]
        ? " **ctrl-dom-full**: the published `@ctrl/dom` with its own Testing Library, user-event and jest-dom."
        : ""),
  );
  const unstable = Object.entries(tracked.modes).flatMap(([mode, c]) =>
    (c.unstable ?? []).map((key) => `- ${mode} · ${escapeMarkdown(key.replace("::", " › "))}`),
  );
  if (unstable.length)
    lines.push(
      "",
      `<details><summary>Changed status between rounds (${unstable.length})</summary>`,
      "",
      ...unstable,
      "",
      "</details>",
    );
  if (failing.length !== 0)
    lines.push("", `<details><summary>Failing tests (${failing.length})</summary>`, "", ...failing, "", "</details>");
  return [...lines, ""].join("\n");
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function memory(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(bytes / 1024 ** 2)} MiB`;
}

/** Test names as Markdown text: `<Popover.Root />` would otherwise be taken for an HTML tag. */
function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_<>[\]|]/g, (c) => (c === "<" ? "&lt;" : c === ">" ? "&gt;" : `\\${c}`));
}

/** `YYYY-MM-DD` of `ms` in the local time zone. */
function localDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Replace what is between a file's downstream:start and downstream:end markers. */
function writeSection(path: string, body: string): void {
  const START = /<!-- downstream:start[^>]*-->\n/;
  const END = "<!-- downstream:end -->";
  const text = readFileSync(path, "utf8");
  const start = START.exec(text);
  const end = text.indexOf(END);
  if (start === null || end < start.index)
    throw new Error(
      `${relative(process.cwd(), path)} has no <!-- downstream:start --> … <!-- downstream:end --> markers`,
    );
  writeFileSync(path, text.slice(0, start.index + start[0].length) + body + text.slice(end));
  console.log(`wrote ${relative(process.cwd(), path)}`);
}

const delta = (now: number, then: number) =>
  now === then ? `${now}` : `${now} (${now > then ? "+" : ""}${now - then})`;
const problems: string[] = [];
const md: string[] = [];
for (const suite of suites) {
  const tracked = baseline[suite];
  if (tracked === undefined) {
    problems.push(`${suite}: not in downstream/baseline.json (run with --update)`);
    continue;
  }
  md.push(
    `## ${suite} (${tracked.preset} @ ${tracked.commit.slice(0, 10)})`,
    "",
    "| mode | passed | failed | skipped | wall vs baseline | test changes |",
    "| --- | --: | --: | --: | --: | --- |",
  );
  const details: string[] = [];
  for (const [mode, then] of Object.entries(tracked.modes)) {
    const run = readRun(suite, mode);
    if (run === null) {
      problems.push(`${suite}/${mode}: no report`);
      md.push(`| ${mode} | | | | | **no report** |`);
      continue;
    }
    if (run.preset !== tracked.preset)
      problems.push(`${suite}/${mode}: ran preset ${run.preset}, baseline tracks ${tracked.preset}`);
    if (run.commit !== tracked.commit)
      problems.push(
        `${suite}/${mode}: ran upstream ${run.commit.slice(0, 10)}, baseline is ${tracked.commit.slice(0, 10)} (update the baseline with the manifest)`,
      );
    if (tracked.selection && tracked.selection !== run.selection)
      problems.push(`${suite}/${mode}: test names or skipped tests changed since the baseline`);
    const { newlyFailing, fixed } = compareFailures(then, run.counts);
    const elapsed = run.counts.wallMs;
    const pct = Math.round(100 * (elapsed / then.wallMs - 1));
    const timing = `${seconds(elapsed)} (${pct > 0 ? "+" : ""}${pct}%)`;
    const verdict =
      [
        newlyFailing.length ? `**${newlyFailing.length} newly failing**` : "",
        fixed.length ? `${fixed.length} fixed` : "",
        run.counts.unstable?.length ? `${run.counts.unstable.length} changed status between rounds` : "",
      ]
        .filter(Boolean)
        .join(", ") || "unchanged";
    md.push(
      `| ${mode} | ${delta(run.counts.passed, then.passed)} | ${delta(run.counts.failed, then.failed)} | ${delta(run.counts.skipped, then.skipped)} | ${timing} | ${verdict} |`,
    );
    if (newlyFailing.length) {
      problems.push(`${suite}/${mode}: ${newlyFailing.length} newly failing`);
      details.push(
        `<details><summary>${mode}: newly failing (${newlyFailing.length})</summary>`,
        "",
        ...newlyFailing.map((k) => `- \`${k}\``),
        "",
        "</details>",
      );
    }
    if (fixed.length)
      details.push(
        `<details><summary>${mode}: fixed (${fixed.length}) — update the baseline</summary>`,
        "",
        ...fixed.map((k) => `- \`${k}\``),
        "",
        "</details>",
      );
  }
  md.push("", ...details, "");
}
md.push(
  problems.length
    ? `**${problems.length} problem(s)**:\n\n${problems.map((p) => `- ${p}`).join("\n")}\n`
    : "No regressions against downstream/baseline.json.\n",
);

const markdown = md.join("\n");
console.log(markdown);
if (flags.markdown) writeFileSync(flags.markdown, markdown);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
process.exitCode = problems.length ? 1 : 0;
