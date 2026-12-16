import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, globSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve } from "node:path";
import { exec, readJsonl, runSuite, type Context } from "../lib/runner.ts";

const localBun = join(import.meta.dirname, "output/bun");
const bun = process.env.CARBON_BUN ?? (existsSync(localBun) ? localBun : "bun");

// Node-only files compile Svelte for SSR and must never get our DOM preload.
function domFiles({ checkout, filters }: Context) {
  const roots = filters.map((path) => resolve(checkout, path));
  return globSync("tests/**/*.test.ts", { cwd: checkout })
    .filter((file) => {
      const path = join(checkout, file);
      return (
        roots.some((root) => path === root || path.startsWith(root + "/")) &&
        !/@(?:vitest|jest)-environment\s+node\b/.test(readFileSync(path, "utf8"))
      );
    })
    .sort();
}

await runSuite({
  title: "Carbon Components Svelte",
  dir: import.meta.dirname,
  runner: "bun",
  runtime: () => `Bun ${execFileSync(bun, ["--revision"], { encoding: "utf8" }).trim()}`,
  react: false,
  modes: ["jsdom", "ctrl-dom"],
  bin: "node_modules/svelte-bun/package.json",
  versions: [
    "svelte",
    "svelte-bun",
    "jsdom",
    "@testing-library/svelte",
    "@testing-library/dom",
    "@testing-library/user-event",
    "@testing-library/jest-dom",
  ],
  install: ({ checkout }) => exec(bun, ["install", "--frozen-lockfile", "--ignore-scripts"], checkout),
  prepare(ctx) {
    const files = domFiles(ctx);
    if (!files.length) throw new Error("No Carbon DOM tests selected");
    ctx.filters = files;
  },
  filterArgs: ({ filters }) => filters.map((file) => "./" + file),
  command({ checkout, harness, ctrlDom, out, workers, flags }) {
    const config = join(harness, "bunfig.toml");
    const original = readFileSync(join(checkout, "bunfig.toml"), "utf8");
    const probe = join(harness, "probe.mjs");
    copyFileSync(join(import.meta.dirname, "probe.mjs"), probe);
    if (!original.includes('environment = "jsdom"') || !original.includes("preload = ["))
      throw new Error("Carbon's bunfig.toml changed. Check the DOM environment and preloads.");
    const preload = ctrlDom ? '"@ctrl/dom/register", ' : "";
    const base = ctrlDom ? original.replace('environment = "jsdom"', 'environment = "node"') : original;
    writeFileSync(config, base.replace("preload = [", `preload = [${preload}"./${relative(checkout, probe)}",`));
    return {
      executable: bun,
      // Carbon uses Bun fake timers. Leave Date and performance on Bun's clock.
      env: { CTRL_DOM_TIME_SKIP: "0" },
      argv: [
        "test",
        "--config=" + config,
        "--isolate=modules",
        "--parallel=" + workers,
        "--reporter=junit",
        "--reporter-junit-suites=flat",
        "--reporter-outfile=" + join(out, "junit.xml"),
        ...(flags.grep ? ["-t", flags.grep] : []),
      ],
    };
  },
  convertReport({ checkout, out, filters, flags }, json, startTime) {
    const xml = join(out, "junit.xml");
    if (!existsSync(xml)) return;
    const { JSDOM } = createRequire(join(checkout, "package.json"))("jsdom");
    const { document } = new JSDOM(readFileSync(xml, "utf8"), { contentType: "text/xml" }).window;
    const testResults = [...document.documentElement.children].map((suite) => {
      const name = join(checkout, suite.getAttribute("file"));
      const assertionResults = [...suite.querySelectorAll("testcase")].map((test) => {
        const failure = test.querySelector("failure, error");
        return {
          fullName: test.getAttribute("name"),
          status: failure ? "failed" : test.querySelector("skipped") ? "skipped" : "passed",
          failureMessages: failure ? [failure.textContent || failure.getAttribute("message")] : [],
        };
      });
      return { name, assertionResults, status: suite.querySelector("failure, error") ? "failed" : "passed" };
    });
    if (!flags.grep && testResults.length !== filters.length)
      throw new Error(`Bun reported ${testResults.length} of ${filters.length} files`);
    if (readJsonl(join(out, "environments.jsonl")).length !== testResults.length)
      throw new Error("Expected one DOM probe per Carbon test file");
    writeFileSync(json, JSON.stringify({ startTime, testResults }));
  },
  bucket: (file) => file.split("/")[1],
  describe: () => ["- Svelte 5 DOM tests, stock Testing Library"],
});
