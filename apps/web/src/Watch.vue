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
  PanelRightClose,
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
  info,
  markPlayback,
  takePlayback,
  prefs,
  toggle as saveShow,
  library,
  clock,
} from "./data";
import { engine } from "./playback";
import Episodes from "./Episodes.vue";
const route = useRoute(),
  router = useRouter();
const details = shallowRef<Details>(),
  v = ref<HTMLVideoElement>(),
  canvas = ref<HTMLCanvasElement>(),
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
const p = engine(v, canvas, (e) => choose(e, true));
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
function choose(ep?: Episode, automatic = false) {
  if (!ep?.available || !details.value) return;
  if (!sideMode.value) closeDrawer();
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
      p.stop();
      const d = await info(id, { episode: epId });
      if (n !== seq) return;
      details.value = d;
    }
    const ep = details.value.episodes.find((e) => e.id === epId && e.available);
    if (!ep) {
      p.stop();
      err.value = "该集不可用，请重新选集";
      return;
    }
    const auto = ep.id === autoTo;
    autoTo = "";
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
    if (n === seq) err.value = (e as Error).message;
  }
}
watch(() => route.fullPath, load);
function activity() {
  visible.value = true;
  clearTimeout(hide);
  hide = window.setTimeout(() => {
    if (
      playing.value &&
      !popup.value &&
      !drawer.value &&
      !shell.value?.matches(":focus-within")
    )
      visible.value = false;
  }, 3000);
}
function closeDrawer() {
  drawer.value = false;
  nextTick(() => toggleBtn.value?.focus());
}
function panelToggle() {
  if (sideMode.value) void prefs({ collapsed: !settings.value.collapsed });
  else if (drawer.value) closeDrawer();
  else {
    drawer.value = true;
    nextTick(() => panel.value?.querySelector("button")?.focus());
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
    message("浏览器未允许全屏，请使用网页全屏");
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
  window.addEventListener("keydown", press);
  document.addEventListener("fullscreenchange", sync);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pagehide", pagehide);
  window.addEventListener("pageshow", pageshow);
  void load();
  activity();
});
function leave() {
  opened = false;
  seq++;
  p.stop();
  observer?.disconnect();
  clearTimeout(timer);
  clearTimeout(hide);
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
  () => settings.value.auto,
  () => void p.prefetch(),
);
</script>
<template>
  <main
    ref="shell"
    class="cinema"
    :class="{ theater, full }"
    @mousemove="activity"
    @focusin="activity"
    @click="popup = ''"
  >
    <section
      class="stage"
      :class="{ idle: !visible && playing && !status && !failure }"
    >
      <div class="screen" @click="p.toggle" @dblclick="fullscreen">
        <video ref="v" playsinline disablepictureinpicture></video
        ><canvas hidden ref="canvas"></canvas>
      </div>
      <div class="stage-top controls">
        <button @click="back" aria-label="返回"><ArrowLeft :size="26" /></button
        ><strong>{{ showTitle }}</strong
        ><span v-if="active">第 {{ active.index }} 集</span>
        <button class="pick" ref="toggleBtn" @click="panelToggle">
          <PanelRightClose v-if="shown && sideMode" :size="18" /><LayoutGrid
            v-else
            :size="18"
          />{{ shown && sideMode ? "收起选集" : "选集" }}
        </button>
      </div>
      <div v-if="err || failure" class="feedback" role="alert">
        <p>{{ err || failure }}</p>
        <button class="primary" @click="err ? load() : p.retry()">
          <RotateCcw :size="18" />重试</button
        ><button @click="back">返回选集</button>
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
        v-else-if="!playing"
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
              <component :is="settings.volume ? Volume2 : VolumeX" :size="22" />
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
          <button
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
        <small v-if="details?.meta.count"
          >{{ details.meta.status === "完结" ? "全" : "更新至" }}
          {{ details.meta.count }} 集</small
        ><button aria-label="关闭选集" @click="panelToggle"><X /></button>
      </div>
      <template v-if="details"
        ><div class="now">
          <b><AudioLines :size="18" /> 正在播放第 {{ active?.index }} 集</b>
          <button @click="saveShow(details.meta)">
            <Heart
              :size="17"
              :fill="library.saved[paths] ? 'currentColor' : 'none'"
            />{{ library.saved[paths] ? "已收藏" : "收藏" }}
          </button>
        </div>
        <Episodes
          :data="details"
          :current="active?.id"
          side
          @choose="choose($event)"
        />
        <div class="side-bottom">
          <RouterLink :to="'/series/' + paths"
            ><Info :size="18" />剧目详情</RouterLink
          ><RouterLink to="/history"><History :size="18" />观看历史</RouterLink>
        </div>
      </template>
    </aside>
  </main>
</template>
