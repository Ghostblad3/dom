import { createHash } from "node:crypto";
import { relative } from "node:path";
import { stripVTControlCharacters } from "node:util";

// Each mode starts once per cycle. Keep the requested order for the first round.
export function roundOrder(modes: string[], round: number): string[] {
  const start = (round - 1) % modes.length;
  return [...modes.slice(start), ...modes.slice(0, start)];
}

// A failed assertion is still a measured test. A skipped or missing one is not.
export function testSelection(assertions: ReadonlyMap<string, Pick<Assertion, "status">>): string {
  const hash = createHash("sha256");
  for (const key of [...assertions.keys()].sort()) {
    hash.update(JSON.stringify([key, assertions.get(key)!.status === "skipped"]));
  }
  return hash.digest("hex");
}

export interface Assertion {
  key: string;
  file: string;
  name: string;
  status: string;
  messages: string[];
}

interface TestFile {
  name: string;
  status?: string;
  message?: string;
  assertionResults: Array<{ fullName: string; status: string; failureMessages?: string[] }>;
}

/** The runner and the baseline must agree on skipped tests and duplicate titles. */
export function parseReport(report: { startTime: number; testResults: TestFile[] }, checkout: string) {
  const run = {
    passed: 0,
    failed: 0,
    skipped: 0,
    files: report.testResults.length,
    suiteErrors: [] as Array<{ file: string; message: string }>,
    assertions: new Map<string, Assertion>(),
  };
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
      if (run.assertions.has(key)) throw new Error(`Duplicate test key ${key}`);
      run.assertions.set(key, { key, file: rel, name: t.fullName, status, messages: t.failureMessages ?? [] });
      run[status]++;
    }
  }

  return { startTime: report.startTime, ...run };
}

interface Samples {
  runId: string;
  round: number;
  rounds: number;
  wallSamples: number[];
  rssSamples: number[];
  guards: string[];
}

/** Never promote partial runs, failed guards or a median from only some of the rounds. */
export function validateSamples(run: Samples, label: string): void {
  if (!run.runId || !Array.isArray(run.guards)) throw new Error(`${label}: rerun with the current harness`);
  if (run.guards.length) throw new Error(`${label}: ${run.guards.join(", ")}`);
  const complete = (xs: number[]) => xs?.length === run.rounds && xs.every((x) => Number.isFinite(x) && x > 0);
  if (
    !Array.isArray(run.rssSamples) ||
    !Number.isSafeInteger(run.rounds) ||
    run.rounds < 1 ||
    run.round !== run.rounds ||
    !complete(run.wallSamples) ||
    (run.rssSamples.length && !complete(run.rssSamples))
  )
    throw new Error(`${label}: incomplete measurement, round ${run.round} of ${run.rounds}`);
}

interface Failures {
  failing: string[];
  unstable?: string[];
  flaky?: string[];
}

// An earlier failure counts even if the last round passed. Flag an intermittent
// baseline failure again if it now fails consistently.
export function compareFailures(baseline: Failures, current: Failures) {
  const ignored = new Set(baseline.flaky);
  const before = new Set(baseline.failing.filter((key) => !baseline.unstable?.includes(key)));
  const now = new Set([...current.failing, ...(current.unstable ?? [])]);
  const intermittent = new Set(current.unstable);
  const newlyFailing = [...now].filter(
    (key) => !ignored.has(key) && !before.has(key) && !(intermittent.has(key) && baseline.unstable?.includes(key)),
  );
  const fixed = baseline.failing.filter(
    (key) => !ignored.has(key) && !now.has(key) && !baseline.unstable?.includes(key),
  );
  return { newlyFailing, fixed };
}
