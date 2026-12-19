import {
  cpSync,
  copyFileSync,
  globSync,
  readFileSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { createHash } from "node:crypto";
const base = process.env.DIST_DIR || "apps/web/dist";
cpSync("packages/player", base + "/hevc", { recursive: true });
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
