import {
  cpSync,
  copyFileSync,
  globSync,
  mkdirSync,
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
  define: {
    process: "undefined",
    exports: "undefined",
    __PARALLEL_DECODER__: JSON.stringify(process.env.HG_SERIAL_DECODER !== "1"),
  },
  external: ["node:fs"],
  target: "es2022",
  format: "esm",
  minify: true,
  outdir: base + "/hevc",
  outExtension: { ".js": ".mjs" },
});
copyFileSync("packages/source/LICENSE", base + "/hevc/LICENSE");
// A worker resolves its WASM and module URLs relative to import.meta.url.
// Version the complete set together. Keep unversioned paths for open tabs.
const runtime = [
  "player.mjs",
  "native.mjs",
  "worker.mjs",
  "vendor/hevc-decode.wasm",
];
const digest = createHash("sha256");
for (const name of runtime)
  digest.update(name).update(readFileSync(base + "/hevc/" + name));
const version = digest.digest("hex").slice(0, 20);
const dir = base + "/hevc/" + version;
mkdirSync(dir + "/vendor", { recursive: true });
for (const name of runtime)
  copyFileSync(base + "/hevc/" + name, dir + "/" + name);
const index = base + "/index.html";
writeFileSync(
  index,
  readFileSync(index, "utf8").replace(
    /<head>(?:<meta name="player-version" content="[a-f0-9]+" \/>)?/,
    '<head><meta name="player-version" content="' + version + '" />',
  ),
);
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
