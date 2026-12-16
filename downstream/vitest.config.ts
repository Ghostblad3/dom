// Standalone Vitest project for downstream repros (minimal failures distilled from downstream
// suites such as Base UI). Each repro runs the same scenario on jsdom (the reference) and on the
// built @ctrl/dom. A repro stays after the owning area fixes it, as a regression guard; one that is
// still open on @ctrl/dom is declared with `test.fails` and points at its TRIAGE.md entry, so a clean
// run passes. Run it (after a cached build) with:
//
//   node --run downstream:repros
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "downstream-repros",
    root: import.meta.dirname,
    include: ["*/repros/**/*.test.ts", "lib/*.test.ts"],
    environment: "node",
  },
});
