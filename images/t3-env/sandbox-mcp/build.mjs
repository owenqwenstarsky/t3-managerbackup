// Bundles the server and its dependencies into one file, so the image ships
// dist/server.mjs and no node_modules.
import { build } from "esbuild";

await build({
  entryPoints: ["src/server.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: false,
  legalComments: "none",
  // CommonJS dependencies call require() on Node builtins; give the ESM bundle one.
  banner: {
    js: "import { createRequire as __t3mCreateRequire } from 'node:module'; const require = __t3mCreateRequire(import.meta.url);",
  },
  logLevel: "warning",
});
