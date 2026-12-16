import { appendFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { createRequire } from "node:module";

const env = process.env;
const require = createRequire(import.meta.url);
const ok =
  env.CTRL_DOM_DOWNSTREAM_MODE === "jsdom"
    ? window.navigator.userAgent.includes("jsdom")
    : realpathSync(dirname(require.resolve("@ctrl/dom/package.json"))) === env.CTRL_DOM_DOWNSTREAM_DOM &&
      document instanceof require("@ctrl/dom").Document;
appendFileSync(
  env.CTRL_DOM_DOWNSTREAM_OUT + "/environments.jsonl",
  JSON.stringify({ error: ok ? null : "wrong DOM" }) + "\n",
);
if (!ok) throw new Error("wrong DOM");
