import {
  median,
  side,
  type Playback,
} from "../../../packages/contracts/index.ts";

// Replacing a playing track tears down the decoder. Only downgrade in place.
// Prewarming and starting the next episode use the latest bandwidth samples.
export class DownshiftMonitor {
  private slow = 0;
  private dropping = 0;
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
    if (this.frames.length && total < this.frames.at(-1)![0]) {
      this.frames = [];
      this.dropping = 0;
    }
    this.frames.push([total, lost]);
    const start = this.frames.length > 10 ? this.frames.shift() : undefined;
    const dropping =
      start &&
      total > start[0] &&
      (lost - start[1]) / (total - start[0]) > 0.05;
    // Require three distinct observations, not the same transient drop
    // appearing repeatedly in an overlapping ten-second window.
    const prev = this.frames.at(-2);
    this.dropping =
      prev && total > prev[0] && lost > prev[1] ? this.dropping + 1 : 0;
    if (this.slow < 3 && !(dropping && this.dropping >= 3)) return;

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

// Estimate how many seconds of wall time to leave for the next episode.
// At slow playback rates do not hold speculative work beyond its lease.
export function prewarmDue(
  duration: number,
  position: number,
  rate: number,
  buffered: number,
  bitrate: number,
  samples: number[],
) {
  if (
    !Number.isFinite(duration) ||
    duration <= 0 ||
    position < duration * 0.55 ||
    rate <= 0
  )
    return false;
  const remaining = (duration - position) / rate;
  const speed = median(samples);
  const lead =
    speed && bitrate > 0
      ? Math.max(6, Math.min(22, 6 + (8 * bitrate * rate) / speed))
      : 12;
  return (
    remaining > 0 &&
    remaining <= lead &&
    buffered >= Math.min(duration - position - 0.1, Math.max(2, rate * 2))
  );
}
