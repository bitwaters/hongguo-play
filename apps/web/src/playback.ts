import { negativeHEVC } from "./probe";
import { DownshiftMonitor, NextEpisodeWarmup, prewarmDue } from "./quality.ts";
import { ref, shallowRef, computed } from "vue";
import type { Ref } from "vue";
import type {
  Ability,
  Details,
  Episode,
  Playback,
} from "../../../packages/contracts/index.ts";
import { side } from "../../../packages/contracts/index.ts";
import { api, ApiError, claim, library, prefs, save, type Owner } from "./data";

import {
  Standby,
  playerAsset,
  type Offer,
  type Stage,
  type Measurement,
  type Deck,
} from "./standby";
export function capabilities(v: HTMLVideoElement, samples: number[]): Ability {
  const can = (codec: string) =>
    !!v.canPlayType('video/mp4; codecs="' + codec + '"');
  const simd =
    typeof WebAssembly !== "undefined" &&
    WebAssembly.validate(
      new Uint8Array([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10,
        1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
      ]),
    );
  return {
    h264: can("avc1.64001f,mp4a.40.2"),
    hevc: can("hvc1.1.6.L93.B0,mp4a.40.2"),
    soft: !!(
      simd &&
      window.Worker &&
      (typeof window.VideoFrame === "function" ||
        (typeof window.ImageBitmap === "function" &&
          typeof window.OffscreenCanvas?.prototype.transferToImageBitmap ===
            "function")) &&
      window.MediaSource &&
      MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')
    ),
    samples,
  };
}
type Software = (
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  resume: boolean,
  status: (v: string) => void,
  fail: (e: string, fault?: { http: number; retry: number }) => void,
  url: string,
  native: () => void,
  measure: (data: Measurement) => void,
  seed?: unknown,
) => () => void;

export function engine(
  video: Ref<HTMLVideoElement | undefined>,
  canvas: Ref<HTMLCanvasElement | undefined>,
  next: (e: Episode) => void,
  seasonEnd?: () => void,
  spare?: () => Deck | undefined,
) {
  const status = ref("正在准备本集"),
    failure = ref(""),
    mode = ref(""),
    playing = ref(false),
    seconds = ref(0),
    duration = ref(0),
    buffer = ref(0),
    frame = ref(false);
  const session = shallowRef<Playback>(),
    active = shallowRef<Episode>(),
    presented = ref(0),
    requestedPath = ref("");
  const samples: number[] = [];
  const settings = computed(() => library.value.prefs);
  let current: Details,
    token: Owner | undefined,
    order = 0,
    lastValid = 0,
    selected = 0,
    live = false,
    retries = 0,
    replayed = false,
    rebuilt = false,
    hasPlayed = false,
    seekTarget = 0,
    wants = true;
  let locating = false,
    seekSerial = 0;
  let offer: Offer | undefined, standby: Standby | undefined;
  let transition = "",
    handoff = "",
    acknowledgment: Promise<Playback> | undefined;
  let warm = "",
    warmFor = "",
    nextWarm = new NextEpisodeWarmup(),
    warmRev = 0;
  let task = new AbortController(),
    media = new AbortController(),
    stopSoftware: (() => void) | undefined;
  let heartbeat = 0,
    watchdog = 0,
    writing = 0,
    rev = 0,
    intentAt = 0,
    clickAt: number | undefined,
    stages: Partial<Record<Stage | "sessionMs" | "requestMs", number>> = {},
    preparing = false,
    lastMove = 0,
    lastPage = 0,
    stalled = false,
    recovering = false,
    wasSoft = false,
    chosen = 0;
  let displayed = 0,
    missed = 0,
    monitor = new DownshiftMonitor(),
    lock = 0,
    frameCallback = 0,
    priorSide = 0;
  let intent = "",
    waitStart = 0;
  const freshReport = () => ({
    started: false,
    first: false,
    retries: 0,
    stalls: 0,
    stallMs: 0,
    network: 0,
    decode: 0,
  });
  let report = freshReport();
  function finishWait() {
    if (!waitStart) return;
    const ms = Math.round(performance.now() - waitStart);
    waitStart = 0;
    if (ms >= 250) {
      report.stalls++;
      report.stallMs += ms;
    }
  }
  function sendReport(state: "sample" | "exit" | "fail" | "ended") {
    if (!intent) return;
    if (state !== "sample") finishWait();
    void api("experience", "POST", { intent, state, ...report }).catch(
      () => {},
    );
    if (state !== "sample") intent = "";
  }
  function beginIntent(at?: number) {
    sendReport("exit");
    clickAt = at;
    report = freshReport();
    waitStart = 0;
    intent = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");
  }
  const forbidden = new Set<number>();
  const activePath = (s: Playback) => "playbacks/" + s.sessionId;
  const url = () => (session.value ? activePath(session.value) : "");
  // Released sessions remain queryable for one minute after their lease ends.
  // Only a previously issued lease, expiry and restored access can prove this case.
  const accessLost = (e: unknown) =>
    e instanceof ApiError && (e.status === 401 || e.status === 403);
  const authMessage = "访问已失效，请重新验证";
  const pastRetention = (p: Playback) =>
    Date.now() >= Date.parse(p.expiresAt) + 60_000;
  // A failed status request does not prove the media or decoder has failed.
  async function inspectSession(p: Playback, signal: AbortSignal) {
    const limit = new AbortController();
    const cancel = () => limit.abort();
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(cancel, 5000);
    try {
      return await api<Playback>(activePath(p), "GET", undefined, limit.signal);
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.status === 404 &&
        e.code === "NOT_FOUND" &&
        pastRetention(p) &&
        !limit.signal.aborted
      ) {
        const verified = await api<{ instance: string }>(
          "instance",
          "GET",
          undefined,
          limit.signal,
        );
        if (verified.instance && !limit.signal.aborted) {
          return { ...p, state: "expired" as const, awaitingBytes: false };
        }
      }
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
  }
  const drop = (path: string) => {
    if (path) void api(path, "DELETE").catch(() => {});
  };
  const wait = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      const id = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(id);
          resolve();
        },
        { once: true },
      );
    });
  const adjacent = (offset: number) =>
    current?.episodes.find(
      (e) => e.index === active.value!.index + offset && e.available,
    );
  function write(ended = false) {
    if (
      !token ||
      !frame.value ||
      !hasPlayed ||
      !active.value ||
      !duration.value
    )
      return;
    void save(
      current,
      active.value,
      token,
      lastValid * 1000,
      duration.value * 1000,
      ended || !!video.value?.ended,
    );
  }
  function discard() {
    standby?.dispose();
    standby = offer = undefined;
  }
  function unWarm() {
    discard();
    warmRev++;
    if (warm) drop("prewarm/" + warm);
    warm = warmFor = "";
    nextWarm.release();
  }
  async function prefetch() {
    if (current?.meta.partial || current?.meta.staleAt) return;
    const ep = adjacent(1),
      v = video.value,
      pb = session.value;
    const allowed =
      v &&
      ep &&
      pb &&
      frame.value &&
      playing.value &&
      !stalled &&
      !recovering &&
      wants &&
      settings.value.auto &&
      !v.paused &&
      !v.seeking &&
      !document.hidden &&
      !(navigator as any).connection?.saveData;
    if (!allowed) {
      if (nextWarm.active) unWarm();
      return;
    }
    if (
      offer &&
      !standby &&
      offer.previous === pb.sessionId &&
      v.readyState >= 3 &&
      (v.duration - v.currentTime) / v.playbackRate <= 4 &&
      buffer.value - v.currentTime >=
        Math.min(1.5, v.duration - v.currentTime - 0.1)
    ) {
      const soft =
        offer.preview.track.codec === "hevc" &&
        (wasSoft || !offer.ability.hevc) &&
        offer.ability.soft;
      const native =
        offer.preview.track.codec === "h264" &&
        !!window.MediaSource &&
        typeof v.requestVideoFrameCallback === "function";
      if ((!soft && !native) || (v as any).webkitDisplayingFullscreen) return;
      const q = v.getVideoPlaybackQuality?.();
      const lost = wasSoft ? missed : q?.droppedVideoFrames || 0;
      const total = wasSoft ? displayed + missed : q?.totalVideoFrames || 0;
      const decode =
        offer.decode &&
        (navigator.hardwareConcurrency || 4) >= 4 &&
        ((navigator as any).deviceMemory || 4) >= 4 &&
        (total < 30 || lost / total < 0.1);
      standby = new Standby(offer, soft, decode ? spare?.() : undefined);
      void standby.prepare();
    }
    // The lead window decides when to start, not when to revoke. At the
    // last timeupdate currentTime can already equal duration before ended.
    if (
      nextWarm.active ||
      v.readyState < 3 ||
      !prewarmDue(
        v.duration,
        v.currentTime,
        v.playbackRate,
        buffer.value - v.currentTime,
        pb.track.bitrate || 0,
        samples,
      ) ||
      !nextWarm.begin()
    )
      return;
    const key = ++warmRev;
    try {
      const ability = capabilities(v, [...samples]);
      const quality = settings.value.quality;
      const r = await api<{
        id?: string;
        preview?: Playback;
        decode?: boolean;
      }>("prewarm", "POST", {
        preview: true,
        sessionId: pb.sessionId,
        episodeId: ep.id,
        quality,
        ability,
      });
      if (!r.id) return;
      if (
        key !== warmRev ||
        !live ||
        session.value !== pb ||
        !settings.value.auto ||
        document.hidden
      )
        return drop("prewarm/" + r.id);
      warm = r.id;
      warmFor = ep.id;
      if (r.preview && r.preview.sessionId === r.id) {
        offer = {
          preview: r.preview,
          decode: !!r.decode,
          previous: pb.sessionId,
          episodeId: ep.id,
          quality,
          ability,
          at: performance.now(),
        };
        void prefetch();
      }
    } catch {
      /* optional warm-up never interrupts the current session */
    }
  }
  function clearMedia() {
    finishWait();
    const v = video.value;
    media.abort();
    stopSoftware?.();
    stopSoftware = undefined;
    if (v) {
      if (frameCallback && v.cancelVideoFrameCallback)
        v.cancelVideoFrameCallback(frameCallback);
      frameCallback = 0;
      v.pause();
      delete v.dataset.standby;
      v.muted = false;
      v.removeAttribute("src");
      v.load();
    }
    frame.value = false;
    playing.value = false;
  }
  function stop() {
    if (!live) return;
    sendReport("exit");
    write();
    order++;
    live = false;
    task.abort();
    clearInterval(writing);
    clearInterval(heartbeat);
    clearInterval(watchdog);
    unWarm();
    clearMedia();
    drop(url());
    session.value = undefined;
    active.value = undefined;
    token = undefined;
  }
  function fail(message: string) {
    sendReport("fail");
    failure.value = message;
    status.value = "";
    write();
    wants = false;
    clearMedia();
    unWarm();
    drop(url());
    session.value = undefined;
  }
  function handleFrame() {
    const v = video.value!;
    if (!v.seeking) locating = false;
    if (!frame.value) {
      frame.value = true;
      if (!wasSoft) v.volume = settings.value.volume;
      lastMove = performance.now();
      priorSide = 0;
      // Retry a proven track within this episode without changing preferences.
      selected = chosen;
      presented.value = chosen;
      mode.value = requestedPath.value;
      const firstPresentation = !report.started;
      if (firstPresentation) {
        report.started = true;
        report.first = report.retries === 0;
      }
      const current = url();
      if (current) {
        const at = intentAt,
          gate = acknowledgment;
        const body = {
          transition,
          handoff,
          ms: Math.round(lastMove - intentAt),
          ...stages,
          ...(clickAt !== undefined &&
            firstPresentation && {
              clickMs: Math.round(lastMove - clickAt),
              beforeMs: Math.round(intentAt - clickAt),
            }),
          recovered: !report.first,
          path: wasSoft ? "hevc.js" : "native",
        };
        const post = (visibleMs?: number, ackMs?: number) =>
          api(current + "/measurement", "POST", {
            ...body,
            visibleMs,
            ackMs,
          }).catch(() => {});
        if (!gate) void post();
        else {
          const rendered = new Promise<number>((resolve) =>
            requestAnimationFrame(() =>
              resolve(Math.round(performance.now() - at)),
            ),
          );
          void gate.then(
            () => {
              const ackMs = Math.round(performance.now() - at);
              return rendered.then((ms) => post(ms, ackMs));
            },
            () => {},
          );
        }
      }
    }
    if (!v.paused && !v.seeking) {
      status.value = "";
      playing.value = true;
      preparing = false;
    }
  }
  function selectPath(
    p: Playback,
    soft: boolean,
    prepared?: Standby,
    seed?: unknown,
    muted = false,
  ) {
    if (!prepared) clearMedia();
    const id = order,
      v = video.value!,
      ctrl = (media = prepared?.ctrl ?? new AbortController()),
      opts = { signal: ctrl.signal };
    wasSoft = soft;
    const valid = () => live && id === order && !ctrl.signal.aborted;
    requestedPath.value = soft ? "HEVC 软解" : "原生播放";
    v.playbackRate = settings.value.speed;
    v.volume = settings.value.volume;
    stalled = false;
    lastMove = performance.now();
    lastPage = 0;
    lastValid = seekTarget;
    const event = (name: string, fn: () => void) =>
      v.addEventListener(name, fn, opts);
    event("loadedmetadata", () => {
      // A browser can accept the container but expose only its audio track.
      // Silence that track while checking for actual native video.
      if (!soft && !v.videoWidth && !frame.value) v.volume = 0;
      duration.value = Number.isFinite(v.duration) ? v.duration : 0;
      v.playbackRate = settings.value.speed;
      if (seekTarget > 0 && seekTarget < v.duration - 0.05)
        v.currentTime = seekTarget;
    });
    event("durationchange", () => {
      if (Number.isFinite(v.duration)) duration.value = v.duration;
    });
    event("timeupdate", () => {
      if (
        !soft &&
        !frame.value &&
        !v.videoWidth &&
        !v.paused &&
        !v.seeking &&
        v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
        v.currentTime > lastValid + 0.05
      ) {
        void recover(true);
        return;
      }
      if (
        !soft &&
        !v.requestVideoFrameCallback &&
        v.videoWidth &&
        v.readyState >= 2
      )
        handleFrame();
      if (!v.seeking && !locating && frame.value) {
        if (v.currentTime > lastValid && !v.paused) {
          hasPlayed = true;
          lastMove = performance.now();
        }
        seconds.value = lastValid = v.currentTime;
      }
      for (let i = 0; i < v.buffered.length; i++)
        if (
          v.buffered.start(i) <= v.currentTime + 0.1 &&
          v.buffered.end(i) >= v.currentTime
        )
          buffer.value = v.buffered.end(i);
      if (!v.ended && !v.seeking && !acknowledgment) void prefetch();
    });
    event("pause", () => {
      finishWait();
      playing.value = false;
      write();
      if (!v.ended) unWarm();
    });
    event("playing", () => {
      if (waitStart) {
        finishWait();
        sendReport("sample");
      }
      playing.value = true;
      preparing = false;
      stalled = false;
      lastMove = performance.now();
      if (frame.value) status.value = "";
    });
    event("waiting", () => {
      if (
        !waitStart &&
        frame.value &&
        !v.paused &&
        !v.seeking &&
        !locating &&
        !document.hidden &&
        wants
      )
        waitStart = performance.now();
      stalled = true;
      if (frame.value) status.value = "正在缓冲";
      if (!v.ended) unWarm();
    });
    event("seeking", () => {
      finishWait();
      // Media keys and browser controls can bypass the page's seek handler.
      // Preserve their pending target across an offline reconnect as well.
      if (frame.value && !locating && Number.isFinite(v.currentTime)) {
        locating = true;
        seekSerial++;
        seekTarget = seconds.value = v.currentTime;
      }
      lastMove = performance.now();
      status.value = "正在定位画面";
      unWarm();
      monitor = new DownshiftMonitor();
    });
    event("seeked", () => {
      if (!soft) {
        status.value = "";
        locating = false;
      }
      lastMove = performance.now();
    });
    event("ended", () => {
      sendReport("ended");
      playing.value = false;
      wants = false;
      lastValid = v.currentTime;
      write(true);
      const ep = adjacent(1);
      if (
        ep &&
        settings.value.auto &&
        !current?.meta.partial &&
        !current?.meta.staleAt
      )
        next(ep);
      else {
        if (!ep && settings.value.auto) seasonEnd?.();
        status.value = "";
        unWarm();
      }
    });
    event("error", () => {
      if (valid()) void recover(!soft && [3, 4].includes(v.error?.code || 0));
    });
    const callbacks = {
      status: (label: string) => {
        if (!valid()) return;
        if (label.includes("点击") || label.includes("播放按钮")) {
          wants = false;
          label = "点击继续播放";
        }
        status.value = label;
      },
      fail: (message: string, network?: { http: number; retry: number }) => {
        if (valid())
          void recover(
            false,
            message,
            network &&
              new ApiError(network.http, message, "MEDIA", network.retry),
          );
      },
      measure: (data: Measurement) => {
        if (!valid()) return;
        if (data.type === "stage") {
          stages[data.name] ??= Math.round(performance.now() - intentAt);
          return;
        }
        if (data.type === "frame") {
          displayed++;
          missed += data.missed;
          handleFrame();
        } else {
          lastPage = performance.now();
          if (data.type === "progress") return;
          samples.push(data.bps);
          if (samples.length > 3) samples.shift();
        }
      },
    };
    if (prepared) {
      prepared.callbacks = callbacks;
      stopSoftware = prepared.stop;
      duration.value = v.duration;
      buffer.value = v.buffered.end(0);
      v.muted = muted;
      status.value = "";
      playing.value = true;
      handleFrame();
      void v.play().catch((err) => {
        if (!valid() || err.name === "AbortError") return;
        playing.value = false;
        if (err.name === "NotAllowedError") {
          status.value = "点击继续播放";
          wants = false;
        } else void recover(!soft);
      });
      return;
    }
    if (!soft) {
      if (typeof v.requestVideoFrameCallback === "function")
        frameCallback = v.requestVideoFrameCallback(() => {
          if (valid() && v.videoWidth) handleFrame();
        });
      const playNative = (attached = false) => {
        if (!valid()) return;
        if (!attached) v.src = p.path;
        if (wants)
          void v.play().catch((e) => {
            if (!valid() || e.name === "AbortError") return;
            if (e.name === "NotAllowedError") {
              status.value = "点击继续播放";
              wants = false;
              return;
            }
            void recover(true);
          });
      };
      if (
        p.track.codec === "h264" &&
        window.MediaSource?.isTypeSupported?.(
          'video/mp4; codecs="avc1.64001f"',
        ) &&
        MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')
      ) {
        const source = playerAsset("native");
        const onNativeError = (error: {
          kind?: string;
          http?: number;
          message: string;
          retry?: number;
        }) => {
          if (!valid()) return;
          if (error.kind === "network")
            void recover(
              false,
              error.message,
              new ApiError(
                error.http || 502,
                error.message,
                "MEDIA",
                error.retry || 0,
              ),
            );
          else void recover(true, "原生分段播放失败，请重试");
        };
        import(/* @vite-ignore */ source)
          .then(
            (mod) => {
              if (!valid()) return;
              return mod
                .attachNative(
                  v,
                  p.path,
                  ctrl.signal,
                  onNativeError,
                  seed,
                  (name: Stage) => callbacks.measure({ type: "stage", name }),
                )
                .then(playNative, onNativeError);
            },
            () => playNative(),
          )
          .catch(onNativeError);
      } else playNative();
      return;
    }
    const source = playerAsset("player");
    import(/* @vite-ignore */ source)
      .then((mod) => {
        if (!valid()) return;
        stopSoftware = (mod.startSoftwareVideo as Software)(
          v,
          canvas.value!,
          wants,
          callbacks.status,
          callbacks.fail,
          p.path,
          () => fail("当前片源不支持软解"),
          callbacks.measure,
          seed,
        );
      })
      .catch(() => {
        if (valid()) fail("HEVC 解码模块加载失败，请重试");
      });
  }
  async function recover(decode = false, detail = "", transport?: ApiError) {
    // While POST /playbacks is pending, session still identifies the previous
    // episode for atomic replacement. Its discarded media cannot have stalled.
    if (
      !live ||
      media.signal.aborted ||
      recovering ||
      failure.value ||
      !session.value
    )
      return;
    const p = session.value,
      id = order,
      signal = task.signal;
    const nativeSilent =
      !wasSoft && video.value!.currentTime > 0 && !frame.value;
    if (accessLost(transport)) {
      fail(authMessage);
      return;
    }
    const atSeek = seekSerial,
      beforeMove = lastMove,
      abnormal = !!(nativeSilent || decode || transport || detail);
    recovering = true;
    // Only a recovery after a real first frame starts a new timing window.
    // Startup retries and decoder fallback still belong to the first click.
    if (frame.value) intentAt = performance.now();
    write();
    if (abnormal) video.value!.pause();
    if (!locating) seekTarget = lastValid || seekTarget;
    let retry: ApiError | undefined;
    try {
      let state = await inspectSession(p, signal);
      if (id !== order || state.sessionId !== p.sessionId) return;
      for (
        let i = 0;
        (state.state === "preparing" || (state.awaitingBytes && !abnormal)) &&
        i < 3 &&
        !signal.aborted;
        i++
      ) {
        if (seekSerial !== atSeek || (lastMove !== beforeMove && !abnormal))
          return;
        status.value =
          state.delivery === "full" ? "需整集准备" : "正在准备本集";
        await wait(state.lastError?.retryAfterMs || 2000, signal);
        state = await inspectSession(p, signal);
      }
      if (
        id !== order ||
        seekSerial !== atSeek ||
        (lastMove !== beforeMove && !abnormal)
      )
        return;
      // A transfer may have retried in the same job before reporting failure.
      retries = Math.max(retries, state.retryCount ?? 0);
      if (state.state === "preparing" || (state.awaitingBytes && !abnormal)) {
        preparing = true;
        status.value = "仍在准备，可手动重试";
        lastMove = Infinity;
        return;
      }
      if (state.state === "closed") return;
      if (
        state.state === "expired" ||
        state.resourceVersion !== p.resourceVersion
      )
        retry = new ApiError(410, "播放会话已过期", "EXPIRED");
      else if (state.lastError && state.lastError.revision > rev) {
        const e = state.lastError;
        rev = e.revision;
        retry = new ApiError(
          e.httpStatus || 502,
          e.reason,
          e.errorCode,
          Math.max(transport?.retry || 0, e.retryAfterMs || 0),
        );
      } else if (
        state.state === "ready" &&
        frame.value &&
        !replayed &&
        wants &&
        !decode &&
        !nativeSilent &&
        !state.awaitingBytes &&
        !state.lastError &&
        !transport?.retry &&
        (!transport || [0, 500, 502, 503, 504].includes(transport.status)) &&
        (transport || stalled || !!video.value?.error) &&
        navigator.onLine
      ) {
        // This lease still points at the verified representation. Re-open the
        // same Range endpoint once, keeping both quality and the pending seek.
        replayed = true;
        status.value = "正在从中断位置恢复";
        selectPath(state, wasSoft);
        return;
      } else if (transport) retry = transport;
      else if (
        !abnormal &&
        wasSoft &&
        state.state === "ready" &&
        lastPage > beforeMove &&
        performance.now() - lastPage < 5000
      ) {
        // Keep the decoder's pages while the worker is still receiving bytes.
        // A status check by itself cannot extend the watchdog.
        lastMove = lastPage;
        status.value = frame.value ? "正在缓冲" : "正在准备本集";
        return;
      } else if (
        state.state === "ready" &&
        (decode || nativeSilent) &&
        !wasSoft &&
        p.track.codec === "hevc" &&
        capabilities(video.value!, samples).soft
      ) {
        report.retries++;
        selectPath(p, true);
        return;
      } else if (detail || decode || nativeSilent) {
        if (priorSide && priorSide !== chosen) {
          forbidden.add(chosen);
          selected = priorSide;
          priorSide = 0;
          void connect();
          return;
        }
        fail(
          detail ||
            (nativeSilent
              ? "当前浏览器只能播放音频，无法显示画面，请更换画质或浏览器"
              : "当前轨道无法解码"),
        );
        return;
      } else retry = new ApiError(502, "播放中断", "INTERRUPTED");
    } catch (e) {
      if (
        signal.aborted ||
        id !== order ||
        atSeek !== seekSerial ||
        (!abnormal && lastMove !== beforeMove)
      )
        return;
      if (e instanceof ApiError && e.status === 404) {
        const instance = await api<{ instance: string }>("instance").catch(
          () => null,
        );
        if (signal.aborted) return;
        retry =
          instance && instance.instance !== p.instance
            ? new ApiError(410, "服务已重启", "RESTART")
            : e;
      } else if (accessLost(e)) {
        fail(authMessage);
        return;
      } else if (
        transport &&
        (transport.retry ||
          transport.status === 429 ||
          (transport.status >= 400 && transport.status < 500))
      ) {
        retry = transport;
      } else if (e instanceof ApiError && (e.retry || e.status === 429)) {
        retry = e;
      } else if (
        !navigator.onLine ||
        e instanceof TypeError ||
        (e instanceof DOMException && e.name === "AbortError") ||
        (e instanceof ApiError && e.status >= 500)
      ) {
        retry = new ApiError(503, "网络中断", "NETWORK");
      } else if (transport) {
        retry = transport;
      } else {
        fail("无法确认播放状态，请手动重试");
        return;
      }
    } finally {
      if (id === order) recovering = false;
    }
    if (retry && id === order && atSeek === seekSerial) await again(retry);
  }
  async function again(e: ApiError) {
    if (!live || recovering) return;
    // The source has already exhausted its recovery paths. Neither a quality
    // switch nor a playback reconnect can produce data during this cooldown.
    if (
      (e.retry > 0 && ["SOURCE_EMPTY", "SOURCE_COOLDOWN"].includes(e.code)) ||
      e.retry > 2_147_483_647
    ) {
      fail(e.message + "，请在 " + Math.ceil(e.retry / 1000) + " 秒后手动重试");
      return;
    }
    if (e.code === "SOURCE_DENIED" || e.code === "MEDIA_DENIED") {
      fail(e.message);
      return;
    }
    if (e.status === 415 && !priorSide) {
      fail("此轨道或浏览器不支持播放，请检查 HEVC、AAC 和安全连接");
      return;
    }
    if (
      priorSide &&
      priorSide !== selected &&
      !e.retry &&
      ![401, 403, 410, 429].includes(e.status)
    ) {
      forbidden.add(selected || chosen);
      selected = priorSide;
      priorSide = 0;
      status.value = "画质切换失败，正在恢复原档";
      void connect();
      return;
    }
    if (accessLost(e)) {
      fail(authMessage);
      return;
    }
    if (e.status === 410) {
      if (rebuilt) {
        fail(e.message);
        return;
      }
      rebuilt = true;
    }
    if (
      retries >= 2 ||
      !(e.status >= 500 || e.status === 429 || e.status === 410)
    ) {
      fail(e.message);
      return;
    }
    recovering = true;
    const signal = task.signal,
      scheduledAt = performance.now(),
      scheduledSeek = seekSerial;
    status.value = !navigator.onLine
      ? "网络已中断"
      : e.status === 429
        ? "请求较多，稍后重试"
        : "正在重新获取本集";
    if (!navigator.onLine)
      await new Promise<void>((resolve) => {
        window.addEventListener("online", () => resolve(), {
          once: true,
          signal,
        });
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    if (signal.aborted) return;
    await wait(e.retry || 1000 * (retries + 1), signal);
    if (signal.aborted) return;
    // A slow but healthy stream can present its first frame during backoff.
    // Discard only the watchdog's speculative retry, never an explicit failure.
    if (
      (e.code === "INTERRUPTED" ||
        (e.code === "NETWORK" && !media.signal.aborted)) &&
      (scheduledSeek !== seekSerial ||
        !wants ||
        (frame.value && lastMove > scheduledAt) ||
        (wasSoft && lastPage > scheduledAt))
    ) {
      recovering = false;
      if (scheduledSeek === seekSerial)
        status.value = frame.value ? "" : "正在准备本集";
      return;
    }
    retries++;
    report.retries++;
    recovering = false;
    if (
      e.code === "NETWORK" &&
      session.value &&
      !media.signal.aborted &&
      frame.value &&
      !replayed
    ) {
      // A failed status request leaves the lease uncertain. Verify again
      // after reconnect before creating a replacement session.
      await recover(false, "", e);
      return;
    }
    if (e.status === 410) {
      const previous = url();
      session.value = undefined;
      if (previous) await api(previous, "DELETE").catch(() => {});
      if (signal.aborted) return;
    }
    void connect();
  }
  async function connect(muted = false): Promise<void> {
    const id = order,
      signal = task.signal,
      ep = active.value!,
      v = video.value!;
    if (!v || !ep) return;
    let previous = session.value?.sessionId;
    clearMedia();
    failure.value = "";
    buffer.value = 0;
    lastMove = performance.now();
    const use = warmFor === ep.id ? warm : undefined;
    const candidate =
      use &&
      !seekTarget &&
      offer?.quality === selected &&
      offer.previous === previous &&
      !(v as any).webkitDisplayingFullscreen
        ? standby
        : undefined;
    const prepared = candidate?.ready() ? candidate : undefined;
    const seed = candidate?.seed;
    const timing =
      use && offer
        ? {
            warmLeadMs: Math.round(performance.now() - offer.at),
            ...(candidate && {
              previewLeadMs: Math.round(performance.now() - candidate.start),
              ...candidate.times,
            }),
          }
        : {};
    handoff = prepared
      ? "ready"
      : seed
        ? "bytes"
        : use
          ? seekTarget
            ? "resume"
            : candidate?.reason || "server"
          : "";
    acknowledgment = undefined;
    if (prepared) standby = undefined;
    discard();
    if (!use) unWarm();
    else {
      warm = "";
      warmFor = "";
      nextWarm.release();
      warmRev++;
    }
    // Only overlap the small control module with track resolution. The
    // worker and decoder remain lazy until a software track is confirmed.
    const supported = capabilities(v, samples);
    if (supported.soft && !supported.hevc) {
      const source = playerAsset("player");
      void import(/* @vite-ignore */ source).catch(() => {});
    }
    try {
      // No media watchdog is active until this request yields a session.
      const deadline = AbortSignal.timeout(15000);
      const slow = window.setTimeout(() => {
        if (id === order && !signal.aborted)
          status.value = "连接时间较长，可手动重试";
      }, 8000);
      stages = {
        ...timing,
        requestMs: Math.round(performance.now() - intentAt),
      };
      const requestedQuality = selected;
      const open = () =>
        api<Playback>(
          "playbacks",
          "POST",
          {
            seriesId: current.meta.id,
            intent: intent || undefined,
            episodeId: ep.id,
            quality: requestedQuality,
            ability: supported,
            previous,
            prewarmId: use,
            activate: prepared ? true : undefined,
            retryCount: retries || undefined,
          },
          AbortSignal.any([signal, deadline]),
        )
          .catch((e) => {
            if (deadline.aborted && !signal.aborted)
              throw new ApiError(
                504,
                "建立播放会话超时，请重试",
                "SESSION_TIMEOUT",
              );
            throw e;
          })
          .finally(() => window.clearTimeout(slow));
      // authorize() already checked the episode, track and version. The ack
      // only converts this short lease to the normal renewable session.
      const opening = open().catch((e) => {
        if (
          prepared &&
          !signal.aborted &&
          !deadline.aborted &&
          (!(e instanceof ApiError) || e.status >= 500)
        )
          return open();
        throw e;
      });
      if (prepared) {
        // A rapid skip or page exit can cancel the acknowledgement on either
        // side of the server's atomic swap. Close whichever lease survived.
        const abandon = () => {
          if (acknowledgment !== opening) return;
          acknowledgment = undefined;
          drop("playbacks/" + previous);
          drop("playbacks/" + use);
          if (session.value?.sessionId === use) session.value = undefined;
        };
        signal.addEventListener("abort", abandon, { once: true });
        const detach = () => signal.removeEventListener("abort", abandon);
        void opening.then(detach, detach);
        acknowledgment = opening;
        const preview = prepared.offer.preview;
        session.value = preview;
        chosen = side(preview.track);
        displayed = missed = 0;
        monitor = new DownshiftMonitor();
        prepared.deck!.show();
        Object.assign(stages, {
          swapMs: Math.round(performance.now() - intentAt),
        });
        selectPath(preview, prepared.soft, prepared, undefined, muted);
      }
      const p = await opening;
      if (id !== order) {
        drop(activePath(p));
        return;
      }
      stages.sessionMs = Math.round(performance.now() - intentAt);
      session.value = p;
      rev = 0;
      preparing = false;
      if (prepared) {
        acknowledgment = undefined;
        if (!prepared.ctrl.signal.aborted) {
          const el = prepared.deck!.video;
          delete el.dataset.standby;
          el.dispatchEvent(new Event("activated"));
        }
        return;
      }
      chosen = side(p.track);
      if (selected && chosen !== selected)
        status.value = "本集缺少指定画质，已改用自动";
      displayed = missed = 0;
      monitor = new DownshiftMonitor();
      const ability = capabilities(v, samples);
      const soft =
        p.track.codec === "hevc" &&
        (wasSoft ||
          !ability.hevc ||
          (ability.soft && (await negativeHEVC(p.track))));
      if (
        id !== order ||
        signal.aborted ||
        session.value?.sessionId !== p.sessionId
      )
        return;
      selectPath(p, soft, undefined, p.sessionId === use ? seed : undefined);
    } catch (e) {
      if (signal.aborted) return;
      if (prepared) {
        acknowledgment = undefined;
        clearMedia();
        drop("prewarm/" + use);
        drop(activePath(prepared.offer.preview));
        if (previous) drop("playbacks/" + previous);
        session.value = undefined;
        if (accessLost(e)) return fail(authMessage);
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
          seekTarget = lastValid;
          status.value = "正在准备本集";
          return await connect();
        }
      }
      if (e instanceof ApiError && e.status === 404 && previous) {
        const known = await api<{ instance: string }>("instance").catch(
          () => null,
        );
        if (signal.aborted) return;
        if (
          known?.instance &&
          e.code === "NOT_FOUND" &&
          session.value &&
          pastRetention(session.value)
        ) {
          await again(new ApiError(410, "播放会话已过期", "EXPIRED"));
          return;
        }
        if (known && known.instance !== session.value?.instance) {
          await again(new ApiError(410, "服务已重启", "RESTART"));
          return;
        }
      }
      await again(
        e instanceof ApiError
          ? e
          : new ApiError(502, "网络中断，请重试", "NETWORK"),
      );
    }
  }
  function transaction() {
    intentAt = performance.now();
    stages = {};
    order++;
    task.abort();
    task = new AbortController();
    preparing = false;
    locating = false;
    recovering = false;
    status.value = "正在准备本集";
    failure.value = "";
    lastMove = performance.now();
  }
  function tick() {
    const p = session.value,
      v = video.value;
    if (
      !live ||
      media.signal.aborted ||
      !p ||
      !v ||
      recovering ||
      failure.value ||
      !wants ||
      document.hidden
    )
      return;
    if (!preparing && performance.now() - lastMove > 5000) {
      void recover(false);
      return;
    }
    if (
      !frame.value ||
      v.paused ||
      v.seeking ||
      (settings.value.quality &&
        p.tracks.some((t) => side(t) === settings.value.quality))
    )
      return;
    const q = v.getVideoPlaybackQuality?.();
    const total = wasSoft ? displayed + missed : q?.totalVideoFrames || 0;
    const lost = wasSoft ? missed : q?.droppedVideoFrames || 0;
    const change = monitor.sample(
      p,
      forbidden,
      samples,
      buffer.value - seconds.value,
      total,
      lost,
    );
    if (!change || performance.now() < lock) return;
    if (change.quality)
      void prepareDownshift(change.quality, p, v, change.slow);
    else if (stalled || change.slow) status.value = "正在缓冲，暂无更低画质";
    else status.value = "设备性能不足，暂无更低画质";
  }
  async function prepareDownshift(
    value: number,
    p: Playback,
    v: HTMLVideoElement,
    slow: boolean,
  ) {
    const ep = active.value;
    if (
      !ep ||
      nextWarm.active ||
      warm ||
      (navigator as any).connection?.saveData ||
      (Number.isFinite(v.duration) && v.duration - v.currentTime < 10)
    )
      return;
    lock = performance.now() + 30000;
    const key = ++warmRev;
    const generation = order;
    try {
      const result = await api<{ id?: string; state: string }>(
        "prewarm",
        "POST",
        {
          sessionId: p.sessionId,
          episodeId: ep.id,
          quality: value,
          ability: capabilities(v, samples),
          downshift: true,
        },
      );
      if (!result.id) return;
      if (
        result.state !== "ready" ||
        generation !== order ||
        key !== warmRev ||
        !live ||
        session.value !== p ||
        !frame.value ||
        recovering ||
        !wants ||
        v.paused ||
        v.seeking ||
        v.ended ||
        document.hidden ||
        (Number.isFinite(v.duration) && v.duration - v.currentTime < 5) ||
        (settings.value.quality &&
          p.tracks.some((t) => side(t) === settings.value.quality))
      ) {
        drop("prewarm/" + result.id);
        return;
      }
      warm = result.id;
      warmFor = ep.id;
      if (slow) report.network++;
      else report.decode++;
      await quality(value, true);
    } catch {
      // Warming the lower track is optional. Keep playing the current one.
    }
  }
  async function start(
    data: Details,
    ep: Episode,
    fresh = false,
    auto = false,
    click?: number,
  ) {
    if (!video.value) return;
    const muted = video.value.muted;
    if (live) write();
    transition = auto ? "auto" : "manual";
    beginIntent(click);
    transaction();
    const id = order;
    live = true;
    clearMedia();
    current = data;
    nextWarm = new NextEpisodeWarmup();
    active.value = ep;
    presented.value = 0;
    mode.value = "";
    hasPlayed = false;
    wasSoft = false;
    wants = true;
    priorSide = 0;
    lock = 0;
    forbidden.clear();
    retries = 0;
    rebuilt = false;
    selected = settings.value.quality;
    replayed = false;
    const record = library.value.progress[data.meta.id]?.[ep.id];
    seekTarget =
      seconds.value =
      lastValid =
        !fresh && record && !record.ended ? record.pos / 1000 : 0;
    duration.value = (ep.duration || 0) / 1000;
    if (!auto || !token) {
      const t = await claim(data.meta.id);
      if (id !== order) return;
      token = t;
    }
    clearInterval(heartbeat);
    clearInterval(writing);
    clearInterval(watchdog);
    heartbeat = window.setInterval(() => {
      const lease = url(),
        activeMedia = media.signal;
      if (lease && wants && !failure.value && !activeMedia.aborted)
        void api<Playback>(lease + "/heartbeat", "POST")
          .then((x) => {
            if (x.sessionId === session.value?.sessionId)
              session.value.expiresAt = x.expiresAt;
          })
          .catch(() => {
            if (!activeMedia.aborted && url() === lease) void recover();
          });
    }, 30000);
    writing = window.setInterval(() => {
      if (playing.value) write();
    }, 5000);
    watchdog = window.setInterval(tick, 1000);
    await connect(muted);
  }
  async function quality(value: number, auto = false) {
    if (!auto) {
      if (value !== settings.value.quality) unWarm();
      void prefs({ quality: value });
      if (frame.value && (!value || value === chosen)) {
        lock = 0;
        monitor = new DownshiftMonitor();
        return;
      }
    }
    write();
    transaction();
    seekTarget = lastValid;
    priorSide = chosen;
    selected = value;
    wasSoft = false;
    lock = performance.now() + 30000;
    if (!auto) {
      retries = 0;
      rebuilt = false;
    }
    await connect();
  }
  function retry() {
    beginIntent(performance.now());
    transaction();
    retries = 0;
    rebuilt = false;
    wants = true;
    seekTarget = lastValid;
    void connect();
  }
  async function wake() {
    const p = session.value,
      id = order;
    if (
      !live ||
      media.signal.aborted ||
      !p ||
      !wants ||
      recovering ||
      failure.value ||
      document.hidden
    )
      return;
    lastMove = performance.now();
    const wakeAt = lastMove;
    try {
      const state = await inspectSession(p, task.signal);
      if (id !== order || session.value !== p) return;
      if (state.state === "expired" || state.state === "failed") {
        if (frame.value) intentAt = wakeAt;
        seekTarget = lastValid;
        await again(new ApiError(410, "会话已过期", "EXPIRED"));
      } else if (state.state === "ready" && video.value?.paused && !stalled)
        await toggle();
    } catch (e) {
      if (id !== order || session.value !== p) return;
      if (accessLost(e)) fail(authMessage);
      else void recover();
    }
  }
  async function toggle() {
    const v = video.value;
    if (!v || !live || media.signal.aborted) return;
    if (!v.paused) {
      wants = false;
      v.pause();
      write();
      return;
    }
    if (v.ended) {
      await start(current, active.value!, true);
      return;
    }
    wants = true;
    lastMove = performance.now();
    if (session.value && Date.now() > Date.parse(session.value.expiresAt)) {
      const resumeAt = lastMove;
      const old = session.value;
      const id = order;
      let p: Playback;
      try {
        p = await inspectSession(old, task.signal);
      } catch (e) {
        if (live && id === order && old === session.value)
          fail(accessLost(e) ? authMessage : "无法确认播放状态，请手动重试");
        return;
      }
      if (!live || id !== order || old !== session.value) return;
      if (p.state === "expired") {
        if (recovering) return;
        // Account for status lookup and retry delay, without counting paused time.
        if (frame.value) intentAt = resumeAt;
        retries = 0;
        rebuilt = false;
        seekTarget = lastValid;
        void again(new ApiError(410, "租约已过期", "EXPIRED"));
        return;
      }
      if (p.state !== "ready") {
        void recover();
        return;
      }
    }
    v.play().catch((e) => {
      if (e.name !== "AbortError") {
        status.value = "点击继续播放";
        wants = false;
      }
    });
  }
  function seek(to: number) {
    const v = video.value;
    if (!v || !Number.isFinite(to) || !live) return;
    if (!frame.value) {
      if (!duration.value || failure.value) return;
      lastValid =
        seconds.value =
        seekTarget =
          Math.max(0, Math.min(to, duration.value));
      if (Number.isFinite(v.duration) && v.readyState >= 1)
        v.currentTime = seekTarget;
      return;
    }
    if (!Number.isFinite(v.duration)) return;
    retries = 0;
    rebuilt = false;
    locating = true;
    preparing = false;
    seekSerial++;
    lastMove = performance.now();
    v.currentTime =
      seconds.value =
      seekTarget =
        Math.max(0, Math.min(to, v.duration));
  }
  return {
    status,
    failure,
    mode,
    presented,
    playing,
    seconds,
    duration,
    buffer,
    frame,
    session,
    active,
    settings,
    start,
    stop,
    write,
    toggle,
    seek,
    retry,
    quality,
    prefetch,
    adjacent,
    wake,
  };
}
