/**
 * The ctrlDom() Vitest plugin (src/plugin.ts, published as `@ctrl/dom/vitest`): `sharedWorkers`
 * and the JSX runtime copies.
 *
 * Spec: Vitest plugin API — `configureVitest({ project })`, https://vitest.dev/api/advanced/plugin.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { mergeConfig } from "vitest/config";
import { ctrlDom } from "../../src/vitest-environment/plugin.ts";

describe("ctrlDom({ sharedWorkers }) — Vitest `isolate: false` with the plugin's setup file first, https://vitest.dev/config/#isolate", () => {
  type Config = { test: { isolate?: boolean; server: { deps: { inline?: RegExp[]; external?: RegExp[] } } } };
  type Hook = (context: {
    project: { config: Record<string, unknown> };
    defineCacheKeyGenerator: (generate: () => string) => void;
  }) => void;
  const config = (options: Parameters<typeof ctrlDom>[0], projectConfig = {}) =>
    (ctrlDom(options).config as unknown as (config: object) => Config)(projectConfig);
  const configured = (options: Parameters<typeof ctrlDom>[0], project: Record<string, unknown>) => {
    (ctrlDom(options).configureVitest as unknown as Hook)({
      project: { config: project },
      defineCacheKeyGenerator() {},
    });
    return project as { setupFiles: string[]; env?: Record<string, string> };
  };
  const project = (extra: Record<string, unknown> = {}) => ({
    pool: "forks",
    setupFiles: ["/project/setup.ts"],
    sequence: { hooks: "stack" },
    ...extra,
  });

  test("off by default: `isolate` and the setup files are the project's", () => {
    expect(config({}).test.isolate).toBeUndefined();
    expect(config({ jsxRuntime: false }).test.server.deps.inline).toBeUndefined();
    expect(config({}).test.server.deps.inline?.some((p) => p.test("/shared-workers.ts"))).toBe(false);
    expect(configured({}, project()).setupFiles).toEqual(["/project/setup.ts"]);
  });

  test("on: `isolate: false`, and the plugin's setup file first and transformed by Vitest, so it runs again for every test file", () => {
    const { test: options } = config({ sharedWorkers: true });
    expect(options.isolate).toBe(false);
    const { setupFiles } = configured({ sharedWorkers: true }, project());
    expect(setupFiles).toHaveLength(2);
    expect(setupFiles[0]).toMatch(/[\\/]shared-workers\.[jt]s$/);
    expect(setupFiles[1]).toBe("/project/setup.ts");
    expect(options.server.deps.inline!.some((pattern) => pattern.test(setupFiles[0]))).toBe(true);
  });

  test("preserves inline: true when Vite merges the plugin's dependency settings", () => {
    const projectConfig = { test: { server: { deps: { inline: true } } } };
    const merged = mergeConfig(projectConfig, config({ sharedWorkers: true }, projectConfig));
    expect(merged.test.server.deps.inline).toBe(true);
  });

  test("the VM pools give each file a context of its own already: no setup file", () => {
    for (const pool of ["vmThreads", "vmForks"])
      expect(configured({ sharedWorkers: true }, project({ pool })).setupFiles).toEqual(["/project/setup.ts"]);
  });

  test("a hook order other than Vitest's default leaves out the end-of-file reset, which has to run last — https://vitest.dev/config/#sequence-hooks", () => {
    expect(configured({ sharedWorkers: true }, project()).env).toBeUndefined();
    expect(configured({ sharedWorkers: true }, project({ sequence: { hooks: "list" } })).env).toEqual({
      CTRL_DOM_SHARED_WORKERS_END: "0",
    });
  });

  test("needs @ctrl/dom's Testing Library: stock @testing-library/react registers its cleanup for a worker's first file only", () => {
    expect(() => ctrlDom({ sharedWorkers: true, testingLibrary: false })).toThrow(/sharedWorkers.*testingLibrary/);
  });
});

describe("ctrlDom({ jsxRuntime }) — React's JSX runtime as an ES module without a default export", () => {
  type Resolve = (
    this: { resolve: (id: string) => Promise<{ id: string } | null> },
    id: string,
    importer: string | undefined,
    options: object,
  ) => string | null | Promise<string | null>;
  type Hook = (context: {
    project: { config: Record<string, unknown> };
    defineCacheKeyGenerator: (generate: () => string) => void;
  }) => void;
  const require = createRequire(import.meta.url);
  /** resolveId of a plugin that Vitest has configured, with Vite resolving `id` to `resolved`. */
  const resolver = (options: Parameters<typeof ctrlDom>[0], resolved: (id: string) => string | null) => {
    const plugin = ctrlDom(options);
    const keys: string[] = [];
    (plugin.configureVitest as unknown as Hook)({
      project: { config: { pool: "forks", setupFiles: [], sequence: { hooks: "stack" } } },
      defineCacheKeyGenerator: (generate) => keys.push(generate()),
    });
    const context = { resolve: async (id: string) => (resolved(id) === null ? null : { id: resolved(id)! }) };
    const resolve = (id: string, importer = "/project/app.tsx") =>
      (plugin.resolveId as unknown as Resolve).call(context, id, importer, {});
    return { resolve, keys };
  };
  const react = (id: string) => require.resolve(id);

  // pnpm's React is under the workspace root (/node_modules/...) but outside the package (/@fs/...).
  test.each([
    { root: "workspace", cwd: "../../../..", args: ["--pool", "threads"] },
    { root: "package", cwd: "../..", args: ["--pool", "vmThreads", "--no-inject-cjs-globals"] },
  ])("React's CommonJS wrapper survives a warm filesystem cache at the $root root", ({ cwd, args }) => {
    using cache = mkdtempDisposableSync(join(tmpdir(), "ctrl-dom-module-cache-"));
    const cli = join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
    const config = join(import.meta.dirname, "module-cache/vitest.config.ts");
    const command = [cli, "run", "--config", config, "--fsModuleCachePath", cache.path, ...args];
    for (const pass of ["cold", "warm"]) {
      const result = spawnSync(process.execPath, command, { cwd: join(import.meta.dirname, cwd), encoding: "utf8" });
      expect(result.status, `${pass} run\n${result.stdout}\n${result.stderr}`).toBe(0);
    }
  });

  test("the project's react/jsx-runtime, react/jsx-dev-runtime, react, react-dom and react-dom/client are unproxied", async () => {
    const { resolve } = resolver({}, react);
    expect(await resolve("react/jsx-runtime")).toBe(
      fileURLToPath(new URL("../../src/vitest-environment/jsx-runtime.ts", import.meta.url)),
    );
    expect(await resolve("react/jsx-dev-runtime")).toBe(
      fileURLToPath(new URL("../../src/vitest-environment/jsx-dev-runtime.ts", import.meta.url)),
    );
    expect(await resolve("react")).toBe(`${react("react")}?ctrl-dom-cjs`);
    expect(await resolve("react-dom")).toBe(`${react("react-dom")}?ctrl-dom-cjs`);
    expect(await resolve("react-dom/client")).toBe(`${react("react-dom/client")}?ctrl-dom-cjs`);
    expect(await resolve("react-dom/server")).toBeNull();
  });

  test("leaves cached module URLs and unrelated imports to Vite synchronously", () => {
    const { resolve } = resolver({}, react);
    expect(resolve("./component.tsx")).toBeNull();
    for (const file of [
      "/node_modules/react/index.js",
      "/project/node_modules/react/index.js",
      "C:/project/node_modules/react/index.js",
    ]) {
      const wrapped = `${file}?ctrl-dom-cjs`;
      expect(resolve(wrapped)).toBeNull();
      expect(resolve(posix.join("/@fs/", wrapped))).toBeNull();
    }
  });

  test("the wrapper preserves Vite's symlink path and rechecks its target on each resolution", async () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), "ctrl-dom-plugin-test-"));
    const reactPath = react("react");
    const link = join(dir.path, "linked-react");
    const entry = basename(reactPath);
    const vitePath = join(link, entry).replaceAll(sep, "/");
    const { resolve } = resolver({}, () => posix.join("/@fs/", vitePath) + "?v=1");
    expect(await resolve("react")).toBeNull();

    symlinkSync(dirname(reactPath), link, "junction");
    expect(await resolve("react")).toBe(`${vitePath}?ctrl-dom-cjs`);

    const other = join(dir.path, "other-react");
    mkdirSync(other);
    writeFileSync(join(other, entry), "module.exports = {};");
    unlinkSync(link);
    symlinkSync(other, link, "junction");
    expect(await resolve("react")).toBeNull();
  });

  test("the copies export what React's runtimes export, and nothing as default (Vitest wraps a module with a default in a Proxy)", async () => {
    const dev = await import("../../src/vitest-environment/jsx-dev-runtime.ts");
    const runtime = await import("../../src/vitest-environment/jsx-runtime.ts");
    const reactDev = require("react/jsx-dev-runtime") as Record<string, unknown>;
    const reactRuntime = require("react/jsx-runtime") as Record<string, unknown>;
    expect(Object.keys(dev).sort()).toEqual(Object.keys(reactDev).sort());
    expect(Object.keys(runtime).sort()).toEqual(Object.keys(reactRuntime).sort());
    for (const key of Object.keys(reactDev)) expect((dev as Record<string, unknown>)[key]).toBe(reactDev[key]);
    for (const key of Object.keys(reactRuntime))
      expect((runtime as Record<string, unknown>)[key]).toBe(reactRuntime[key]);
  });

  test("a copy's own import of the runtime is React's", async () => {
    const { resolve } = resolver({}, react);
    const copy = (await resolve("react/jsx-runtime"))!;
    expect(await resolve("react/jsx-runtime", copy)).toBeNull();
  });

  test("left alone when the project resolves the runtime to something else (an alias to another JSX runtime, a second React)", async () => {
    const { resolve } = resolver({}, () => fileURLToPath(import.meta.url));
    expect(await resolve("react/jsx-runtime")).toBeNull();
    expect(await resolve("react")).toBeNull();
    expect(await resolver({}, () => null).resolve("react/jsx-dev-runtime")).toBeNull();
    expect(await resolver({}, () => null).resolve("react-dom")).toBeNull();
  });

  test("`jsxRuntime: false`, and a Vite build or dev server that shares the plugins, resolve nothing", async () => {
    expect(await resolver({ jsxRuntime: false }, react).resolve("react/jsx-runtime")).toBeNull();
    expect(await resolver({ jsxRuntime: false }, react).resolve("react")).toBeNull();
    const outsideVitest = ctrlDom({}).resolveId as unknown as Resolve;
    const context = { resolve: async (id: string) => ({ id: react(id) }) };
    expect(await outsideVitest.call(context, "react/jsx-runtime", "/project/app.tsx", {})).toBeNull();
    expect(await outsideVitest.call(context, "react", "/project/app.tsx", {})).toBeNull();
  });

  test("the options that change what imports resolve to are in the key of Vitest's on-disk module cache — https://vitest.dev/api/advanced/plugin", () => {
    const key = (options: Parameters<typeof ctrlDom>[0]) => resolver(options, react).keys[0];
    expect(new Set([key({}), key({ jsxRuntime: false }), key({ testingLibrary: false })]).size).toBe(3);
    expect(key({})).toBe(key({ debug: "aria" }));
  });
});
