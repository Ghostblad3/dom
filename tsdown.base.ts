import { join } from "node:path";
import type { UserConfig } from "tsdown";

export const buildTsconfig = join(import.meta.dirname, "tsconfig.build.json");

// Rolldown's CJS `__toESM` uses `Object.create(proto)`, which caches a V8 map owned by the first
// Jest vm realm to load the bundle and leaks that file's realm for the life of the worker.
const crossRealmInterop = {
  name: "cross-realm-interop",
  renderChunk(code: string, _chunk: unknown, options: { format: string }): string | null {
    if (options.format !== "cjs" || !code.includes("var __toESM =")) return null;
    const out = code.replace("__create(__getProtoOf(mod))", "{ __proto__: __getProtoOf(mod) }");
    if (out === code) {
      throw new Error("rolldown's __toESM helper changed: update crossRealmInterop in tsdown.base.ts");
    }
    return out;
  },
};

// Under Jest `--experimental-vm-modules`, ESM importing a CJS bundle receives `module.exports` as
// its default export, while `require()` expects `.default` + named exports + `__esModule`.
const defaultIsModuleExports = {
  name: "default-is-module-exports",
  renderChunk(code: string, chunk: { isEntry: boolean; exports: string[] }, options: { format: string }) {
    if (options.format !== "cjs" || !chunk.isEntry || !chunk.exports.includes("default")) return null;
    return `${code}\nmodule.exports = Object.defineProperty(Object.assign(exports.default, exports), "__esModule", { value: true });\n`;
  },
};

export const baseConfig: UserConfig = {
  platform: "node",
  fixedExtension: false,
  tsconfig: buildTsconfig,
  dts: { generator: "oxc", tsconfig: buildTsconfig },
  deps: { neverBundle: [/^(?!src\/)[^./]/] },
  minify: true,
  // @ctrl/dom runs several builds into one dist/. tsdown's default hashes a chunk's module ids, which
  // gives every build's rolldown runtime chunk the same name whatever helpers it holds.
  hash: "content",
  cjsDefault: false,
  plugins: [crossRealmInterop, defaultIsModuleExports],
  outputOptions(opts, format) {
    return {
      ...opts,
      keepNames: true,
      ...(format === "cjs" ? { exports: "named" } : {}),
    };
  },
  // Keep side-effectful internal src/ registration modules when package.json declares dist/ sideEffects,
  // while still allowing Rolldown to tree-shake unused external imports (e.g. node:module in runtime helpers).
  inputOptions: { checks: { pluginTimings: false }, treeshake: { moduleSideEffects: (_id, external) => !external } },
  suppressWarnings: [/recommend using the ESM format/i],
};
