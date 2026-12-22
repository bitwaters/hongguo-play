import type { Playback, Ability } from "../../../packages/contracts/index.ts";
import { api } from "./data";

export function playerAsset(name: "native" | "player") {
  const version = document.querySelector<HTMLMetaElement>(
    'meta[name="player-version"]',
  )?.content;
  return (
    "/hevc/" +
    (version && /^[a-f0-9]{20}$/.test(version) ? version + "/" : "") +
    name +
    ".mjs"
  );
}
export type Stage =
  | "workerMs"
  | "rangeMs"
  | "indexMs"
  | "decoderMs"
  | "audioMs"
  | "firstDecodedMs"
  | "fifthDecodedMs";
export type Measurement =
  | { type: "stage"; name: Stage }
  | { type: "frame"; pts: number; missed: number }
  | { type: "progress" }
  | { type: "rate"; bps: number };
type Callbacks = {
  status: (label: string) => void;
  fail: (message: string, fault?: { http: number; retry: number }) => void;
  measure: (data: Measurement) => void;
};
export type Deck = {
  video: HTMLVideoElement;
  canvas: HTMLCanvasElement;
  show: () => void;
};
export type Offer = {
  preview: Playback;
  decode: boolean;
  episodeId: string;
  previous: string;
  quality: number;
  ability: Ability;
  at: number;
};

// One cancellable preparation. The active player never receives status,
// playback metrics or history events from a hidden, paused element.
export class Standby {
  ctrl = new AbortController();
  stop?: () => void;
  callbacks?: Callbacks;
  readonly start = performance.now();
  times: Record<string, number> = {};
  until = 0;
  seed?: unknown;
  reason = "unready";
  private picture = false;
  private authorizing = false;
  readonly offer: Offer;
  readonly soft: boolean;
  readonly deck?: Deck;
  constructor(offer: Offer, soft: boolean, deck?: Deck) {
    this.offer = offer;
    this.soft = soft;
    this.deck = deck;
  }
  mark(name: string) {
    this.times[name] ??= Math.round(performance.now() - this.start);
  }
  stage = (name: Stage) => {
    const key = {
      rangeMs: "previewRangeMs",
      indexMs: "previewIndexMs",
      firstDecodedMs: "previewFirstMs",
      fifthDecodedMs: "previewFifthMs",
      audioMs: "previewAudioMs",
      decoderMs: "",
      workerMs: "",
    }[name];
    if (key) this.mark(key);
  };
  dispose() {
    if (this.ctrl.signal.aborted) return;
    this.ctrl.abort();
    this.stop?.();
    this.seed = undefined;
    if (this.deck) {
      const v = this.deck.video;
      v.pause();
      delete v.dataset.standby;
      v.removeAttribute("src");
      v.load();
      v.muted = false;
    }
  }
  private failed = (
    message: string,
    fault?: { http: number; retry: number },
  ) => {
    if (this.ctrl.signal.aborted) return;
    if (this.callbacks) return this.callbacks.fail(message, fault);
    this.reason = "error";
    this.dispose();
  };
  private authorize = async () => {
    const v = this.deck!.video;
    if (
      !this.picture ||
      v.readyState < 3 ||
      !v.buffered.length ||
      v.buffered.start(0) > 0.1 ||
      v.buffered.end(0) < 0.15 ||
      this.ctrl.signal.aborted ||
      this.authorizing
    )
      return;
    this.authorizing = true;
    const { preview, previous, episodeId, quality, ability } = this.offer;
    const sent = performance.now();
    try {
      const grant = await api<{ validMs: number }>(
        "prewarm/" + preview.sessionId + "/authorize",
        "POST",
        { previous, episodeId, quality, ability },
        this.ctrl.signal,
      );
      this.until = sent + grant.validMs;
      this.mark("permitMs");
    } catch {
      this.reason = "rejected";
      this.dispose();
    }
  };
  ready() {
    const v = this.deck?.video;
    if (this.until && this.until <= performance.now() + 350)
      this.reason = "expired";
    return (
      !!v &&
      !this.ctrl.signal.aborted &&
      !v.error &&
      !v.seeking &&
      v.paused &&
      v.currentTime === 0 &&
      v.readyState >= 3 &&
      this.until > performance.now() + 350 &&
      !document.hidden
    );
  }
  async prepare() {
    const source = playerAsset(this.deck && this.soft ? "player" : "native");
    try {
      const mod = await import(/* @vite-ignore */ source);
      const { signal } = this.ctrl;
      if (signal.aborted) return;
      const url = this.offer.preview.path;
      if (!this.deck) {
        this.seed = await mod.preload(url, signal, this.stage);
        return;
      }
      const { video: v, canvas } = this.deck;
      v.dataset.standby = "1";
      v.muted = true;
      v.addEventListener(
        "error",
        () => {
          if (!this.callbacks) this.failed("候播失败");
        },
        { signal },
      );
      v.addEventListener(
        "canplay",
        () => {
          this.mark("previewAudioMs");
          void this.authorize();
        },
        { signal, once: true },
      );
      const painted = () => {
        this.picture = true;
        this.mark("previewPaintMs");
        void this.authorize();
      };
      if (this.soft) {
        this.stop = mod.startSoftwareVideo(
          v,
          canvas,
          false,
          (label: string) => this.callbacks?.status(label),
          this.failed,
          url,
          () => this.failed("不支持软解"),
          (data: Measurement) => {
            if (this.callbacks) return this.callbacks.measure(data);
            if (data.type === "stage" && data.name !== "audioMs")
              this.stage(data.name);
            if (data.type === "frame" && !this.picture) painted();
          },
        );
      } else {
        const cb = v.requestVideoFrameCallback(() => {
          if (!signal.aborted && v.videoWidth) painted();
        });
        signal.addEventListener("abort", () => v.cancelVideoFrameCallback(cb), {
          once: true,
        });
        if (
          !(await mod.attachNative(
            v,
            url,
            signal,
            (e: any) =>
              this.failed(e.message, e.kind === "network" ? e : undefined),
            undefined,
            this.stage,
          ))
        )
          this.failed("不支持原生候播");
      }
    } catch {
      this.failed("候播中断");
    }
  }
}
