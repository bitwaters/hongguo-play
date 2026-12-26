<script setup lang="ts">
import {
  ref,
  computed,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  watch,
  nextTick,
  shallowRef,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  ArrowLeft,
  ChevronLeft,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  RectangleHorizontal,
  Maximize,
  Minimize,
  Heart,
  Ellipsis,
  LayoutGrid,
  History,
  Info,
  X,
  AudioLines,
  LoaderCircle,
  RotateCcw,
} from "lucide-vue-next";
import type { Details, Episode } from "../../../packages/contracts/index.ts";
import { side } from "../../../packages/contracts/index.ts";
import {
  api,
  info,
  markPlayback,
  takePlayback,
  prefs,
  toggle as saveShow,
  library,
  clock,
} from "./data";
import { useHandoff } from "./handoff";
import { engine } from "./playback";
import { useSeasons } from "./discovery";
import type { Season } from "../../../packages/contracts/index.ts";
import Episodes from "./Episodes.vue";
const route = useRoute(),
  router = useRouter();
const details = shallowRef<Details>(),
  front = ref(false),
  videoA = ref<HTMLVideoElement>(),
  videoB = ref<HTMLVideoElement>(),
  canvasA = ref<HTMLCanvasElement>(),
  canvasB = ref<HTMLCanvasElement>(),
  v = computed(() => (front.value ? videoB.value : videoA.value)),
  canvas = computed(() => (front.value ? canvasB.value : canvasA.value)),
  shell = ref<HTMLElement>(),
  toggleBtn = ref<HTMLButtonElement>(),
  panel = ref<HTMLElement>();
const err = ref(""),
  theater = ref(false),
  full = ref(false),
  drawer = ref(false),
  wide = ref(false),
  visible = ref(true),
  popup = ref(""),
  hint = ref("");
let opened = false,
  seq = 0,
  autoTo = "",
  timer = 0,
  hide = 0,
  observer: ResizeObserver;
const p = engine(
  v,
  canvas,
  (e) => choose(e, true),
  queueSeason,
  () => {
    const video = front.value ? videoA.value : videoB.value;
    const surface = front.value ? canvasA.value : canvasB.value;
    if (video && surface)
      return {
        video,
        canvas: surface,
        show() {
          front.value = !front.value;
        },
      };
  },
);
const {
  active,
  mode,
  settings,
  status,
  failure,
  seconds,
  duration,
  buffer,
  frame,
  playing,
  session,
} = p;
const { still, begin, finish, switching, indicator } = useHandoff(
  frame,
  status,
  failure,
);
// The browser pauses at the end before the router selects the next episode.
const continuing = computed(
  () =>
    switching.value ||
    (!playing.value &&
      frame.value &&
      settings.value.auto &&
      v.value?.ended &&
      !!active.value &&
      !!p.adjacent(1)),
);
const sideMode = computed(() => wide.value && !theater.value && !full.value);
const shown = computed(() =>
  sideMode.value ? !settings.value.collapsed : drawer.value,
);
const actual = p.presented;
const options = computed(() =>
  [...new Set(session.value?.tracks.map(side).filter(Boolean))].sort(
    (a, b) => b - a,
  ),
);
const showTitle = computed(() => details.value?.meta.title || "正在加载");
const amount = (n: number) =>
  Math.min(100, (100 * n) / (duration.value || 1)) + "%";
const paths = computed(() => details.value?.meta.id || "");
const {
  group,
  loading: checkingSeasons,
  error: failedSeasons,
  refresh: retrySeasons,
} = useSeasons(computed(() => details.value?.meta));
const preview = shallowRef<Details>(),
  requested = ref(""),
  previewError = ref(""),
  pendingNext = shallowRef<Season>(),
  countdown = ref(0);
const listing = computed(() => preview.value || details.value);
function seasonOf(show?: Details["meta"]) {
  return group.value.find((s) => s.id === show?.id)?.season ?? show?.season;
}
let previewSeq = 0,
  advanceSeq = 0,
  countdownTimer = 0;
function cancelNext() {
  advanceSeq++;
  pendingNext.value = undefined;
  clearInterval(countdownTimer);
}
function resetPreview() {
  previewSeq++;
  preview.value = undefined;
  requested.value = "";
  previewError.value = "";
}
async function selectSeason(id: string) {
  cancelNext();
  resetPreview();
  if (id === paths.value || !group.value.some((x) => x.id === id)) return;
  const generation = previewSeq;
  requested.value = id;
  try {
    const data = await info(id);
    if (generation !== previewSeq) return;
    const album = details.value?.meta.albumId;
    if (data.meta.albumId && data.meta.albumId !== album) {
      previewError.value = "合集信息已变化，请重新选季";
      return;
    }
    preview.value = data;
  } catch {
    if (generation === previewSeq) previewError.value = "选季失败，请重试";
  } finally {
    if (generation === previewSeq) requested.value = "";
  }
}
function pick(ep: Episode) {
  if (!ep.available) return;
  const other = preview.value;
  if (!other) {
    choose(ep);
    return;
  }
  if (drawer.value) closeDrawer();
  markPlayback(other.meta.id, ep.id);
  autoTo = "";
  void router.replace("/watch/" + other.meta.id + "/" + ep.id);
}
function queueSeason() {
  const now = details.value;
  const current = group.value.find((s) => s.id === paths.value);
  if (
    !opened ||
    !now ||
    !settings.value.auto ||
    document.hidden ||
    preview.value ||
    requested.value ||
    !current?.trusted ||
    now.meta.partial ||
    now.meta.staleAt ||
    now.meta.title !== current.title ||
    current.count !== now.meta.count ||
    now.meta.status !== "完结" ||
    active.value?.index !== now.meta.count ||
    now.episodes.at(-1)?.id !== active.value?.id
  )
    return;
  const target = group.value.find(
    (s) => s.trusted && s.season === current.season + 1,
  );
  if (!target) return;
  cancelNext();
  const generation = advanceSeq;
  pendingNext.value = target;
  countdown.value = 5;
  countdownTimer = window.setInterval(async () => {
    if (!v.value?.ended || !settings.value.auto || document.hidden || !opened) {
      cancelNext();
      return;
    }
    if (--countdown.value > 0) return;
    clearInterval(countdownTimer);
    try {
      const [data, back] = await Promise.all([
        info(target.id, { refresh: true }),
        api<{ items: Season[] }>("series/" + target.id + "/seasons"),
      ]);
      if (
        generation !== advanceSeq ||
        !opened ||
        !v.value?.ended ||
        document.hidden ||
        !settings.value.auto
      )
        return;
      const first = data.episodes.find((ep) => ep.index === 1 && ep.available);
      if (
        !first ||
        data.meta.partial ||
        data.meta.staleAt ||
        ![current, target].every((member) =>
          back.items.some(
            (row) =>
              row.trusted &&
              row.id === member.id &&
              row.season === member.season &&
              row.count === member.count &&
              row.title === member.title,
          ),
        ) ||
        target.count !== data.meta.count ||
        data.meta.title !== target.title ||
        now.meta.albumId !== data.meta.albumId ||
        (now.meta.season && now.meta.season !== current.season) ||
        (data.meta.season && data.meta.season !== target.season)
      ) {
        message("下一季暂不可用");
        return;
      }
      autoTo = first.id;
      void router.replace("/watch/" + target.id + "/" + first.id);
    } catch {
      if (generation === advanceSeq) message("下一季加载失败，请手动选季");
    } finally {
      if (generation === advanceSeq) cancelNext();
    }
  }, 1000);
}

watch(playing, (value) => {
  if (value) cancelNext();
});
function choose(ep?: Episode, automatic = false) {
  cancelNext();
  if (!ep?.available || !details.value) return;
  if (drawer.value) closeDrawer();
  if (ep.id === active.value?.id) {
    if (v.value?.ended) p.retry();
    return;
  }
  if (!automatic) markPlayback(paths.value, ep.id);
  autoTo = automatic ? ep.id : "";
  void router.replace("/watch/" + paths.value + "/" + ep.id);
}
function message(t: string) {
  hint.value = t;
  clearTimeout(timer);
  timer = window.setTimeout(() => (hint.value = ""), 2500);
}
async function load() {
  if (!opened || !route.path.startsWith("/watch/")) return;
  cancelNext();
  resetPreview();
  const id = String(route.params.show),
    epId = String(route.params.episode),
    n = ++seq;
  const click = takePlayback(id, epId);
  err.value = "";
  try {
    if (
      details.value?.meta.id !== id ||
      !details.value.episodes.some((e) => e.id === epId && e.available) ||
      !active.value
    ) {
      finish();
      p.stop();
      const d = await info(id, { episode: epId });
      if (n !== seq) return;
      details.value = d;
    }
    const ep = details.value.episodes.find((e) => e.id === epId && e.available);
    if (!ep) {
      finish();
      p.stop();
      err.value = "该集不可用，请重新选集";
      return;
    }
    const auto = ep.id === autoTo;
    autoTo = "";
    if (
      v.value &&
      active.value &&
      paths.value === id &&
      Math.abs(ep.index - active.value.index) === 1 &&
      (frame.value || switching.value)
    ) {
      begin(v.value, canvas.value);
    } else finish();
    await p.start(
      details.value,
      ep,
      route.query.start === "1" || auto,
      auto,
      click,
    );
    if (
      session.value &&
      settings.value.quality &&
      settings.value.quality !== side(session.value.track)
    )
      message("本集暂无所选画质，已切换为自动");
  } catch (e) {
    if (n === seq) {
      finish();
      err.value = (e as Error).message;
    }
  }
}
watch(() => route.fullPath, load);
let keyboard = false;
let touching = false;
let skipTap = false;
const more = ref(false);
function scheduleHide() {
  clearTimeout(hide);
  if (
    !opened ||
    !playing.value ||
    popup.value ||
    drawer.value ||
    more.value ||
    touching
  )
    return;
  hide = window.setTimeout(() => {
    if (keyboard && shell.value?.matches(":focus-within")) return;
    visible.value = false;
  }, 3000);
}
function activity() {
  visible.value = true;
  scheduleHide();
}
watch([playing, popup, drawer, more, frame], scheduleHide);
function pointerMove(e: PointerEvent) {
  if (e.pointerType === "mouse") {
    keyboard = false;
    activity();
  }
}
function pointerDown(e: PointerEvent) {
  touching = true;
  keyboard = false;
  skipTap = e.pointerType === "touch" && !visible.value && playing.value;
  activity();
}
function pointerUp() {
  if (!touching) return;
  touching = false;
  scheduleHide();
}
function screenClick() {
  if (skipTap || popup.value || more.value) {
    skipTap = false;
    return;
  }
  void p.toggle();
}
function closeDrawer() {
  if (!drawer.value) return;
  drawer.value = false;
  if (keyboard) nextTick(() => toggleBtn.value?.focus());
}
function panelToggle() {
  if (sideMode.value) void prefs({ collapsed: !settings.value.collapsed });
  else if (drawer.value) closeDrawer();
  else {
    drawer.value = true;
    if (keyboard) nextTick(() => panel.value?.querySelector("button")?.focus());
  }
}
function back() {
  if (history.state?.back) router.back();
  else void router.replace(paths.value ? "/series/" + paths.value : "/");
}
function sync() {
  full.value = !!document.fullscreenElement;
  drawer.value = false;
}
async function fullscreen() {
  try {
    if (full.value) await document.exitFullscreen();
    else await shell.value!.requestFullscreen();
  } catch {
    message("浏览器未允许全屏");
  }
}
function changeSpeed(speed: number) {
  if (v.value) v.value.playbackRate = speed;
  void prefs({ speed });
  popup.value = "";
}
function volume(volume: number) {
  if (v.value) v.value.volume = volume;
  void prefs({ volume });
}
function press(e: KeyboardEvent) {
  if (e.key === "Tab") keyboard = true;
  activity();
  if (
    e.isComposing ||
    e.ctrlKey ||
    e.altKey ||
    e.metaKey ||
    /INPUT|TEXTAREA|SELECT/.test((e.target as Element).tagName)
  )
    return;
  if (
    e.code === "Space" &&
    e.target instanceof HTMLButtonElement &&
    e.target.matches(":focus-visible")
  )
    return;
  if (e.key === "Escape") {
    if (popup.value) popup.value = "";
    else if (more.value) more.value = false;
    else if (drawer.value) closeDrawer();
    else if (full.value) void fullscreen();
    else theater.value = false;
  } else if (e.code === "Space") void p.toggle();
  else if (e.key === "ArrowRight" || e.key === "ArrowLeft")
    p.seek(seconds.value + (e.key === "ArrowRight" ? 5 : -5));
  else return;
  e.preventDefault();
  activity();
}
function visibility() {
  void p.prefetch();
  if (!document.hidden) {
    activity();
    void p.wake();
  }
}
function pagehide() {
  finish();
  cancelNext();
  resetPreview();
  p.stop();
}
function pageshow(e: PageTransitionEvent) {
  if (e.persisted) void load();
}
onActivated(() => {
  opened = true;
  observer = new ResizeObserver((entries) => {
    wide.value = entries[0].contentRect.width >= 1200;
  });
  observer.observe(shell.value!);
  wide.value = shell.value!.getBoundingClientRect().width >= 1200;
  window.addEventListener("pointerup", pointerUp);
  window.addEventListener("pointercancel", pointerUp);
  window.addEventListener("keydown", press);
  document.addEventListener("fullscreenchange", sync);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", pagehide);
  window.addEventListener("pageshow", pageshow);
  void load();
  activity();
});
function leave() {
  cancelNext();
  resetPreview();
  opened = false;
  seq++;
  p.stop();
  observer?.disconnect();
  clearTimeout(timer);
  clearTimeout(hide);
  finish();
  touching = more.value = keyboard = false;
  window.removeEventListener("pointerup", pointerUp);
  window.removeEventListener("pointercancel", pointerUp);
  window.removeEventListener("keydown", press);
  document.removeEventListener("fullscreenchange", sync);
  document.removeEventListener("visibilitychange", visibility);
  window.removeEventListener("pagehide", pagehide);
  window.removeEventListener("pageshow", pageshow);
  drawer.value = theater.value = full.value = false;
  popup.value = "";
}
onDeactivated(leave);
onBeforeUnmount(leave);
watch(sideMode, () => (drawer.value = false));
watch(
  () => preview.value,
  (value, old) => {
    if (!value && old)
      nextTick(() =>
        panel.value
          ?.querySelector(".chosen")
          ?.scrollIntoView({ block: "nearest" }),
      );
  },
);
watch(
  () => settings.value.auto,
  (enabled) => {
    if (!enabled) cancelNext();
    void p.prefetch();
  },
);
</script>
<template>
  <main
    ref="shell"
    class="cinema"
    :class="{ theater, full }"
    @pointerdown="pointerDown"
    @pointermove="pointerMove"
    @focusin="activity"
    @focusout="scheduleHide"
    @click="
      popup = '';
      more = false;
    "
  >
    <section
      class="stage"
      :class="{
        idle: !visible && ((playing && !status) || continuing) && !failure,
      }"
    >
      <div class="screen" @click="screenClick" @dblclick="fullscreen">
        <div class="deck" :aria-hidden="front">
          <video ref="videoA" playsinline disablepictureinpicture></video>
          <canvas hidden ref="canvasA"></canvas>
        </div>
        <div class="deck" :aria-hidden="!front">
          <video ref="videoB" playsinline disablepictureinpicture></video>
          <canvas hidden ref="canvasB"></canvas>
        </div>
        <canvas
          ref="still"
          hidden
          class="still-frame"
          aria-hidden="true"
        ></canvas>
      </div>
      <div class="stage-top controls">
        <button @click="back" aria-label="返回"><ArrowLeft :size="26" /></button
        ><strong>{{ showTitle }}</strong
        ><span v-if="active">第 {{ active.index }} 集</span>
        <button
          v-if="!(shown && sideMode)"
          class="pick"
          ref="toggleBtn"
          @click="panelToggle"
        >
          <LayoutGrid :size="18" />选集
        </button>
      </div>
      <div v-if="pendingNext" class="next-season" role="status">
        <span
          >{{ countdown ? countdown + " 秒后播放" : "正在加载" }} · 第
          {{ pendingNext.season }} 季 第 1 集</span
        ><button @click="cancelNext">取消</button>
      </div>
      <div v-if="err || failure" class="feedback" role="alert">
        <p>{{ err || failure }}</p>
        <button class="primary" @click="err ? load() : p.retry()">
          <RotateCcw :size="18" />{{
            err && !details ? "重新加载目录" : "重试"
          }}</button
        ><button
          v-if="paths"
          @click="
            router.replace(
              '/series/' +
                paths +
                '?episode=' +
                encodeURIComponent(String(route.params.episode)) +
                '#episodes',
            )
          "
        >
          去选集</button
        ><button v-else @click="back">返回</button>
      </div>
      <div v-else-if="switching" class="transition-status" role="status">
        <button
          v-if="indicator !== 'hidden'"
          aria-label="取消切集"
          title="取消切集"
          @click="back"
        >
          <LoaderCircle class="spinner" :size="17" />
          <span v-if="indicator === 'label'"
            >等待第 {{ active?.index }} 集 · 取消</span
          >
        </button>
      </div>
      <div v-else-if="status" class="feedback" role="status">
        <template v-if="status.includes('点击')"
          ><button class="primary" @click="p.toggle">
            <Play :size="18" fill="currentColor" />点击继续播放
          </button></template
        >
        <template v-else
          ><LoaderCircle class="spinner" />
          <p>{{ status }}</p>
          <button v-if="status.includes('重试')" @click="p.retry">重试</button
          ><button v-if="!frame" @click="back">取消</button></template
        >
      </div>
      <button
        v-else-if="!playing && !continuing"
        class="play-center"
        @click="p.toggle"
        aria-label="继续播放"
      >
        <Play fill="currentColor" />
      </button>
      <div v-if="hint" class="message">{{ hint }}</div>
      <footer class="controls transport">
        <div class="timeline">
          <div>
            <i :style="{ width: amount(buffer) }"></i
            ><b :style="{ width: amount(seconds) }"></b>
          </div>
          <input
            type="range"
            aria-label="播放进度"
            min="0"
            :max="duration || 1"
            step=".05"
            :value="seconds"
            @change="p.seek(Number(($event.target as HTMLInputElement).value))"
          />
        </div>
        <div class="bar">
          <button
            aria-label="上一集"
            :disabled="!active || !p.adjacent(-1)"
            @click="choose(p.adjacent(-1))"
          >
            <SkipBack fill="currentColor" :size="21" />
          </button>
          <button :aria-label="playing ? '暂停' : '播放'" @click="p.toggle">
            <component
              :is="playing ? Pause : Play"
              fill="currentColor"
              :size="23"
            />
          </button>
          <button
            aria-label="下一集"
            :disabled="!active || !p.adjacent(1)"
            @click="choose(p.adjacent(1))"
          >
            <SkipForward fill="currentColor" :size="21" />
          </button>
          <time
            >{{ clock(seconds * 1000) }} <small>/</small>
            {{ clock(duration * 1000) }}</time
          >
          <div class="space"></div>
          <button
            class="more-controls"
            aria-label="更多"
            :aria-expanded="more"
            @click.stop="
              more = !more;
              popup = '';
            "
          >
            <Ellipsis />
          </button>
          <div class="play-options" :class="{ open: more }" @click.stop>
            <button
              role="switch"
              :aria-checked="settings.auto"
              @click="prefs({ auto: !settings.auto })"
            >
              连播<i class="switch" :class="{ on: settings.auto }"></i>
            </button>
            <small v-if="mode" class="mode">{{ mode }}</small>
            <div class="pop">
              <button
                aria-label="倍速"
                @click.stop="popup = popup === 'speed' ? '' : 'speed'"
              >
                {{
                  settings.speed
                    .toFixed(settings.speed === 1 ? 1 : 2)
                    .replace(/([1-9])0$/, "$1")
                }}x
              </button>
              <div v-if="popup === 'speed'" class="menu">
                <button
                  v-for="n in [0.5, 0.75, 1, 1.25, 1.5, 2]"
                  :key="n"
                  :class="{ current: n === settings.speed }"
                  @click="changeSpeed(n)"
                >
                  {{ n }}x
                </button>
              </div>
            </div>
            <div class="pop">
              <button
                aria-label="清晰度"
                :disabled="options.length < 2"
                @click.stop="popup = popup === 'quality' ? '' : 'quality'"
              >
                {{ settings.quality === actual && actual ? "" : "自动"
                }}{{
                  actual
                    ? (settings.quality === actual ? "" : " · ") + actual + "p"
                    : ""
                }}
              </button>
              <div v-if="popup === 'quality'" class="menu">
                <button
                  v-for="n in [0, ...options]"
                  :key="n"
                  @click="
                    popup = '';
                    p.quality(n);
                  "
                >
                  {{ n ? n + "p" : "自动" }}
                </button>
              </div>
            </div>
            <div class="pop volume">
              <button
                aria-label="静音"
                @click="volume(settings.volume ? 0 : 0.85)"
              >
                <component
                  :is="settings.volume ? Volume2 : VolumeX"
                  :size="22"
                />
              </button>
              <div class="menu">
                <input
                  aria-label="音量"
                  type="range"
                  min="0"
                  max="1"
                  step=".01"
                  :value="settings.volume"
                  @input="
                    volume(Number(($event.target as HTMLInputElement).value))
                  "
                />
              </div>
            </div>
          </div>
          <button
            v-if="wide && !full"
            aria-label="网页全屏"
            @click="
              theater = !theater;
              drawer = false;
            "
            :class="{ current: theater }"
          >
            <RectangleHorizontal :size="22" />
          </button>
          <button aria-label="浏览器全屏" @click="fullscreen">
            <component :is="full ? Minimize : Maximize" :size="22" />
          </button>
        </div>
      </footer>
    </section>
    <div class="shade" v-if="!sideMode && shown" @click="closeDrawer"></div>
    <aside
      ref="panel"
      v-show="shown"
      class="side"
      :class="{ drawer: !sideMode }"
    >
      <div class="side-title">
        <h2>选集</h2>
        <small v-if="listing?.meta.count"
          >{{ listing.meta.status === "完结" ? "全" : "更新至" }}
          {{ listing.meta.count }} 集</small
        ><button aria-label="关闭选集" @click="panelToggle"><X /></button>
      </div>
      <template v-if="details"
        ><div class="now">
          <b
            ><AudioLines :size="18" /> 正在播放{{
              seasonOf(details.meta)
                ? "第 " + seasonOf(details.meta) + " 季 "
                : ""
            }}第 {{ active?.index }} 集</b
          >
        </div>
        <label v-if="preview" class="browsing"
          >浏览第 {{ seasonOf(preview.meta) }} 季</label
        >
        <div v-if="listing" class="season-actions">
          <button @click="saveShow(listing.meta)">
            <Heart
              :size="17"
              :fill="library.saved[listing.meta.id] ? 'currentColor' : 'none'"
            />{{ library.saved[listing.meta.id] ? "已收藏" : "收藏"
            }}{{ preview ? "第 " + seasonOf(listing.meta) + " 季" : "" }}
          </button>
          <RouterLink :to="'/series/' + listing.meta.id"
            ><Info :size="16" />{{
              preview ? "第 " + seasonOf(listing.meta) + " 季详情" : "剧目详情"
            }}</RouterLink
          >
        </div>
        <select
          v-if="group.length"
          class="season-picker"
          aria-label="选择季度"
          :value="requested || listing?.meta.id"
          @change="selectSeason(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="s in group" :key="s.id" :value="s.id">
            第 {{ s.season }} 季 {{ s.showTitle ? "· " + s.title : "" }}
            {{ s.count ? "· " + s.count + " 集" : ""
            }}{{ s.id === paths ? " · 当前播放" : "" }}
          </option>
        </select>
        <button
          v-if="failedSeasons"
          class="season-status"
          @click="retrySeasons"
        >
          重新查找其他季
        </button>
        <small v-if="checkingSeasons && details.meta.season"
          >正在查找其他季…</small
        >
        <small v-if="listing?.meta.staleAt"
          >历史目录 ·
          {{ new Date(listing.meta.staleAt).toLocaleString() }}</small
        >
        <small v-if="listing?.meta.partial">部分集号待核实，请手动选集</small>
        <small v-if="previewError">{{ previewError }}</small>
        <p v-if="requested" class="season-status">正在加载选集…</p>
        <Episodes
          v-else-if="listing"
          :key="listing.meta.id"
          :data="listing"
          :current="preview ? undefined : active?.id"
          side
          :preview="!!preview"
          @return-current="resetPreview"
          @choose="pick($event)"
        />
        <div class="side-bottom">
          <RouterLink to="/history"><History :size="18" />观看历史</RouterLink>
        </div>
      </template>
    </aside>
  </main>
</template>
