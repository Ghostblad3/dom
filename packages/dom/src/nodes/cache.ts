import type { NodeImpl } from "./NodeImpl.ts";

// Independent facts about an element and its ancestors at the current query versions.
export const Q_VISIBLE = 1 << 0;
export const Q_POINTER_AUTO = 1 << 1;
export const Q_CHAIN_CHECKED = 1 << 2;
export const Q_CHAIN_HIDDEN = 1 << 3;

/**
 * Lazily created per-node cache hung on `NodeImpl.cache`. One class with every field
 * declared up front keeps the slot monomorphic. Subsystems add their fields HERE (in the
 * constructor, with a comment naming the owner) instead of attaching ad-hoc properties.
 *
 * Validity: each subsystem stamps its entries with the document version it computed them
 * at (`Document._version`, bumped by every tree/attribute/character-data mutation) and/or
 * the style version (`Document._styleVersion`, bumped by stylesheet changes), and treats a
 * mismatched stamp as a miss. Never hold strong references to other nodes' wrappers here
 * beyond what the DOM tree already holds.
 */
export class NodeCache {
  /** Upper bound on the size of exposed descendant collections, or -1 before first use. */
  declare descendantBound: number;

  // --- @ctrl/dom/aria ---
  /** `Document._version` at which `role` was computed. */
  declare roleVersion: number;
  /** Testing Library's implicit role (aria/src/role.ts implicitRole), "" for none. */
  declare role: string;
  // --- css (computed style) ---
  /** `Document._version` less its benign bumps (css/style-deps.ts) at which `style` was computed. */
  declare styleVersion: number;
  /** `Document._styleVersion` at which `style` was computed. */
  declare styleSheetVersion: number;
  /** Opaque computed-style record owned by src/css. */
  declare style: object | null;
  /** The live `getComputedStyle()` declaration for the element (src/css/computed.ts); never stale. */
  declare computedStyle: object | null;

  // ARIA names, subtree exclusion and inherited CSS defaults depend on both versions.
  // Keep computed styles separate: they can survive benign mutations.
  declare private queryVersion: number;
  declare private queryStyleVersion: number;
  declare queryFlags: number;
  /** A cached accessible name can be empty. Only null is a miss. */
  declare name: string | null;

  constructor() {
    this.descendantBound = -1;
    this.roleVersion = -1;
    this.role = "";
    this.styleVersion = -1;
    this.styleSheetVersion = -1;
    this.style = null;
    this.computedStyle = null;
    this.queryVersion = -1;
    this.queryStyleVersion = -1;
    this.queryFlags = 0;
    this.name = null;
  }

  forQuery(version: number, styleVersion: number): this {
    if (this.queryVersion !== version || this.queryStyleVersion !== styleVersion) {
      this.queryVersion = version;
      this.queryStyleVersion = styleVersion;
      this.queryFlags = 0;
      this.name = null;
    }
    return this;
  }
}

export function nodeCache(impl: NodeImpl): NodeCache {
  let c = impl.cache as NodeCache | null;
  if (c === null) impl.cache = c = new NodeCache();
  return c;
}
