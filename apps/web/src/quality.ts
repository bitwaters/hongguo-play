import {
  median,
  side,
  type Playback,
} from "../../../packages/contracts/index.ts";

// Replacing a playing track tears down the decoder. Only downgrade in place.
// Prewarming and starting the next episode use the latest bandwidth samples.
export class DownshiftMonitor {
  private slow = 0;
  private frames: [number, number][] = [];

  sample(
    { track, tracks }: Pick<Playback, "track" | "tracks">,
    forbidden: ReadonlySet<number>,
    samples: number[],
    buffered: number,
    total: number,
    lost: number,
  ) {
    const speed = median(samples);
    this.slow =
      speed && speed < (track.bitrate || 0) && buffered < 2 ? this.slow + 1 : 0;
    this.frames.push([total, lost]);
    const start = this.frames.length > 10 ? this.frames.shift() : undefined;
    const dropping =
      start &&
      total > start[0] &&
      (lost - start[1]) / (total - start[0]) > 0.05;
    if (this.slow < 3 && !dropping) return;

    const lower = tracks
      .map(side)
      .filter((n) => n < side(track) && !forbidden.has(n));
    return {
      quality: lower.length ? Math.max(...lower) : undefined,
      slow: this.slow >= 3,
    };
  }
}

// A pause, seek or buffer underrun releases the speculative reader, but must
// not grant a second download for the same next episode. A new episode gets
// a new instance. Same-episode reconnects and quality changes share this one.
export class NextEpisodeWarmup {
  private state: "unused" | "active" | "spent" = "unused";

  get active() {
    return this.state === "active";
  }

  begin() {
    if (this.state !== "unused") return false;
    this.state = "active";
    return true;
  }

  release() {
    if (this.active) this.state = "spent";
  }
}
