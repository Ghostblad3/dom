// The published packages for the downstream runners. `node --run build` builds each package's dist/, and
// installRelease copies what the package publishes (its `files` and package.json) into a
// checkout's node_modules the way a package manager installs a dependency. Every suite then
// loads @ctrl/dom as its users get it, from the built bundles: never our TypeScript sources, which
// Node would strip in every worker and Vite would transform, so their cost would land in the
// published tables (downstream/tanstack-query/HARNESS.md "Startup costs").
//
// Layout, inside the checkout (node_modules is never tracked, and every install starts fresh):
//
//   node_modules/.ctrl-dom/node_modules/@ctrl/dom              copy of packages/dom's `files`
//   node_modules/.ctrl-dom/node_modules/@ctrl/dom-jest-environment   (Jest suites)
//   node_modules/.ctrl-dom/node_modules/<dependency>            symlink to the checkout's own copy
//   node_modules/@ctrl/dom -> ../.ctrl-dom/node_modules/@ctrl/dom
//
// Node and Vite resolve through the symlink to the real path, so the bundles' own imports (react,
// react-dom, vitest, Jest's packages) find the siblings: the checkout's single React, never this
// workspace's.

import { spawnSync } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));

/** Published package name -> its workspace directory. */
const RELEASES = {
  "@ctrl/dom": "packages/dom",
  "@ctrl/dom-jest-environment": "packages/jest-environment",
  "@ctrl/sentry-tests": "packages/sentry-tests",
} as const;
type ReleaseName = keyof typeof RELEASES;

/**
 * `node --run build` (cached by Turborepo), so the installed packages match the working tree. Pass
 * `false` (a runner's `--no-build`) to install the dist/ already built.
 */
export function buildRelease(build: boolean): void {
  if (build) {
    console.log("\n=== node --run build (dist/ for the installed @ctrl/dom) ===");
    const result = spawnSync(process.execPath, ["--run", "build"], { cwd: repo, stdio: "inherit" });
    if (result.status !== 0) throw new Error(`node --run build exited ${result.status ?? result.signal}`);
  }
  for (const dir of Object.values(RELEASES))
    if (!existsSync(join(repo, dir, "dist"))) throw new Error(`${dir}/dist is missing: run node --run build`);
}

/**
 * The directory of `name` as Node would resolve it from `from`, symlinks resolved, or null. With
 * `within`, only node_modules directories inside it count: the checkouts live inside this
 * repository, and Node's lookup would otherwise climb into this workspace's node_modules.
 */
function findPackage(name: string, from: string, within?: string): string | null {
  // resolve.paths() lists the node_modules directories Node would search, in order.
  for (const dir of createRequire(join(from, "noop.js")).resolve.paths(name) ?? []) {
    if (within !== undefined && !dir.startsWith(within + "/")) continue;
    const manifest = join(dir, name, "package.json");
    if (existsSync(manifest)) return realpathSync(dirname(manifest));
  }
  return null;
}

/**
 * `name` as installed somewhere in the dependency tree of `root` (breadth first through each
 * package's own dependencies), or null: finds a package a package manager did not hoist, at the
 * version the checkout's own copy of `root` uses.
 */
function findInTree(name: string, root: string, from: string[], within: string, depth = 5): string | null {
  let level: string[] = [];
  for (const dir of from) {
    const found = findPackage(root, dir, within);
    if (found) {
      level = [found];
      break;
    }
  }
  const seen = new Set(level);
  for (let d = 0; d < depth && level.length > 0; d++) {
    const next: string[] = [];
    for (const pkg of level) {
      const direct = findPackage(name, pkg, within);
      if (direct) return direct;
      const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8"));
      for (const dep of Object.keys(manifest.dependencies ?? {})) {
        const found = findPackage(dep, pkg, within);
        if (found && !seen.has(found)) {
          seen.add(found);
          next.push(found);
        }
      }
    }
    level = next;
  }
  return null;
}

export interface InstalledRelease {
  /** The installed @ctrl/dom, its real path (what resolution records and receipts show). */
  dom: string;
  /** The installed @ctrl/dom-jest-environment, when requested. */
  jestEnvironment?: string;
  /** The installed @ctrl/sentry-tests, when requested. */
  sentryTests?: string;
  /** What each dependency of the installed packages resolves to (name -> real path), for reports. */
  links: Record<string, string>;
}

/**
 * Copies the published packages into `checkout`'s node_modules. Their dependencies and peers are
 * linked to what Node resolves from `from`, in order (the tested package's directory first: in a
 * workspace, the root may have no React of its own). With `jest`, @ctrl/dom-jest-environment's
 * Jest packages come from the checkout's own Jest (next to its `jest-environment-node`, which
 * depends on the same ones), never from this workspace. An optional peer the checkout lacks stays
 * missing, as with a package manager. `sentryTests` also installs @ctrl/sentry-tests (the opt-in
 * Sentry test reporters some runners take).
 */
export function installRelease(
  checkout: string,
  {
    from,
    react = true,
    jest = false,
    sentryTests = false,
  }: { from: string[]; react?: boolean; jest?: boolean; sentryTests?: boolean },
): InstalledRelease {
  const store = join(checkout, "node_modules/.ctrl-dom/node_modules");
  rmSync(dirname(store), { recursive: true, force: true });
  const names: ReleaseName[] = ["@ctrl/dom"];
  if (jest) names.push("@ctrl/dom-jest-environment");
  if (sentryTests) names.push("@ctrl/sentry-tests");
  for (const name of names) {
    const src = join(repo, RELEASES[name]);
    const dst = join(store, name);
    mkdirSync(dst, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
    for (const entry of pkg.files ?? ["dist"]) {
      const from = join(src, entry);
      if (existsSync(from)) cpSync(from, join(dst, entry), { recursive: true, mode: constants.COPYFILE_FICLONE });
    }
    cpSync(join(src, "package.json"), join(dst, "package.json"), { mode: constants.COPYFILE_FICLONE });
  }

  const links: Record<string, string> = {};
  const lookup = [...from];
  if (jest) {
    const jestEnvironmentNode = findInTree("jest-environment-node", "jest", from, checkout);
    if (jestEnvironmentNode === null) throw new Error(`jest-environment-node is not installed in ${checkout}`);
    lookup.push(jestEnvironmentNode);
  }
  for (const name of names) {
    const manifest = JSON.parse(readFileSync(join(store, name, "package.json"), "utf8"));
    const optional = new Set(
      Object.entries(manifest.peerDependenciesMeta ?? {})
        .filter(([, meta]) => (meta as { optional?: boolean }).optional)
        .map(([dep]) => dep),
    );
    const wanted: Array<[string, "dependency" | "peer"]> = [
      ...Object.keys(manifest.dependencies ?? {}).map((dep): [string, "dependency"] => [dep, "dependency"]),
      ...Object.keys(manifest.peerDependencies ?? {}).map((dep): [string, "peer"] => [dep, "peer"]),
    ];
    for (const [dep, kind] of wanted) {
      // Type packages are for editors; nothing loads them at run time.
      if (dep in RELEASES || dep in links || dep.startsWith("@types/")) continue;
      let target: string | null = null;
      for (const dir of lookup) if ((target = findPackage(dep, dir, checkout))) break;
      if (target === null) {
        // @ctrl/dom's own dependencies are bundled into it (nothing imports them), so one the
        // checkout lacks stays missing; Jest's packages the environment imports must be there.
        if ((react && (dep === "react" || dep === "react-dom")) || (kind === "dependency" && name !== "@ctrl/dom"))
          throw new Error(`${name}: ${dep} is not installed in ${checkout} (looked from ${lookup.join(", ")})`);
        if (kind === "peer" && !optional.has(dep))
          console.warn(`warning: ${name} peer ${dep} is not installed in ${checkout}`);
        continue;
      }
      mkdirSync(dirname(join(store, dep)), { recursive: true });
      symlinkSync(target, join(store, dep), "dir");
      links[dep] = target;
    }
  }

  // The names the checkout resolves: node_modules/@ctrl/<name> -> the copies above. A link an
  // earlier install made for a package not installed now would dangle: remove it.
  for (const name of Object.keys(RELEASES) as ReleaseName[]) {
    const link = join(checkout, "node_modules", name);
    if (!names.includes(name) && lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink())
      if (readlinkSync(link).includes(".ctrl-dom")) rmSync(link);
  }
  for (const name of names) {
    const link = join(checkout, "node_modules", name);
    mkdirSync(dirname(link), { recursive: true });
    rmSync(link, { recursive: true, force: true });
    symlinkSync(relative(dirname(link), join(store, name)), link, "dir");
  }
  return {
    dom: realpathSync(join(store, "@ctrl/dom")),
    ...(jest ? { jestEnvironment: realpathSync(join(store, "@ctrl/dom-jest-environment")) } : {}),
    ...(sentryTests ? { sentryTests: realpathSync(join(store, "@ctrl/sentry-tests")) } : {}),
    links,
  };
}

/** One line for a run report: which tree the installed bundles were built from. */
export function describeRelease(): string {
  const git = (args: string[]): string => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout?.trim() ?? "";
  const dirty = git(["status", "--porcelain", "--", "packages", "scripts", "package.json"]) !== "";
  return `@ctrl/dom built from ${git(["rev-parse", "--short", "HEAD"])}${dirty ? " plus uncommitted changes" : ""}`;
}
