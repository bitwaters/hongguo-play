import {
  cpSync,
  copyFileSync,
  globSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { build } from "esbuild";
const base = process.env.DIST_DIR || "apps/web/dist";
cpSync("packages/player", base + "/hevc", { recursive: true });
// Independent ESM entry points prevent a serial chain of module requests
// on the path to the first frame. Native playback never imports the decoder.
await build({
  entryPoints: ["player", "worker", "native"].map(
    (entry) => "packages/player/" + entry + ".mjs",
  ),
  bundle: true,
  // The upstream decoder also ships an inactive Node.js entry path.
  define: { process: "undefined", exports: "undefined" },
  external: ["node:fs"],
  target: "es2022",
  format: "esm",
  minify: true,
  outdir: base + "/hevc",
  outExtension: { ".js": ".mjs" },
});
copyFileSync("packages/source/LICENSE", base + "/hevc/LICENSE");
const files = Array.from(globSync("**/*", { cwd: base }))
  .sort()
  .filter((f) => statSync(base + "/" + f).isFile());
const hashes = Object.fromEntries(
  files.map((file) => [
    file,
    createHash("sha256")
      .update(readFileSync(base + "/" + file))
      .digest("hex"),
  ]),
);
writeFileSync(base + "/.assets.json", JSON.stringify(hashes, null, 2) + "\n");
