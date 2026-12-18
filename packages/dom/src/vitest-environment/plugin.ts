// `plugins: [ctrlDom()]` in vitest.config.ts, published as `@ctrl/dom/vitest`: @ctrl/dom's Vitest
// environment, plus every stock Testing Library import routed to @ctrl/dom's implementation, so
// existing tests run on the whole stack unchanged. Only @ctrl/dom needs to be installed: the
// environment is referenced by path, and the plugin answers for the name "ctrl-dom" too (per-file
// docblocks). Works in every pool: under VM pools, `@ctrl/dom` itself resolves to a bridge
// returning the environment's DOM instance (scripts/postbuild.ts, writeBridges), so nothing here
// needs to be inlined.

import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vitest/config";
import type { CtrlDomEnvironmentOptions } from "./index.ts";

export type { CtrlDomEnvironmentOptions };

export interface CtrlDomPluginOptions extends CtrlDomEnvironmentOptions {
  /**
   * Route stock `@testing-library/react`, `/dom`, `/user-event` and `/jest-dom` imports to
   * @ctrl/dom's implementations (default true). `false` swaps only the DOM.
   */
  testingLibrary?: boolean;
  /**
   * Agent-oriented debug output, the same as the `CTRL_DOM_DEBUG` env var (which wins when set):
   * `"aria"` prints accessibility snapshots instead of HTML in `screen.debug()`, `prettyDOM` and
   * failing query errors (with the closest matching elements); `"compact"` prints HTML without
   * class/style attributes and SVG internals. Default: upstream output.
   *
   * When on (here or through `CTRL_DOM_DEBUG`), the plugin also adds a setup file that appends a
   * snapshot of `document.body` to every failing test's error, taken before cleanup.
   */
  debug?: "aria" | "compact";
  /**
   * Unproxy React's CommonJS packages in Vitest (default true): resolves `react/jsx-runtime` and
   * `react/jsx-dev-runtime` to ES module copies without a default export, and loads `react`,
   * `react-dom` and `react-dom/client` through a tiny inlined CommonJS wrapper. Vitest otherwise
   * hands transformed code a Proxy over CommonJS dependencies (so every `jsxDEV` and `React.use*`
   * call hits the Proxy's `get` trap) and runs Node's `cjs-module-lexer` over them on every
   * worker. Left alone when the project resolves React to another copy or alias.
   */
  jsxRuntime?: boolean;
  /**
   * Run a worker's test files one after another in the same realm instead of starting a worker
   * per file (default false): Vitest's `isolate: false`, with first-party modules evaluated again
   * and the window reset before each file, and Testing Library's cleanup registered for each
   * (./shared-workers.ts has the details). Much faster for suites of many short files — Base UI's
   * 9,199 tests take 35 s isolated and 7–8 s this way — and less isolated: modules Vitest loads
   * from node_modules stay loaded, so a file can see what an earlier one did to a dependency's
   * module state, to `<head>`, or to a prototype. Needs @ctrl/dom's Testing Library
   * (`testingLibrary`), and does nothing in the VM pools, which reuse workers already.
   */
  sharedWorkers?: boolean;
}

// The environment and agent debug mode's failure snapshots (docs/agent-debugging.md: a setup file
// that appends an aria snapshot of document.body to every failing test's error), next to this
// module and in its form: the TypeScript sources in the workspace, the bundles once published.
const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const sibling = (name: string) => fileURLToPath(new URL(`./${name}${extension}`, import.meta.url));
const environment = sibling("index");
const failureSnapshot = sibling("failure-snapshot");
const sharedWorkersSetup = sibling("shared-workers");
/** React's JSX runtimes as ES modules without a default export (./jsx-runtime.ts has the reason). */
const JSX_RUNTIMES = new Map<string, string>([
  ["react/jsx-runtime", sibling("jsx-runtime")],
  ["react/jsx-dev-runtime", sibling("jsx-dev-runtime")],
]);
/**
 * React specifiers unproxied in Vitest: JSX runtimes map to their external ESM copy; CommonJS
 * entries (`react`, `react-dom`, `react-dom/client`) map to `null` and load through an inlined
 * wrapper to skip Node's cjs-module-lexer and Vitest's CJS-interop Proxy (module-evaluator
 * `shouldInterop`). Named and namespace imports read copied properties on `__vite_ssr_exports__`.
 * The default import is the original `module.exports`, so a spy on that object also sees calls
 * from CommonJS consumers.
 */
const REACT_TARGETS = new Map<string, string | null>([
  ...JSX_RUNTIMES,
  ["react", null],
  ["react-dom", null],
  ["react-dom/client", null],
]);
const CJS_WRAP_QUERY = "?ctrl-dom-cjs";
const CJS_WRAP_INLINE = /\?ctrl-dom-cjs$/;
const JSX_RUNTIME_EXTERNAL = [...JSX_RUNTIMES.values()].map((f) => new RegExp(`^${RegExp.escape(f)}$`));
const SHARED_WORKERS_INLINE = new RegExp(`^${RegExp.escape(sharedWorkersSetup)}$`);
const FS_PREFIX = "/@fs/";
const DEBUG_FORMATS = new Set(["aria", "compact", "html"]);
const ENVIRONMENT_NAME = "ctrl-dom";
const ENVIRONMENT_PACKAGE = `vitest-environment-${ENVIRONMENT_NAME}`;

const TESTING_LIBRARY = [
  { find: /^@testing-library\/react(\/.*)?$/, replacement: "@ctrl/dom/react$1" },
  { find: /^@testing-library\/dom$/, replacement: "@ctrl/dom/testing-library" },
  { find: /^@testing-library\/user-event$/, replacement: "@ctrl/dom/user-event" },
  { find: /^@testing-library\/jest-dom(\/.*)?$/, replacement: "@ctrl/dom/jest-dom$1" },
];

const ownRequire = createRequire(import.meta.url);

function stripFsPrefix(id: string): string {
  if (!id.startsWith(FS_PREFIX)) return id;
  const path = id.slice(FS_PREFIX.length);
  return path.startsWith("/") || /^[a-z]:\//i.test(path) ? path : `/${path}`;
}

function isCjsFile(file: string): boolean {
  return file.endsWith(".js") || file.endsWith(".cjs");
}

/**
 * The canonical file Node loads for `specifier` from this package, or null. Unproxying applies
 * only when the project's Vite resolver points at the same file (leaving aliases or a second copy
 * of React alone).
 */
function resolveOwn(specifier: string, cjsOnly: boolean): string | null {
  try {
    const file = realpathSync(ownRequire.resolve(specifier));
    return cjsOnly && !isCjsFile(file) ? null : file;
  } catch {
    return null;
  }
}

function matchesReactFile(file: string, canonicalReactPath: string): boolean {
  if (file === canonicalReactPath) return true;
  try {
    return realpathSync(file) === canonicalReactPath;
  } catch {
    return false;
  }
}

// Vitest supplies a pool-local require and the resolved filename without the wrapper query.
const CJS_WRAPPER = `const _mod = require(__filename);
Object.defineProperties(__vite_ssr_exports__, Object.getOwnPropertyDescriptors(_mod));
Object.defineProperty(__vite_ssr_exports__, "default", { value: _mod, enumerable: true, configurable: true, writable: true });`;

/** @ctrl/dom's Vitest environment plus (by default) the Testing Library aliases. */
export function ctrlDom(options: CtrlDomPluginOptions = {}): Plugin {
  const { testingLibrary = true, debug, jsxRuntime = true, sharedWorkers = false, ...environmentOptions } = options;
  if (sharedWorkers && !testingLibrary) {
    throw new Error(
      "@ctrl/dom: `sharedWorkers` needs `testingLibrary` (the default): stock @testing-library/react registers its cleanup for the first test file of a worker only.",
    );
  }
  // Set once Vitest configures a project: the same plugins may serve a Vite build or dev server.
  let underVitest = false;
  /** Canonical path @ctrl/dom resolves for each React specifier (null: not installed or not CJS). */
  const reactPaths = new Map<string, string | null>();
  // Agent debug output (docs/agent-debugging.md); a CTRL_DOM_DEBUG set in the shell wins.
  const shellDebug = process.env.CTRL_DOM_DEBUG;
  const agentMode = DEBUG_FORMATS.has((shellDebug ?? debug ?? "").trim().toLowerCase());
  return {
    name: "@ctrl/dom",
    // Before Vite's own resolver, which would look for the package in node_modules.
    enforce: "pre",
    // `// @vitest-environment ctrl-dom`: Vitest looks a custom environment name up as the package
    // `vitest-environment-<name>`, through Vite's resolver.
    // Synchronous on the non-matching fast path to avoid a Promise + microtask on every import.
    resolveId(id, importer, resolveOptions) {
      if (id === ENVIRONMENT_PACKAGE) return environment;
      if (!jsxRuntime || !underVitest) return null;
      const copy = REACT_TARGETS.get(id);
      // Let Vite resolve the /@fs/ and root-relative URLs replayed by Vitest's fsModuleCache.
      if (copy === undefined) return null;
      // The copy's own import of the runtime is React's.
      if (copy !== null && importer === copy) return null;
      let react = reactPaths.get(id);
      if (react === undefined) reactPaths.set(id, (react = resolveOwn(id, copy === null)));
      if (react === null) return null;
      return this.resolve(id, importer, { ...resolveOptions, skipSelf: true }).then((resolved) => {
        if (resolved === null) return null;
        const q = resolved.id.indexOf("?");
        const clean = stripFsPrefix(q === -1 ? resolved.id : resolved.id.slice(0, q));
        if (copy === null && !isCjsFile(clean)) return null;
        if (!matchesReactFile(clean, react)) return null;
        // Node's --preserve-symlinks keys require.cache by the path through the link.
        return copy ?? `${clean}${CJS_WRAP_QUERY}`;
      });
    },
    load(id) {
      if (!jsxRuntime || !underVitest || !id.endsWith(CJS_WRAP_QUERY)) return null;
      return CJS_WRAPPER;
    },
    config(config) {
      // The project's environment unless it names another one (`environment: "node"` with
      // per-file docblocks for ctrl-dom): "ctrl-dom" becomes the path, since Vitest checks a run's
      // environment is an installed package before plugins resolve it.
      const configured = config.test?.environment;
      const inline: RegExp[] = [];
      // Vite would merge true with an array into [true, ...patterns]. Vitest already inlines everything.
      if (config.test?.server?.deps?.inline !== true) {
        if (jsxRuntime) inline.push(CJS_WRAP_INLINE);
        if (sharedWorkers) inline.push(SHARED_WORKERS_INLINE);
      }
      return {
        ...(testingLibrary ? { resolve: { alias: TESTING_LIBRARY } } : {}),
        test: {
          server: {
            deps: {
              // Loaded by Node, like a dependency, wherever this package is (a workspace's sources
              // too): an ES module without a default export gets no Proxy only when Vitest does
              // not transform it.
              ...(jsxRuntime ? { external: [...JSX_RUNTIME_EXTERNAL] } : {}),
              ...(inline.length > 0 ? { inline } : {}),
            },
          },
          ...(sharedWorkers ? { isolate: false } : {}),
          ...(configured === undefined || configured === ENVIRONMENT_NAME ? { environment } : {}),
          environmentOptions: { [ENVIRONMENT_NAME]: environmentOptions },
          ...(debug && shellDebug === undefined ? { env: { CTRL_DOM_DEBUG: debug } } : {}),
          // Added after the project's own setup files, so the afterEach hooks they register run first.
          ...(agentMode ? { setupFiles: [failureSnapshot] } : {}),
        },
      };
    },
    // The resolved project config (a CLI `--pool` included) is known only here.
    configureVitest({ project, defineCacheKeyGenerator }) {
      const config = project.config;
      if (config.browser?.enabled) return;
      underVitest = true;
      // What these options resolve imports to is in the transforms Vitest keeps on disk: a key
      // per combination, or a file transformed under one would be reused under another.
      // The extension too: in this workspace the plugin runs from sources and from its bundle, and
      // each resolves JSX to its own copy of the runtime.
      defineCacheKeyGenerator(
        () => `@ctrl/dom testingLibrary=${testingLibrary} jsxRuntime=${jsxRuntime} reactCjs=2${extension}`,
      );
      // First, so each file starts from the reset: before the project's setup files import anything.
      if (sharedWorkers && config.pool !== "vmThreads" && config.pool !== "vmForks") {
        config.setupFiles = [sharedWorkersSetup, ...config.setupFiles];
        // Its end-of-file reset is an afterAll hook that must run last (./shared-workers.ts).
        if (config.sequence.hooks !== "stack") config.env = { ...config.env, CTRL_DOM_SHARED_WORKERS_END: "0" };
      }
    },
  };
}

export default ctrlDom;
