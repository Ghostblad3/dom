// The downstream runner every suite shares. A suite's run.ts describes its upstream project (presets,
// install command, how to wrap its config for a mode) and calls runSuite, which does the rest the
// same way for every suite:
//
//   1. mirror upstream at the pinned commit (manifest.json; --latest: the branch head), refusing
//      local changes to tracked files
//   2. install upstream's own frozen dependencies (--install), record the versions they resolve
//   3. build and install the published @ctrl/dom into the checkout (../release.ts) for the
//      ctrl-dom modes: never our TypeScript sources
//   4. run every mode, jsdom first as the baseline (--rounds N interleaves them), each into a fresh
//      output/<label>/<mode>/: report.json, summary.json, run.log and the probe's records
//   5. check the guards, write results/<date>-<label>.md
//
// Guards. The suite's probe (lib/jest/probe.cjs, lib/vitest/probe.ts) appends one receipt per test
// file to environments.jsonl, with `error` when the file runs on the wrong DOM, a second @ctrl/dom,
// or the wrong Testing Library. Its module records (modules.jsonl) are `react` (where react and
// react-dom resolved), `workspace` (a module resolved into this repository outside the checkout:
// our sources instead of the installed package) and `stock` (a stock Testing Library package
// ctrl-dom-full substitutes). A guard fails on a probe error, a test run without receipts, two
// copies of React, any workspace module, or any stock module.
//
// Exits 1 when a mode wrote no report, a guard failed, or a mode ran a different set of tests
// than jsdom. Failing tests alone do not: downstream/track.ts compares them with the baseline.

import { spawn, spawnSync } from "node:child_process";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs, stripVTControlCharacters, type ParseArgsOptionsConfig } from "node:util";
import { buildRelease, describeRelease, installRelease, type InstalledRelease } from "../release.ts";

export const MODES = ["jsdom", "ctrl-dom", "ctrl-dom-full"] as const;
/** The Testing Library packages ctrl-dom-full substitutes; --shims picks a subset to bisect a failure. */
export const SHIMS = ["react", "dom", "user-event", "jest-dom"] as const;
export const repo = resolve(import.meta.dirname, "../..");
/**
 * CTRL_DOM_SENTRY_REPORTER=1 (opt in, so a SENTRY_DSN in the shell never reports harness runs by
 * accident): the suites that support it also install @ctrl/sentry-tests and use its reporter,
 * sending to SENTRY_DSN / SENTRY_SPOTLIGHT.
 */
export const SENTRY_REPORTER = process.env.CTRL_DOM_SENTRY_REPORTER === "1";

export interface Manifest {
  repository: string;
  branch: string;
  commit: string;
  presets?: Record<string, string[]>;
  [key: string]: unknown;
}

export interface Flags {
  checkout: string;
  preset: string;
  files?: string;
  modes: string;
  workers: string;
  rounds: string;
  latest: boolean;
  install: boolean;
  build: boolean;
  report: boolean;
  shims: string;
  grep?: string;
  help: boolean;
  [extra: string]: string | boolean | undefined;
}

export interface Context {
  suite: Suite;
  flags: Flags;
  manifest: Manifest;
  checkout: string;
  upstreamPackage: { name?: string; packageManager?: string };
  /** Untracked directory inside the checkout for generated files, removed after the run. */
  harness: string;
  /** The preset name, `custom` for --files; names the output directory and the report. */
  preset: string;
  filters: string[];
  shims: string[];
  allShims: boolean;
  workers: number;
  installed: InstalledRelease | null;
}

export interface ModeContext extends Context {
  mode: string;
  /** output/<preset>/<mode>/ */
  out: string;
  /** Not jsdom. */
  ctrlDom: boolean;
  /** Substitutes Testing Library (ctrl-dom-full, and Sentry's ctrl-dom-nohacks). */
  full: boolean;
}

export interface Suite {
  /** "Radix Primitives": report titles. */
  title: string;
  /** The suite's directory (import.meta.dirname): manifest.json, output/, results/. */
  dir: string;
  runner: "vitest" | "jest" | "bun";
  /** Require React peers in the installed release (default true). */
  react?: boolean;
  modes?: string[];
  /** Convert a native report to the shared assertion format after timing. */
  convertReport?(ctx: ModeContext, json: string, startTime: number): void;
  /** Test paths per preset (default: manifest.json's `presets`); `all` is the tracked one. */
  presets?: Record<string, string[]>;
  /** Modes beyond MODES, never run by default (Sentry's ctrl-dom-nohacks). */
  extraModes?: string[];
  /** Default --workers: the same for every mode, so timings stay comparable. */
  workers?: number;
  /** Flags of this suite only. */
  options?: ParseArgsOptionsConfig;
  usage?: string;
  /** Output label when it is more than the preset (Sentry's --shard). */
  label?(flags: Flags, preset: string): string;
  /** Installs upstream's frozen dependencies (--install), with lifecycle scripts off. */
  install(ctx: Context): Promise<void>;
  /** Test runner entry, relative to the checkout: missing means --install is needed. */
  bin: string;
  /**
   * Recorded in the report and summary.json (track.ts reads jsdom's): a name, or a name and the
   * directory (relative to the checkout) to look it up from instead of `versionsFrom`.
   */
  versions: Array<string | [name: string, from: string]>;
  /** Directories (relative to the checkout, in order) each version is looked up from, Node style (default: the checkout). */
  versionsFrom?: string[];
  /** Where the installed packages' dependencies resolve from (relative to the checkout), before its root. */
  releaseFrom?: string[];
  /** Directory (relative to the checkout) that holds the generated `.ctrl-dom-harness`. */
  harnessIn?: string;
  /** Once, after the release is installed. */
  prepare?(ctx: Context): void;
  /** Writes the mode's config and returns the test runner arguments. Bun supplies its own worker, report and grep flags. */
  command(ctx: ModeContext): { executable?: string; argv: string[]; env?: Record<string, string> };
  /** Filters as the runner takes them (default: as given). */
  filterArgs?(ctx: Context): string[];
  /** Bucket a failing test's file for the report ("checkbox", "useForm/handleSubmit", ...). */
  bucket(file: string): string;
  /** Report lines: how each mode is configured. */
  describe(ctx: Context): string[];
  /** Extra per-mode data (Sentry's worker samples), kept on ModeRun.extra. */
  collect?(ctx: ModeContext): unknown;
  /** Extra report sections after the per-mode table. */
  report?(ctx: Context, runs: ModeRun[]): string[];
}

interface Assertion {
  key: string;
  file: string;
  name: string;
  status: string;
  messages: string[];
}

export interface ModeRun {
  mode: string;
  code: number | null;
  signal: string | null;
  wallMs: number;
  cpuMs: number | null;
  /** Largest single process (/usr/bin/time -l): what downstream/baseline.json records. */
  peakRssBytes: number | null;
  /** Largest sum over the runner's process tree (ps, every 500 ms). */
  peakTreeRssBytes: number;
  report: boolean;
  passed: number;
  failed: number;
  skipped: number;
  files: number;
  suiteErrors: Array<{ file: string; message: string }>;
  assertions: Map<string, Assertion>;
  receipts: number;
  probeErrors: string[];
  /** Package -> the real paths it resolved to; more than one is a second copy. */
  reactCopies: Record<string, string[]>;
  workspaceLoads: string[];
  stockTestingLibrary: string[];
  /** One sample per round. */
  wallSamples: number[];
  rssSamples: number[];
  /** Tests whose status changed between rounds. */
  unstable: string[];
  extra?: unknown;
}

export async function runSuite(suite: Suite): Promise<void> {
  const manifest = JSON.parse(readFileSync(join(suite.dir, "manifest.json"), "utf8")) as Manifest;
  const presets = suite.presets ?? manifest.presets!;
  const defaults = suite.modes ?? MODES;
  const modesAllowed = [...defaults, ...(suite.extraModes ?? [])];
  const { values } = parseArgs({
    options: {
      checkout: { type: "string", default: join(suite.dir, "checkout") },
      preset: { type: "string", default: "smoke" },
      files: { type: "string" },
      modes: { type: "string", default: defaults.join(",") },
      workers: { type: "string", default: String(suite.workers ?? 4) },
      rounds: { type: "string", default: "1" },
      latest: { type: "boolean", default: false },
      install: { type: "boolean", default: false },
      // --no-build / --no-report (allowNegative).
      build: { type: "boolean", default: true },
      report: { type: "boolean", default: true },
      shims: { type: "string", default: SHIMS.join(",") },
      grep: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      ...suite.options,
    },
    allowNegative: true,
  });
  const flags = values as Flags;
  const script = relative(process.cwd(), join(suite.dir, "run.ts"));
  if (flags.help) {
    console.log(
      `node ${script} [--install] [--latest] [--preset ${Object.keys(presets).join("|")} | --files a,b] ` +
        `[--modes ${modesAllowed.join(",")}] [--workers N] [--rounds N] [--checkout PATH] [--no-build] [--no-report] ` +
        `[--shims ${SHIMS.join(",")}] [--grep TEST_NAME_PATTERN]${suite.usage ? ` ${suite.usage}` : ""}`,
    );
    return;
  }

  const list = (value: string): string[] =>
    value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  const preset = flags.files === undefined ? flags.preset : "custom";
  const filters = flags.files === undefined ? presets[preset] : list(flags.files);
  if (filters === undefined)
    throw new Error(`Unknown preset ${preset}; use ${Object.keys(presets).join(", ")} or --files.`);
  const modes = list(flags.modes);
  for (const mode of modes)
    if (!modesAllowed.includes(mode)) throw new Error(`Unknown mode ${mode}; use ${modesAllowed.join(", ")}`);
  const shims = list(flags.shims);
  for (const shim of shims)
    if (!(SHIMS as readonly string[]).includes(shim)) throw new Error(`Unknown shim ${shim}; use ${SHIMS.join(", ")}`);
  const workers = positive("--workers", flags.workers);
  const rounds = positive("--rounds", flags.rounds);
  const label = suite.label?.(flags, preset) ?? preset;

  // 1. Mirror upstream.
  const checkout = resolve(flags.checkout);
  const { commit, committed, subject } = await mirror(checkout, manifest, flags.latest);
  for (const filter of filters)
    if (!existsSync(resolve(checkout, filter))) throw new Error(`Test path not found in upstream checkout: ${filter}`);

  // 2. Upstream's dependencies.
  const upstreamPackage = JSON.parse(readFileSync(join(checkout, "package.json"), "utf8"));
  const harness = join(checkout, suite.harnessIn ?? "", ".ctrl-dom-harness");
  const ctx: Context = {
    suite,
    flags,
    manifest,
    checkout,
    upstreamPackage,
    harness,
    preset,
    filters,
    shims,
    allShims: SHIMS.every((s) => shims.includes(s)),
    workers,
    installed: null,
  };
  if (flags.install) await suite.install(ctx);
  if (!existsSync(join(checkout, suite.bin)))
    throw new Error("Upstream dependencies are missing. Rerun with --install.");
  const versions = Object.fromEntries(
    suite.versions.map((entry) => {
      const [name, from] = typeof entry === "string" ? [entry, suite.versionsFrom ?? ["."]] : [entry[0], [entry[1]]];
      return [name, versionOf(name, checkout, from)];
    }),
  );

  // 3. The published @ctrl/dom.
  const release = modes.some((m) => m !== "jsdom") || SENTRY_REPORTER;
  if (release) buildRelease(flags.build);
  ctx.installed = release
    ? installRelease(checkout, {
        from: [...(suite.releaseFrom ?? []).map((dir) => join(checkout, dir)), checkout],
        react: suite.react,
        jest: suite.runner === "jest",
        sentryTests: SENTRY_REPORTER,
      })
    : null;
  const releaseInfo = release ? describeRelease() : null;

  // 4. Run every mode.
  rmSync(harness, { recursive: true, force: true });
  mkdirSync(harness, { recursive: true });
  suite.prepare?.(ctx);
  const output = join(suite.dir, "output", label);
  const runs: ModeRun[] = [];
  try {
    for (let round = 1; round <= rounds; round++)
      for (const mode of modes) {
        const out = join(output, mode);
        // Stale reports must never masquerade as passes.
        rmSync(out, { recursive: true, force: true });
        mkdirSync(out, { recursive: true });
        const modeCtx: ModeContext = {
          ...ctx,
          mode,
          out,
          ctrlDom: mode !== "jsdom",
          full: mode !== "jsdom" && mode !== "ctrl-dom",
        };
        const at = runs.findIndex((r) => r.mode === mode);
        const run = await runMode(modeCtx, runs[at], rounds > 1 ? `, round ${round}/${rounds}` : "");
        if (at === -1) runs.push(run);
        else runs[at] = run;
        writeFileSync(
          join(out, "summary.json"),
          JSON.stringify(
            {
              ...run,
              assertions: undefined,
              extra: undefined,
              round,
              rounds,
              commit,
              preset,
              filters,
              versions,
              node: process.version,
              release: releaseInfo,
            },
            null,
            2,
          ) + "\n",
        );
        console.log(
          `${mode}: ${run.passed} passed, ${run.failed} failed, ${run.skipped} skipped, ${run.suiteErrors.length} suite errors ` +
            `in ${seconds(run.wallMs)}, CPU ${seconds(run.cpuMs)}, peak RSS ${mib(run.peakRssBytes)}, tree ${mib(run.peakTreeRssBytes)}`,
        );
      }
  } finally {
    rmSync(harness, { recursive: true, force: true });
  }

  // 5. Guards and report.
  const guards = guardFailures(runs);
  if (flags.report) {
    const date = new Date().toLocaleDateString("sv-SE");
    const results = join(suite.dir, "results");
    mkdirSync(results, { recursive: true });
    const header = [
      `- upstream: ${manifest.repository.replace(/\.git$/, "")} @ \`${commit}\` (${committed}) — ${subject}`,
      `- pinned: \`${manifest.commit}\`${commit === manifest.commit ? "" : " (**--latest: differs from the pin**)"}`,
      `- selection: ${filters.length ? filters.map((f) => `\`${f}\``).join(", ") : "every test"}${flags.grep ? `, -t \`${flags.grep}\`` : ""}`,
      `- node ${process.version}, ${workers} workers in every mode, ${rounds} round(s)${rounds > 1 ? " interleaved (wall and peak RSS are medians, counts from the last round)" : ""}`,
      `- upstream versions: ${Object.entries(versions)
        .map(([name, version]) => `${name}@${version}`)
        .join(", ")}`,
      `- @ctrl/dom: the published packages installed in the checkout (${releaseInfo ?? "not used"})`,
      ...suite.describe(ctx),
      ...(ctx.allShims
        ? []
        : [`- --shims: ctrl-dom-full substitutes only ${shims.map((s) => `@testing-library/${s}`).join(", ")}`]),
      `- guards: ${guards.length ? `**FAILED**: ${guards.join("; ")}` : "OK"}`,
    ];
    const path = join(results, `${date}-${label}.md`);
    writeFileSync(path, report(ctx, `# ${suite.title} downstream: \`${label}\` (${date})`, header, runs, output));
    console.log(`\nReport: ${relative(process.cwd(), path)}`);
  }
  if (guards.length) console.error(`\nGuard failures:\n- ${guards.join("\n- ")}`);
  const jsdom = runs.find((r) => r.mode === "jsdom");
  process.exitCode =
    guards.length || runs.some((r) => !r.report || (jsdom?.report && r.assertions.size !== jsdom.assertions.size))
      ? 1
      : 0;
}

function positive(flag: string, value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`${flag} must be a positive integer`);
  return n;
}

// ---------------------------------------------------------------------------------------------
// Processes

/** Runs a command with inherited output; throws unless it exits 0. */
export async function exec(
  executable: string,
  argv: string[],
  cwd: string,
  env: Record<string, string> = {},
): Promise<void> {
  const child = spawn(executable, argv, { cwd, env: { ...process.env, ...env }, stdio: "inherit" });
  const [code, signal] = await new Promise<[number | null, string | null]>((done, fail) => {
    child.once("error", fail);
    child.once("close", (c, s) => done([c, s]));
  });
  if (code !== 0) throw new Error(`${executable} ${argv.join(" ")} exited ${code ?? signal}`);
}

/** `npx <upstream's packageManager> install --frozen-lockfile --ignore-scripts ...args` in the checkout. */
export function pnpmInstall(ctx: Context, args: string[] = [], packageManager?: string): Promise<void> {
  const pm = packageManager ?? ctx.upstreamPackage.packageManager;
  if (!pm) throw new Error("Upstream package.json has no packageManager: name the pnpm in manifest.json");
  return exec("npx", ["--yes", pm, "install", "--frozen-lockfile", "--ignore-scripts", ...args], ctx.checkout);
}

function git(checkout: string, argv: string[]): string {
  const result = spawnSync("git", argv, { cwd: checkout, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || `git ${argv.join(" ")} failed`);
  return result.stdout.trim();
}

async function mirror(
  checkout: string,
  manifest: Manifest,
  latest: boolean,
): Promise<{ commit: string; committed: string; subject: string }> {
  const ref = latest ? `refs/heads/${manifest.branch}` : manifest.commit;
  const fetch = async () => {
    // A detached checkout of the fetched commit: branches and untracked files are left alone.
    await exec("git", ["fetch", "--depth", "1", manifest.repository, ref], checkout);
    await exec("git", ["checkout", "--detach", "FETCH_HEAD"], checkout);
  };
  const clean = () => {
    if (git(checkout, ["status", "--porcelain", "--untracked-files=no"]))
      throw new Error(`Refusing to run: ${checkout} has local modifications of upstream tracked files.`);
  };
  if (!existsSync(join(checkout, ".git"))) {
    mkdirSync(dirname(checkout), { recursive: true });
    await exec("git", ["clone", "--no-checkout", "--depth", "1", manifest.repository, checkout], dirname(checkout));
    await fetch();
  } else {
    clean();
    if (latest || git(checkout, ["rev-parse", "HEAD"]) !== manifest.commit) await fetch();
  }
  clean();
  const commit = git(checkout, ["rev-parse", "HEAD"]);
  if (!latest && commit !== manifest.commit)
    throw new Error(`Checkout is ${commit}; expected pinned ${manifest.commit}.`);
  const [committed, subject] = git(checkout, ["show", "-s", "--format=%cI%n%s", "HEAD"]).split("\n");
  return { commit, committed, subject };
}

/** A package's version as Node resolves it from the first of `from` that has it, else pnpm's store. */
function versionOf(name: string, checkout: string, from: string[]): string | null {
  const root = realpathSync(checkout);
  for (const start of from) {
    if (!existsSync(join(checkout, start))) continue;
    for (let dir = realpathSync(join(checkout, start)); dir.startsWith(root); dir = dirname(dir)) {
      const pkg = join(dir, "node_modules", name, "package.json");
      if (existsSync(pkg)) return JSON.parse(readFileSync(pkg, "utf8")).version;
    }
  }
  const store = join(checkout, "node_modules/.pnpm");
  const prefix = `${name.replace("/", "+")}@`;
  const hit = existsSync(store) ? readdirSync(store).find((d) => d.startsWith(prefix)) : undefined;
  return hit ? hit.slice(prefix.length).split("_")[0] : null;
}

// ---------------------------------------------------------------------------------------------
// One mode

async function runMode(ctx: ModeContext, previous: ModeRun | undefined, round: string): Promise<ModeRun> {
  const { suite, out, checkout } = ctx;
  const json = join(out, "report.json");
  const log = join(out, "run.log");
  const { executable = process.execPath, argv, env } = suite.command(ctx);
  const filters = suite.filterArgs?.(ctx) ?? ctx.filters;
  const grep = ctx.flags.grep ? ["--testNamePattern", ctx.flags.grep] : [];
  const args =
    suite.runner === "bun"
      ? [...argv, ...filters]
      : suite.runner === "vitest"
        ? [
            ...argv,
            "--maxWorkers",
            String(ctx.workers),
            "--reporter",
            "default",
            "--reporter",
            "json",
            "--outputFile",
            json,
            ...grep,
            ...filters,
          ]
        : [...argv, "--ci", "--maxWorkers", String(ctx.workers), "--json", "--outputFile", json, ...grep, ...filters];
  console.log(
    `\n=== ${suite.title} ${ctx.preset}: ${ctx.mode}${round} (unmodified upstream tests, ${ctx.workers} workers) ===`,
  );

  // /usr/bin/time -l (macOS) reports CPU time and the peak RSS of the largest process.
  // process.execPath, not the checkout's .nvmrc Node: @ctrl/dom needs Node 26.
  const timed = process.platform === "darwin";
  const start = performance.now();
  const child = spawn(timed ? "/usr/bin/time" : executable, timed ? ["-l", executable, ...args] : args, {
    cwd: checkout,
    env: {
      ...process.env,
      FORCE_COLOR: "0",
      // What the probes read.
      CTRL_DOM_DOWNSTREAM_MODE: ctx.mode,
      CTRL_DOM_DOWNSTREAM_OUT: out,
      CTRL_DOM_DOWNSTREAM_REPO: repo,
      CTRL_DOM_DOWNSTREAM_CHECKOUT: checkout,
      CTRL_DOM_DOWNSTREAM_DOM: ctx.installed?.dom ?? "",
      CTRL_DOM_DOWNSTREAM_JEST_ENVIRONMENT: ctx.installed?.jestEnvironment ?? "",
      CTRL_DOM_DOWNSTREAM_SHIMS: ctx.full ? ctx.shims.join(",") : "",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tree = sampleTreeRss(child.pid!);
  const file = createWriteStream(log);
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk: Buffer) => {
      file.write(chunk);
      process.stdout.write(chunk);
    });
  const [code, signal] = await new Promise<[number | null, string | null]>((done, fail) => {
    child.once("error", fail);
    child.once("close", (c, s) => done([c, s]));
  });
  await new Promise((done) => file.end(done));
  const wallMs = Math.round(performance.now() - start);
  const text = readFileSync(log, "utf8");
  const rss = /(\d+)\s+maximum resident set size/.exec(text);
  const cpu = /([\d.]+)\s+real\s+([\d.]+)\s+user\s+([\d.]+)\s+sys/.exec(text);

  const peakTreeRssBytes = tree.stop();
  suite.convertReport?.(ctx, json, performance.timeOrigin + start);
  const run: ModeRun = {
    mode: ctx.mode,
    code,
    signal,
    wallMs,
    cpuMs: cpu ? Math.round((Number(cpu[2]) + Number(cpu[3])) * 1000) : null,
    peakRssBytes: rss ? Number(rss[1]) : null,
    peakTreeRssBytes,
    report: existsSync(json),
    passed: 0,
    failed: 0,
    skipped: 0,
    files: 0,
    suiteErrors: [],
    assertions: new Map(),
    receipts: 0,
    probeErrors: [],
    reactCopies: {},
    workspaceLoads: [],
    stockTestingLibrary: [],
    wallSamples: [...(previous?.wallSamples ?? []), wallMs],
    rssSamples: [...(previous?.rssSamples ?? []), ...(rss ? [Number(rss[1])] : [])],
    unstable: [...(previous?.unstable ?? [])],
  };
  if (run.report) {
    const report = JSON.parse(readFileSync(json, "utf8"));
    for (const file of report.testResults) {
      const rel = relative(checkout, file.name);
      const seen = new Map<string, number>();
      if (file.status === "failed" && file.assertionResults.length === 0)
        run.suiteErrors.push({
          file: rel,
          message: stripVTControlCharacters(String(file.message ?? ""))
            .trim()
            .split("\n")
            .slice(0, 8)
            .join("\n"),
        });
      for (const t of file.assertionResults) {
        const n = (seen.get(t.fullName) ?? 0) + 1;
        seen.set(t.fullName, n);
        const key = `${rel} :: ${t.fullName}${n > 1 ? ` [${n}]` : ""}`;
        const status = t.status === "passed" || t.status === "failed" ? t.status : "skipped";
        run.assertions.set(key, { key, file: rel, name: t.fullName, status, messages: t.failureMessages ?? [] });
        run[status as "passed" | "failed" | "skipped"]++;
      }
    }
    run.files = report.testResults.length;
  }
  const receipts = readJsonl(join(out, "environments.jsonl"));
  run.receipts = receipts.length;
  run.probeErrors = [...new Set(receipts.flatMap((r) => (r.error ? [String(r.error)] : [])))];
  const copies: Record<string, Set<string>> = {};
  const workspace = new Set<string>();
  const stock = new Set<string>();
  for (const m of readJsonl(join(out, "modules.jsonl"))) {
    if (m.kind === "react") {
      const hit = /^(.*\/node_modules\/(react|react-dom))\//.exec(m.id);
      if (hit) (copies[hit[2]] ??= new Set()).add(hit[1]);
    } else if (m.kind === "workspace") workspace.add(`${m.request} -> ${m.id}`);
    else if (m.kind === "stock") stock.add(`${m.request} -> ${relative(checkout, m.id)}`);
  }
  run.reactCopies = Object.fromEntries(Object.entries(copies).map(([name, ids]) => [name, [...ids]]));
  run.workspaceLoads = [...workspace];
  run.stockTestingLibrary = [...stock];
  for (const [key, a] of run.assertions) {
    const before = previous?.assertions.get(key)?.status;
    if (before !== undefined && before !== a.status && !run.unstable.includes(key)) run.unstable.push(key);
  }
  run.extra = suite.collect?.(ctx);
  return run;
}

export function readJsonl(path: string): any[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Peak summed RSS of a process tree, sampled with ps every 500 ms. */
function sampleTreeRss(root: number): { stop(): number } {
  let peak = 0;
  const sample = () => {
    const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf8" });
    if (ps.status !== 0) return;
    const children = new Map<number, number[]>();
    const rss = new Map<number, number>();
    for (const line of ps.stdout.split("\n")) {
      const [pid, ppid, kb] = line.trim().split(/\s+/).map(Number);
      if (!pid) continue;
      rss.set(pid, kb * 1024);
      children.set(ppid, [...(children.get(ppid) ?? []), pid]);
    }
    let total = 0;
    for (const stack = [root]; stack.length;) {
      const pid = stack.pop()!;
      total += rss.get(pid) ?? 0;
      stack.push(...(children.get(pid) ?? []));
    }
    peak = Math.max(peak, total);
  };
  const timer = setInterval(sample, 500);
  return {
    stop() {
      clearInterval(timer);
      return peak;
    },
  };
}

function guardFailures(runs: ModeRun[]): string[] {
  const failures: string[] = [];
  for (const r of runs) {
    if (r.probeErrors.length) failures.push(`${r.mode}: probe errors: ${r.probeErrors.join("; ")}`);
    if (r.files > 0 && r.receipts === 0) failures.push(`${r.mode}: no probe receipts (the probe never ran)`);
    for (const [name, ids] of Object.entries(r.reactCopies))
      if (ids.length > 1) failures.push(`${r.mode}: ${ids.length} copies of ${name}: ${ids.join(", ")}`);
    if (r.workspaceLoads.length)
      failures.push(`${r.mode}: loaded from this repository, not the checkout: ${r.workspaceLoads.join(", ")}`);
    if (r.stockTestingLibrary.length)
      failures.push(`${r.mode}: stock Testing Library loaded: ${r.stockTestingLibrary.join(", ")}`);
  }
  return failures;
}

// ---------------------------------------------------------------------------------------------
// Report

export const mib = (bytes: number | null | undefined): string =>
  bytes ? `${(bytes / 2 ** 20).toFixed(0)} MiB` : "n/a";
export const seconds = (ms: number | null | undefined): string => (ms == null ? "n/a" : `${(ms / 1000).toFixed(1)}s`);
export function median(xs: number[]): number {
  const s = xs.toSorted((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
}

/** Normalized first line of a failure: the error signature failures are clustered by. */
function signature(message: string): string {
  const lines = stripVTControlCharacters(message)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("●"));
  let line = lines[0] ?? "(no message)";
  // jest-fail-on-console: the interesting part is the logged message.
  if (line.startsWith("Error: Expected test not to call console") && lines[2]) line = `console.* : ${lines[2]}`;
  // Jest's matcher failures start with `expect(x).toY()`; the next lines carry the substance.
  if (line.startsWith("expect(") && lines[1]) line = `${line} ${lines.slice(1, 3).join(" ")}`;
  return line
    .slice(0, 180)
    .replace(/\b\d+(\.\d+)?(px|ms)?\b/g, "N")
    .replace(/"[^"]{40,}"/g, '"…"')
    .replace(/'[^']{40,}'/g, "'…'");
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("`", "'");

function report(ctx: Context, title: string, header: string[], runs: ModeRun[], output: string): string {
  const md = [title, "", ...header, "", "## Per-mode results", ""];
  md.push(
    "| mode | passed | failed | skipped | files | suite errors | exit | wall | CPU | peak RSS | peak tree RSS | receipts | notes |",
    "| --- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --- |",
  );
  for (const r of runs) {
    const wall =
      r.wallSamples.length > 1
        ? `${seconds(median(r.wallSamples))} (${seconds(Math.min(...r.wallSamples))}–${seconds(Math.max(...r.wallSamples))})`
        : seconds(r.wallMs);
    const notes = [
      ...(r.report ? [] : ["**no JSON report**"]),
      ...(r.unstable.length ? [`**${r.unstable.length} tests changed status between rounds**`] : []),
    ];
    md.push(
      `| ${r.mode} | ${r.passed} | ${r.failed} | ${r.skipped} | ${r.files} | ${r.suiteErrors.length} | ${r.code ?? r.signal} | ${wall} | ${seconds(r.cpuMs)} | ${mib(r.rssSamples.length ? median(r.rssSamples) : null)} | ${mib(r.peakTreeRssBytes)} | ${r.receipts} | ${notes.join("; ")} |`,
    );
  }
  md.push("", ...(ctx.suite.report?.(ctx, runs) ?? []));

  const baseline = runs.find((r) => r.mode === "jsdom")?.assertions;
  for (const r of runs) {
    if (!r.report) continue;
    md.push(`## ${r.mode}`, "");
    if (r.suiteErrors.length) {
      md.push("### Suite errors (file failed outside a test)", "");
      for (const e of r.suiteErrors) md.push(`- \`${e.file}\`: ${signature(e.message)}`);
      md.push("");
    }
    const failures = [...r.assertions.values()].filter((a) => a.status === "failed");
    if (baseline && r.mode !== "jsdom") {
      const regress = failures.filter((a) => baseline.get(a.key)?.status === "passed");
      const missing = [...baseline.keys()].filter((k) => !r.assertions.has(k));
      const added = [...r.assertions.keys()].filter((k) => !baseline.has(k));
      const fixed = [...r.assertions.values()].filter(
        (a) => a.status === "passed" && baseline.get(a.key)?.status === "failed",
      );
      md.push(
        `Compared with jsdom: **${regress.length} pass on jsdom but fail here**, ${missing.length} missing, ${added.length} added, ${fixed.length} fail on jsdom but pass here.`,
        "",
      );
      if (regress.length) {
        md.push(`<details><summary>pass on jsdom, fail here (${regress.length})</summary>`, "");
        for (const a of regress) md.push(`- \`${a.key}\` — ${signature(a.messages[0] ?? "")}`);
        md.push("", "</details>", "");
      }
      if (missing.length) {
        md.push(`<details><summary>missing vs jsdom (${missing.length})</summary>`, "");
        for (const k of missing.slice(0, 300)) md.push(`- \`${k}\``);
        md.push("", "</details>", "");
      }
    }
    if (r.unstable.length) {
      md.push("### Changed status between rounds", "", ...r.unstable.map((k) => `- \`${k}\``), "");
    }
    if (!failures.length) {
      md.push("No failing tests.", "");
      continue;
    }
    const byBucket = new Map<string, number>();
    const bySignature = new Map<string, { count: number; buckets: Set<string>; example: string }>();
    for (const f of failures) {
      const bucket = ctx.suite.bucket(f.file);
      byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
      const sig = signature(f.messages[0] ?? "");
      const entry = bySignature.get(sig) ?? { count: 0, buckets: new Set(), example: f.key };
      entry.count++;
      entry.buckets.add(bucket);
      bySignature.set(sig, entry);
    }
    md.push("### Failures by area", "", "| area | failed |", "| --- | --: |");
    for (const [bucket, n] of [...byBucket].sort((a, b) => b[1] - a[1]).slice(0, 60)) md.push(`| ${bucket} | ${n} |`);
    md.push(
      "",
      "### Failures by error signature",
      "",
      "| count | signature | areas | example |",
      "| --: | --- | --- | --- |",
    );
    for (const [sig, e] of [...bySignature].sort((a, b) => b[1].count - a[1].count).slice(0, 150)) {
      const buckets = [...e.buckets];
      md.push(
        `| ${e.count} | ${cell(sig)} | ${buckets.slice(0, 6).join(", ")}${buckets.length > 6 ? ", …" : ""} | \`${e.example.replaceAll("|", "\\|")}\` |`,
      );
    }
    md.push("");
  }
  md.push(`Raw output (JSON report, log, probe records): \`${relative(repo, output)}/<mode>/\` (gitignored).`, "");
  return md.join("\n");
}
