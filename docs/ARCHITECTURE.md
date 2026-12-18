# Architecture

`ctrl-dom` (`@ctrl/dom`) combines a DOM implementation with the Testing Library stack for testing
React components in Node.js:

```
@ctrl/dom/react               @testing-library/react           render, act, renderHook, cleanup
@ctrl/dom/user-event          @testing-library/user-event      pointer/keyboard simulation
@ctrl/dom/jest-dom            @testing-library/jest-dom        matchers for Vitest/Jest
@ctrl/dom/testing-library     @testing-library/dom             queries, waitFor, fireEvent, prettyDOM
@ctrl/dom/aria                aria-query + dom-accessibility-api  roles, names, states, visibility
@ctrl/dom                     jsdom / happy-dom                nodes, parser, selectors, css, events, window
@ctrl/dom/vitest-environment  Vitest environment + ctrlDom() plugin
@ctrl/dom/register            global window registration for node:test and Bun
@ctrl/dom-jest-environment    Jest environment (separate package)
@ctrl/sentry-tests            Sentry test reporter for Vitest and Jest (separate package)
```

The workspace has three published packages under `packages/`:

- **`packages/dom` (`@ctrl/dom`)**: core DOM plus subpaths (`/aria`, `/testing-library`, `/react`,
  `/user-event`, `/jest-dom`, `/vitest-environment`, `/vitest`, `/register`) under `src/` and a
  checked-in `jest-preset.cjs`.
- **`packages/jest-environment` (`@ctrl/dom-jest-environment`)**: Jest environment, kept separate so
  Vitest users don't pull in Jest dependencies.
- **`packages/sentry-tests` (`@ctrl/sentry-tests`)**: standalone Vitest/Jest Sentry reporter,
  compatible with any DOM.

Upper layers (`aria`, `testing-library`, `react`, `user-event`, `jest-dom`) import
`@ctrl/dom/internal` to walk `NodeImpl` records directly, compute roles with integer tag switches,
and query cached computed styles without going through public DOM getters. At the same time, the
public DOM surface supports stock `@testing-library/*` packages unmodified.

## Packaging

Each package builds directly into its own `dist/` with `tsdown` (sharing `tsdown.base.ts`),
orchestrated and cached by Turborepo (`turbo.json`). Package `exports` point directly at `./dist/...`
so workspace tests, `tests/compat`, and `tests/pack` exercise the real built bundles and declarations.

Vitest cannot resolve custom environment names from scoped packages (`vitest-environment-<name>`
must be unscoped), so `@ctrl/dom/vitest`'s `ctrlDom()` plugin resolves the environment by path and
handles `// @vitest-environment ctrl-dom` docblocks.

Built bundles keep cross-subpath imports external, rewrite `@ctrl/dom/*` self-references (ESM
imports and CommonJS requires) to the relative path of the file `exports` names for that format, and
route `@ctrl/dom` and `@ctrl/dom/internal` through generated bridges that return the active
environment's DOM instance from the test global (`packages/dom/scripts/postbuild.ts`). That keeps
`instanceof` checks and internal state shared across Jest and Vitest VM contexts (falling back to
loading the DOM directly when no environment is active). The same script hands the DOM chunk's
`registerDomNamespace` call a plain object in place of the getter namespace rolldown builds for
`src/index.ts`'s import of itself (one closure per export, compiled in every fresh process).

ARIA, Testing Library and jest-dom matchers each ship one CommonJS implementation.
The build emits small ESM wrappers with static exports so both formats share configuration and
caches within a module registry. React and jest-dom setup files retain native framework imports.
User-event keeps its ESM build to avoid a V8 bailout when switching from clicks to typing.

The shared CommonJS builds export private functions and constants directly. The build
recognizes Rolldown's generated getters for these bindings before minification and leaves
mutable variables and public entry points alone.

DOM, ARIA, Testing Library, user-event and jest-dom matchers each ship one declaration
graph in `.d.cts` files. Their ESM `.d.ts` entry points re-export that graph so TypeScript
sees the same classes and unique symbols through both `import` and `require`. Node16
resolution permits ESM to reference CommonJS declarations. The Jest and Vitest setup
files still import their hosts in each format for module augmentation.

`pnpm test:pack` validates all three packages with `publint --strict` and
`@arethetypeswrong/cli`, then `pnpm deploy`s the `tests/pack` workspace to a temporary directory
outside the repository, so its smoke suite sees only packed files: the README setups (Vitest plugin
and Jest preset, each with `@ctrl/sentry-tests`; Jest under native ESM; `node:test`), checks on
those rewrites in `dist/`, and `tsrs --noEmit --skipLibCheck false`.

All three packages are versioned independently by `release-please` (`.github/workflows/release.yml`,
`release-please-config.json`, `.release-please-manifest.json`): pushes to `main` keep a Release PR
up to date from conventional commits (the `node-workspace` plugin also bumps dependents, peers
included), and merging it tags `<name>@<version>` releases, runs CI, and publishes them via
`pnpm publish -r --provenance` with npm OIDC trusted publishing.

## Why pure TypeScript

React drives the DOM through high-frequency small calls (`createElement`, `setAttribute`,
`appendChild`, property reads) and attaches fibers and props as expando properties on DOM objects.
Crossing a native Node-API boundary adds per-call overhead and string transcoding on every tiny
operation, while V8's JIT and rope/slice strings already outperform native/Wasm UTF-8 parsers on
DOM- and CSS-shaped workloads. Keeping the entire implementation in TypeScript also avoids
per-platform native binaries.

## Node layer (`packages/dom/src/nodes`)

### `NodeImpl`: single hidden class

Every public node wrapper (`HTMLDivElement`, `Text`, `Document`, etc.) owns one `NodeImpl` stored
at `node[$impl]`. All `NodeImpl` fields are initialized in the constructor (`nodes/NodeImpl.ts`) so
every node shares a single V8 hidden class. Walking wrappers directly goes megamorphic across
element subclasses, so all hot algorithms (tree mutation, traversal, selectors, ARIA, CSS,
serialization) operate on `NodeImpl`.

| Field | Meaning |
| --- | --- |
| `node` | Public wrapper |
| `type` | `nodeType` |
| `doc` | Owner `Document` wrapper (a `Document` points to itself) |
| `parent`, `first`, `last`, `prev`, `next` | Doubly linked child pointers |
| `childCount` | Direct child count |
| `flags` | `F_*` bitmask (`constants.ts`: connected, HTML, active hooks, etc.) |
| `tag` | Integer ID for known HTML tags (`tags.ts`), `0` otherwise |
| `name` | Local name / doctype name / PI target / attr local name |
| `metadata` | Unprefixed HTML, SVG, MathML and null namespaces share namespace and prefix pairs. Shadow roots and template contents use this slot for their host link. Read via `ns`, `prefix` and `fragmentHost`. |
| `attrs` | `AttrRecord[]` in attribute order, or `null` |
| `idOrData` | Elements mirror their `id` for the ID index and selectors. Other nodes use `data` for character data, detached attribute values or a doctype's public ID. The inapplicable getter returns `""`. |
| `classes` | Cached split class tokens (`null` when invalidated) |
| `cache` | Per-node `NodeCache` (`nodes/cache.ts`) for ARIA, CSS and live collections, or `null` |

Invariants: never add fields outside the constructor, never change a field's value type, and put
cold type-specific state on the wrapper (e.g. form control state on `HTMLInputElement`).

### Wrappers & memory layout

Internal wrapper fields use registered symbols from `packages/dom/src/keys.ts` (`this[$impl]`,
`this[$listeners]`, `doc[$version]`, etc., re-exported by `@ctrl/dom/internal`) rather than
`_`-prefixed string properties so `Object.keys`, `for...in`, and `JSON.stringify` see no internals.
Prototype hierarchy mirrors the DOM (`EventTarget → Node → Element → HTMLElement → HTML*Element`,
`CharacterData → Text/Comment`, `Document`, `DocumentFragment → ShadowRoot`, `DocumentType`,
`Attr`), with shared mixins installed from `nodes/mixins.ts`.

Per-node allocation rules:

- **Lazy wrapper objects:** rarely used fields (`childNodes`, `children`, `shadowRoot`, `style`,
  `classList`, `dataset`, `attributes`, listener storage) are `declare`d and assigned on first use
  rather than initialized to `null` in constructors.
- **Live child collections:** single edits update the affected suffix of a materialized
  `childNodes` list. A read of `children` caches its elements on the parent. Tree mutations
  update that array for appends and removals at either end, and discard it for other edits.
  Large front removals clear the removed slot and advance an offset. Indexed, named and
  iterator reads use the offset without moving elements. The array compacts after half is
  consumed or when a contiguous internal snapshot is needed. A removed element must be
  released even if the collection is never read again.
- **Live descendant collections:** the first collection on a root counts its descendant
  elements to cover every possible match with prototype index getters. Insertions raise
  that bound on collection roots along the ancestor chain. Removals need no update.
  When the bound exceeds the getter table, recount before growing it. Named collections
  use their existing proxy for uncovered indices, including controls outside a form.
- **DOM row and option positions:** large row/option snapshots check the last-hit index and
  its neighbors first. When nonlocal reads spend several scans' worth of work, build a reverse
  index so a shuffled walk is linear too. The snapshot is the weak key; there is no index to
  maintain on tree edits and an obsolete index cannot keep its members alive.
- **Exact-size small lists:** fragment child lists and the first six attributes use exact-size
  arrays (`new Array(n)`). For larger attribute lists, each copy reserves one additional slot
  until the list reaches 16 entries and switches to `push`. Removing an attribute compacts the
  list in place and lets the next append reuse the vacant slot. `AttrRecord` stores `localName`,
  `value`, and a `rare` slot for namespace/prefix/`Attr` wrapper.
- **Compact event listeners (`events/listeners.ts`):** targets with one event type store the
  listener list head directly; 2–4 types use a small array of pairs; larger targets index a single
  array by process-wide event type ID. Long lists also index callbacks by phase and count
  capture listeners. Dispatch can skip an empty capture pass while keeping the list head
  for bubbling. A single bubble listener needs no index for the same shortcut.
- **React-tracked form controls (`html/forms/control-state.ts`, `window/shared-accessors.ts`):**
  React defines own `value`/`checked` accessors on mounted `<input>`/`<textarea>` elements and a
  dev-mode `key` getter on props. Form control state is consolidated into a single `ControlState`
  object, and `installGlobals` wraps realm `Object.defineProperty` to share one accessor function
  pair across instances so V8 stays out of dictionary mode.

Interface objects are module-level singletons shared across all windows (constructors needing the
current window use `window/current.ts`). Module-level state must never retain a node, document, or
window across test files: caches are weak or attached to the document, and transient pointers are
cleared after each operation. To prevent V8's `Object.create(proto)` map cache from pinning the
first test file's realm onto shared prototypes, `window/isolation.ts` primes those maps from a
permanent realm (`tests/compat/test/leaks` verifies retention).

### Mutation algorithms (`nodes/tree.ts`, `nodes/attributes.ts`, `nodes/CharacterData.ts`)

All tree, attribute, and character-data edits go through these modules, which maintain:

- `F_CONNECTED` across inserted/removed subtrees;
- the document ID index (`Document[$ids]`);
- focus fixup (`Document[$focused]` cleared on disconnect);
- gated optional work: mutation records (`observers/queue.ts`) only when `activeObservers > 0` and
  `Document[$observed]` is set; slot assignment only when `Document[$shadowSeen]` is set; custom
  element hooks only when `Document[$customSeen]` is set (all sticky per document and carried on
  `adopt`);
- flagged element hooks (`F_CONNECT_HOOK`, `F_ATTR_HOOK`, `F_CHILDREN_HOOK`, plus `_cloningSteps`);
- version counters: `Document[$version]++` on every mutation and `Document[$styleVersion]++` on
  stylesheet changes. Computed style caches key off `Document[$version] - Document[$benign]`,
  skipping invalidation for style-irrelevant edits (e.g. non-empty text changes or unreferenced
  `aria-*`/`data-*` attributes; see `css/style-deps.ts`).

Parser and clone paths build detached trees with `appendDetached` / `appendAttributeDetached`
(skipping observers, hooks, and version bumps), invoking `_childrenChangedSteps()` on flagged
elements once parsed.

### Traversal (`nodes/traverse.ts`)

Allocation-free preorder walk: `for (let n = root.first; n !== null; n = nextInTree(n, root))`.

## Subsystem contracts

| Area | Directory | Key entry points |
| --- | --- | --- |
| HTML parser | `dom/src/parser` | `parseFragment(html, contextImpl)`, `parseDocument(html, doc)` |
| Serializer | `dom/src/serializer` | `serializeChildren(impl)`, `serializeNode(impl)` |
| Selectors | `dom/src/selectors` | `querySelector`, `querySelectorAll`, `matches`, `closest`, compiled matcher API for CSS |
| CSS | `dom/src/css` | `CSSStyleDeclaration`, `getComputedStyle`, and `css/internal.ts` fast reads (`computedValue`, `isDisplayNone`, `isVisibilityHidden`, `pointerEventsNone`, `hasAuthorStyles`) |
| Events | `dom/src/events` | `EventTarget`, `Event` subclasses, `dispatch(target, event)`, `_getTheParent` hook |
| HTML elements | `dom/src/html` | Element classes, `registry.ts` (`setElementClassLookup`), forms, focus (`Document[$focused]`), constraint validation |
| Window | `dom/src/window` | `createWindow(options)`, `Window`, timers/virtual clock, `location`, `installGlobals`/`uninstallGlobals` |
| Observers | `dom/src/observers` | `MutationObserver` (`queue.ts`), `ResizeObserver` (`layout: "lite"` or no-op), `IntersectionObserver` stub |
| Collections | `dom/src/collections` | `NodeList`, `HTMLCollection`, `DOMTokenList`, `NamedNodeMap`, `DOMStringMap` |
| ARIA | `dom/src/aria` | `getRole`, `getImplicitRole`, `computeAccessibleName`, `computeAccessibleDescription`, `isInaccessible`, `isSubtreeInaccessible`, `getRoles`, ARIA state helpers |
| Testing Library | `dom/src/testing-library` | `@testing-library/dom` implementation |

## Performance invariants

1. **No per-call allocation on hot reads** (attribute lookups, tree traversal, selector matching).
2. **Lazy wrapper state:** create `childNodes`, `classList`, `dataset`, `style`, `attributes`,
   `Attr` nodes, computed styles, and live collections only on first use.
3. **Zero overhead when unused:** mutation observers, ranges, custom elements, and stylesheets pay
   nothing until active in a document.
4. **Version-stamped caches:** invalidate via `Document[$version]` / `Document[$styleVersion]`,
   never by walking trees.
5. **Fast startup:** keep bundled `@ctrl/dom` import and `createWindow()` minimal (worker startup
   profiling is documented in `bench/README.md`).
6. **No `Proxy` on hot paths** (especially indexed collection access).

`querySelectorAll` can evaluate `subject:has(witness)` in one pass when both compounds use only
element-local tests (type, namespace, ID, class and attributes). A forward walk finds the
outermost subjects. Inside each disjoint subject subtree, a reverse walk passes a witness
match from child to parent, then reverses that segment of the results to restore tree order.
This avoids rescanning nested subtrees without adding an index or per-node state and skips
witness tests outside subject subtrees. First-match lookups, queries using the document's type
index, and other relational selectors keep their regular forward matcher.

## Memory lifecycle

Verified by `tests/compat/test/leaks`:

- `window.close()` (called on environment teardown) makes the window, its documents, nodes,
  observers, ranges, child iframes, and custom element definitions collectable, and
  `uninstallGlobals()` restores host globals.
- Removing or adopting a subtree drops `Document[$derived]` caches (`nodes/derived.ts`: selector
  results, live collection snapshots, form control lists) so detached subtrees are collectable.

Intentionally retained:

- the active current window (`window/current.ts`) until closed or replaced;
- open-window state (custom element registry, storage, history);
- up to 8 empty detached `render()` containers per document (`packages/dom/src/react/pure.ts`), held
  weakly by the document;
- active host timers until they fire, are cleared, or the window closes;
- bounded process-wide string/parser caches (compiled selectors, inline style blocks, normalized
  CSS values, media query lists, `pattern` regexps, tag/attribute names) and singleton interface
  objects;
- original host globals captured by `installGlobals`.

The HTML parser reuses a tree builder and its DOM sink. It clears the used references
in `finally` and drops the pair after a parse that used more than 16,384 handles. A nested
parse gets its own pair. Formatting entries hold the attributes needed for reconstruction and
can be reused as soon as they leave the active list. For SVG and MathML the builder
adjusts the current token's attribute names and replaces the HTML attribute IDs with
namespace codes before the sink consumes it.

The selector engine also keeps one reusable parser with room for up to 4,096 tokens and
512 syntax tree nodes. `SelectorParser.withList` clears source references after each synchronous
use and discards larger buffers. Cached selectors own their argument arrays and release sibling
references after matching. Call `parseSelectorList` for a tree that survives the next parse.

Style rules compiled together can share immutable class and predicate tests. Batches of
32–511 rules use 128 slots for class tests. Larger batches use 1,024 slots. The ancestor
filter's hash picks a slot and the exact class name decides whether to reuse it. Replacing
a slot leaves previously compiled rules intact. Predicate tests are keyed by function identity
and checked for volatility. Both lookup tables go away when the batch finishes. Each query
keeps its own sibling positions.

`querySelectorAll` copies matches into a fresh static `NodeList`. After a version change
the same root and query can refill their private buffer. A nested query during the copy
gets a separate buffer if it needs to recompute the matches. Removing a subtree drops
the document's derived caches, including these buffers.

Testing Library records raw strings and nodes during the normal walk for repeated
text, label, `data-testid`, placeholder and alt queries. Each query and root has one
entry in the document's derived cache. Its first lookup stores just the version.
The next walk fills the buffer and publishes its values only after it finishes.
Combined labels, `aria-labelledby` and button-like input values stay live because
they can combine strings or read user getters.

Exact string queries with default normalization lazily index large buffers after
repeated reads. The index maps normalized strings to buffer positions, preserving
query order (including native labels before `aria-label`). A refill compares
the new strings with the prior buffer and updates up to four changed positions.
More changes or a different length discard the index. Frequent exact reads
can justify rebuilding it on the next lookup. Fuzzy and non-default normalization
still scan raw strings. Custom matchers and normalizers walk the live tree.

Role queries can check a single text node before testing visibility. For buttons
with icons, the accessible-name algorithm checks its cache before walking the
subtree. On a miss, it can combine text nodes and plain visible spans alongside
decorative SVGs and comments. Non-inline elements separate adjacent text, even
when the element is a silent icon. Associated labels and richer content use the full algorithm.

## Spec deviations

Intentional differences from browser specs and jsdom are documented in
[docs/deviations.md](deviations.md).
