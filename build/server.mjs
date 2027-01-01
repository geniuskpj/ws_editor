// Server bundle (plan.md §10.4): everything bundled for `bun build --compile`.
// ssh2 is deliberately NOT in the M0 production import graph (spike-only);
// ws optional native deps are external so bundling never fails without them.
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";

await mkdir("dist/server", { recursive: true });
const result = await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/server/index.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "bundle",
  // (M4(1)) ssh2 optional native deps — cpu-features is try/caught at runtime
  // (constants.js) and the sshcrypto.node binding is try/caught (crypto.js);
  // marking them external keeps bundling deterministic while the pure-JS
  // fallbacks serve. plan.md D2: "esbuild plugin stubs optional native deps".
  external: ["node:*", "bufferutil", "utf-8-validate", "cpu-features", "./crypto/build/Release/sshcrypto.node"],
  minify: true,
  sourcemap: false,
  metafile: true,
  legalComments: "eof",
  logLevel: "info",
});
await writeFile("dist/server-meta.json", JSON.stringify(result.metafile, null, 2));
