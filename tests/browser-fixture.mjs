// Serve the production build on loopback with deterministic catalogs and a synthetic clip.
import fs from "node:fs";
import { spawnSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { server } from "../apps/api/server.ts";
import { hash } from "../apps/api/common.ts";

const meta = (id) => ({
  id,
  title: "星海纪事第" + id.slice(-2) + "季",
  genre: "comic_series",
  season: Number(id.slice(-2)),
  count: 83,
  status: "完结",
  plays: Number(id),
  intro: "回归测试",
  cover: "",
  hero: "",
  actors: [],
  tags: [id === "10025" ? "奇幻" : "都市"],
});
const episodes = Array.from({ length: 83 }, (_, i) => ({
  index: i + 1,
  id: "ep" + (i + 1),
  title: "样片 " + (i + 1),
  duration: 12000,
  available: true,
}));
const root = fs.mkdtempSync(join(tmpdir(), "hg-ui-"));
const file = join(root, "clip.mp4");
const bench = process.env.HANDOFF_TEST === "1";
const codec = process.env.TEST_CODEC === "hevc" ? "hevc" : "h264";
const source = {
  async list(q) {
    const from = Number(q.cursor || 0);
    return {
      items: Array.from({ length: 24 }, (_, i) =>
        meta(String(10001 + from + i)),
      ),
      next: from < 24 ? 24 : null,
      filters: {
        theme: q.q
          ? []
          : [
              "都市",
              "剧情",
              "古代",
              "反转",
              "重生",
              "穿越",
              "职场",
              "言情",
              "仙侠",
              "家庭",
              "悬疑",
              "奇幻",
            ],
        sort: [],
        status: [],
      },
    };
  },
  async detail(id) {
    return { meta: meta(id), episodes };
  },
  async seasons() {
    return ["10001", "10002"].map(meta);
  },
  async resolve() {
    const rows = [
      {
        track: {
          trackId: "sample",
          codec,
          width: 320,
          height: 480,
          bitrate: 180000,
          bytes: fs.statSync(file).size,
          resourceVersion: "v1",
        },
        url: "",
        cachedOnly: true,
      },
    ];
    if (process.env.HANDOFF_FAULTS)
      rows.push({
        ...rows[0],
        track: { ...rows[0].track, trackId: "lower", width: 160, height: 240 },
      });
    return rows;
  },
};
const { app, store } = server({
  root,
  source,
  webRoot: resolve("apps/web/dist"),
});
try {
  const r = spawnSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x480:rate=24",
      ...(bench
        ? [
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=750:sample_rate=48000",
            "-vf",
            "drawtext=text='%{n}':fontsize=36:fontcolor=white:x=16:y=16",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
          ]
        : []),
      "-t",
      bench ? "5.12" : "12",
      "-c:v",
      ...(codec === "hevc"
        ? [
            "libx265",
            "-x265-params",
            "pools=none:frame-threads=1:log-level=error",
            "-tag:v",
            "hvc1",
          ]
        : ["libx264"]),
      "-g",
      "24",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      ...(bench && codec === "hevc" ? [] : ["-movflags", "+faststart"]),
      file,
    ],
    { stdio: "inherit" },
  );
  if (r.status !== 0) throw r.error || new Error("ffmpeg sample failed");
  for (const ep of episodes.slice(0, 7)) {
    fs.linkSync(
      file,
      join(store.root, hash("10001:" + ep.id + ":sample:v1") + ".mp4"),
    );
  }
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const child = spawn(
    "python3",
    [
      "-B",
      "-u",
      process.env.HANDOFF_FAULTS
        ? "tests/handoff_cancel.py"
        : bench
          ? "tests/handoff_smoke.py"
          : "tests/browser_smoke.py",
      address,
    ],
    { stdio: "inherit" },
  );
  process.exitCode = await new Promise((resolve, reject) =>
    child.once("error", reject).once("exit", (code) => resolve(code ?? 1)),
  );
} finally {
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
}
