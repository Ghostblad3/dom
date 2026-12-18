import { defineConfig } from "vitest/config";
import { ctrlDom } from "../../../src/vitest-environment/plugin.ts";

export default defineConfig({
  plugins: [ctrlDom()],
  test: {
    environment: "node",
    fsModuleCache: true,
    dir: import.meta.dirname,
    include: ["react.fixture.ts"],
  },
});
