# Carbon harness

The runner selects the same `tests/**/*.test.ts` files in both modes. It excludes files with
a Node environment directive because Svelte compiles them for the server. Carbon's separate
async compiler run and older Svelte versions are outside this preset.

Both configurations preserve Carbon's Bun module isolation, Svelte compiler plugin, Vitest
globals, setup files and stock Testing Library. The jsdom run uses Bun's built-in jsdom
environment. The other run sets the environment to Node and preloads `@ctrl/dom/register`
before Carbon's plugins. It sets `CTRL_DOM_TIME_SKIP=0` so Bun's fake timers control the clock.
With time skipping enabled, the initial run had 65 failures, including loading delays and
relative time updates. The Svelte suite has no React peer requirement or `ctrl-dom-full` mode.

A preload checks the active DOM in each file. The runner converts Bun's flat JUnit output to
the shared JSON format after timing, using the checkout's jsdom XML parser. It checks the
file count and probe receipts. Both modes share Carbon's Svelte compilation cache.
