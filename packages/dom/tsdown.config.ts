import { basename } from "node:path";
import { defineConfig, Rolldown, type UserConfig } from "tsdown";
import { baseConfig, buildTsconfig } from "../../tsdown.base.ts";

// Keep class names and public function names while minifying private helpers.
function minifyPrivate(reserved: string[]) {
  return {
    compress: { keepNames: { class: true, function: true } },
    mangle: { keepNames: { class: true, function: false }, reserved },
  };
}

// Ask the bundler for the public bindings, including re-exports. Testing Library
// reads query names for suggestions and jest-dom uses matcher names in errors.
async function minified(config: UserConfig & { entry: Record<string, string> }): Promise<UserConfig> {
  const { output } = await Rolldown.build({
    input: config.entry,
    cwd: import.meta.dirname,
    platform: "node",
    external: /^[^./]/,
    write: false,
  });
  const reserved = output.flatMap((chunk) => (chunk.type === "chunk" && chunk.isEntry ? chunk.exports : []));
  // Entry exports miss screen and render result methods, and React shows TestComponent
  // in renderHook stacks. Reserve these directly to avoid Rolldown's runtime name helpers.
  reserved.push("debug", "logTestingPlaygroundURL", "rerender", "unmount", "asFragment", "TestComponent");
  return {
    ...baseConfig,
    ...config,
    outputOptions: { exports: "named", minify: minifyPrivate(reserved) },
  };
}

// Load the same functions, config and caches from import and require. Use createRequire
// to skip Node's CommonJS export scan. The exported bindings must be stable.
const sharedImplementation: UserConfig["plugins"] = [
  baseConfig.plugins,
  {
    name: "shared-implementation",
    // Rolldown ends private CommonJS chunks with a getter per binding.
    // These helpers never reassign functions. Keep live getters for variables
    // that can change and leave public entry points alone.
    renderChunk(code, chunk) {
      if (chunk.isEntry) return;
      const stable = new Set<string>();
      const getter =
        /^Object\.defineProperty\(exports, "(\w+)", \{\s+enumerable: true,\s+get: function \(\) \{\s+return ([\w$]+);\s+\}\s+\}\);$/;
      let result = "";
      let offset = 0;
      for (const node of this.parse(code).body) {
        if (node.type === "FunctionDeclaration" && node.id) stable.add(node.id.name);
        if (node.type === "VariableDeclaration" && node.kind === "const") {
          for (const { id } of node.declarations) {
            if (id.type === "Identifier") stable.add(id.name);
            if (id.type === "ObjectPattern") {
              for (const p of id.properties) {
                if (p.type === "Property" && p.value.type === "Identifier") stable.add(p.value.name);
              }
            }
          }
        }
        if (node.type !== "ExpressionStatement") continue;
        const match = getter.exec(code.slice(node.start, node.end));
        if (match && stable.has(match[2])) {
          result += code.slice(offset, node.start) + `exports["${match[1]}"] = ${match[2]};`;
          offset = node.end;
        }
      }
      if (offset) return result + code.slice(offset);
    },
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk" || !chunk.isEntry || !chunk.exports.length) continue;
        this.emitFile({
          type: "asset",
          fileName: chunk.fileName.replace(/\.cjs$/, ".js"),
          source: `import {createRequire} from "node:module";export const {${chunk.exports.join(",")}}=createRequire(import.meta.url)("./${basename(chunk.fileName)}");`,
        });
      }
    },
  },
];

// Keep native imports of vitest and @jest/globals. Bundle CommonJS setup with
// matchers below so expect.extend never receives a synthetic default export.
const jestSetup = {
  ...baseConfig,
  entry: {
    "jest-dom/index": "src/jest-dom/index.ts",
    "jest-dom/vitest": "src/jest-dom/vitest.ts",
    "jest-dom/jest-globals": "src/jest-dom/jest-globals.ts",
  },
  format: "esm",
  dts: false,
  plugins: [
    {
      name: "esm-matchers",
      resolveId(id) {
        if (id === "./matchers.ts") return { id: "./matchers.js", external: true };
      },
    },
  ],
} satisfies UserConfig;

// Each build writes into one dist/. scripts/postbuild.ts reads across the outputs.
export default defineConfig([
  {
    ...baseConfig,
    // Let the minifier shorten private helpers. Class names drive WebIDL installation
    // and errors. Class methods keep their keys, but free functions need explicit names.
    outputOptions: {
      minify: minifyPrivate([
        "registerDomNamespace", // matched by scripts/postbuild.ts
        // Public functions and legacy constructors
        "createWindow",
        "installGlobals",
        "uninstall",
        "currentDocument",
        "currentWindow",
        "currentWindowOrNull",
        "setCurrentWindow",
        "getComputedStyle",
        "Image",
        "Audio",
        "Option",
        // CSS namespace and operations installed by descriptor
        "escape",
        "registerProperty",
        "supports",
        "documentParseHTMLUnsafe",
        "visualViewportGetter",
        "hasFocus",
        "checkVisibilityMethod",
        "getBoundingClientRect",
        "getClientRects",
        "scrollIntoView",
        "toString",
        "blur",
        "focus",
        "entries",
        "Date",
        "AbortSignal",
        "timeout",
        "restore",
      ]),
    },
    // Core DOM: hundreds of class methods without explicit return types, so keep tsrs here.
    entry: {
      "dom/index": "src/index.ts",
      "dom/internal": "src/internal.ts",
    },
    outExtensions: () => ({ dts: ".cjs" }),
    dts: { generator: "tsrs", tsconfig: buildTsconfig },
  },
  await minified({
    entry: {
      "aria/index": "src/aria/index.ts",
      "aria/internal": "src/aria/internal.ts",
    },
    format: "cjs",
    plugins: sharedImplementation,
  }),
  await minified({
    entry: {
      "react/index": "src/react/index.ts",
      "react/pure": "src/react/pure.ts",
      "react/dont-cleanup-after-each": "src/react/dont-cleanup-after-each.ts",
    },
    format: ["esm", "cjs"],
  }),
  {
    ...baseConfig,
    // ESM-only environment & register entries with oxc declarations.
    entry: {
      "register/index": "src/register/index.ts",
      "register/pure": "src/register/pure.ts",
      "vitest-environment/index": "src/vitest-environment/index.ts",
      "vitest-environment/plugin": "src/vitest-environment/plugin.ts",
      "vitest-environment/failure-snapshot": "src/vitest-environment/failure-snapshot.ts",
      "vitest-environment/jsx-runtime": "src/vitest-environment/jsx-runtime.ts",
      "vitest-environment/jsx-dev-runtime": "src/vitest-environment/jsx-dev-runtime.ts",
      "vitest-environment/shared-workers": "src/vitest-environment/shared-workers.ts",
    },
  },
  jestSetup,
  await minified({
    // Hand-maintained upstream-identical typings under types/.
    entry: {
      ...jestSetup.entry,
      "jest-dom/matchers": "src/jest-dom/matchers.ts",
      "testing-library/index": "src/testing-library/index.ts",
      "testing-library/agent": "src/testing-library/agent.ts",
    },
    dts: false,
    format: "cjs",
    plugins: sharedImplementation,
  }),
  {
    ...baseConfig,
    entry: { "user-event/index": "src/user-event/index.ts" },
    format: ["esm", "cjs"],
    dts: false,
    outputOptions: {
      exports: "named",
      // Direct actions share names with the instance methods. Preserve both when
      // Rolldown disambiguates them, since setup() reads each implementation's name.
      keepNames: true,
      // oxfmt-ignore
      minify: minifyPrivate([
        "clear", "click", "copy", "cut", "dblClick", "deselectOptions", "hover", "keyboard",
        "paste", "pointer", "selectOptions", "tab", "tripleClick", "type", "unhover", "upload",
        "setupMain", "setupSub",
      ]),
    },
  },
]);
