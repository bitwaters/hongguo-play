<script setup lang="ts">
import {
  type ObjectDirective,
  computed,
  nextTick,
  onActivated,
  onMounted,
  onBeforeUnmount,
  ref,
} from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate } from "vue-router";
import {
  Play,
  Info,
  Heart,
  ChevronRight,
  ChevronLeft,
  RotateCcw,
} from "lucide-vue-next";
import { api, library, toggle, resume, clock } from "./data";
import { genres } from "../../../packages/contracts/index.ts";
import type {
  Catalog,
  Show,
  Details,
} from "../../../packages/contracts/index.ts";
const props = defineProps<{
  title?: string;
  lazy?: boolean;
  to?: string;
  query?: string;
  grid?: boolean;
  items?: Show[];
  wide?: boolean;
  rank?: boolean;
  busy?: boolean;
  details?: Record<string, Details>;
}>();
const emit = defineEmits<{ play: [s: Show]; go: [s: Show] }>();
const rail = ref<HTMLElement>(),
  local = ref<Show[]>([]),
  error = ref(false),
  loading = ref(false),
  failed = ref(new Set<string>());
// Some browsers start all 24 native lazy loads before the first scroll.
// Defer distant rows while keeping a small margin for smooth scrolling.
const covers =
  typeof IntersectionObserver === "undefined"
    ? undefined
    : new IntersectionObserver(
        (entries, observer) => {
          for (const { target, isIntersecting } of entries) {
            const image = target as HTMLImageElement;
            if (!isIntersecting || !image.isConnected || !image.dataset.cover)
              continue;
            observer.unobserve(image);
            image.src = image.dataset.cover;
          }
        },
        { rootMargin: "240px" },
      );
function observeCover(image: HTMLImageElement) {
  const url = image.dataset.cover;
  if (!url || image.getAttribute("src") === url) return;
  if (!covers || image.loading === "eager") {
    covers?.unobserve(image);
    image.src = url;
  } else {
    image.removeAttribute("src");
    covers.observe(image);
  }
}
const vCover: ObjectDirective<HTMLImageElement> = {
  mounted: observeCover,
  updated: observeCover,
  unmounted: (image) => covers?.unobserve(image),
};
onBeforeUnmount(() => covers?.disconnect());
// KeepAlive moves the element into a detached container. A browser can reset
// scrollLeft on detach, so capture it while the old route is still visible.
let offset = 0;
function rememberOffset() {
  if (!props.grid && rail.value) offset = rail.value.scrollLeft;
}
onBeforeRouteLeave(rememberOffset);
onBeforeRouteUpdate(rememberOffset);
onActivated(async () => {
  await nextTick();
  if (offset && !props.grid)
    rail.value?.scrollTo({ left: offset, behavior: "instant" });
});
const list = computed(() => props.items || local.value);
const last = (item: Show) =>
  resume(item, props.details?.[item.id]?.episodes).target;
const progress = (item: Show) =>
  library.value.progress[item.id]?.[last(item)?.id || ""];
const remaining = (item: Show) => {
  const p = progress(item);
  return p && !p.ended ? p.length - p.pos : last(item)?.duration;
};
const ctrl = new AbortController();
async function reload() {
  error.value = false;
  loading.value = true;
  try {
    local.value = (
      await api<Catalog>(
        "catalog?limit=14&" + props.query,
        "GET",
        undefined,
        ctrl.signal,
      )
    ).items;
  } catch {
    error.value = true;
  } finally {
    loading.value = false;
  }
}
onMounted(() => {
  if (props.query) void reload();
});
onBeforeUnmount(() => ctrl.abort());
function scroll(dir: number) {
  rail.value?.scrollBy({
    left: dir * rail.value.clientWidth,
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "instant"
      : "smooth",
  });
}
</script>
<template>
  <section class="rail" :class="{ grid, wide }">
    <div class="section-title" v-if="title">
      <h2>{{ title }}</h2>
      <div class="space"></div>
      <slot />
      <RouterLink v-if="to" :to="to"
        >{{ wide ? "全部历史" : "查看全部" }} <ChevronRight :size="15"
      /></RouterLink>
      <button aria-label="向左翻页" @click="scroll(-1)">
        <ChevronLeft :size="21" />
      </button>
      <button aria-label="向右翻页" @click="scroll(1)">
        <ChevronRight :size="21" />
      </button>
    </div>
    <div v-if="error" class="local-error">
      暂时无法加载 <button @click="reload"><RotateCcw :size="15" />重试</button>
    </div>
    <div
      class="tiles"
      ref="rail"
      @keydown.left="!grid && scroll(-1)"
      @keydown.right="!grid && scroll(1)"
    >
      <article
        class="tile"
        v-for="(item, i) in list"
        :key="item.id"
        :title="item.title"
      >
        <div class="art">
          <button
            class="cover"
            @click="wide ? emit('play', item) : emit('go', item)"
            :aria-label="item.title"
          >
            <img
              v-if="item.cover && !failed.has(item.id)"
              v-cover
              :data-cover="(wide && item.hero) || item.cover"
              :loading="!lazy && i < 7 ? 'eager' : 'lazy'"
              @error="failed.add(item.id)"
              alt=""
            />
            <strong v-else>{{ item.title }}</strong>
            <span v-if="!wide && item.count"
              >{{ item.status === "完结" ? "全 " : item.status ? "更新至 " : ""
              }}{{ item.count }} 集</span
            >
            <em v-if="item.genre && !wide" class="kind" :class="item.genre">{{
              genres[item.genre]
            }}</em>
            <em v-if="item.season && !wide" class="season-badge"
              >第 {{ item.season }} 季</em
            >
            <b v-if="rank">{{ i + 1 }}</b>
            <template v-if="wide"
              ><em><Play fill="white" :size="14" /></em
              ><span v-if="remaining(item)"
                >剩余 {{ clock(remaining(item)!) }}</span
              ><i
                v-if="progress(item) && !progress(item).ended"
                :style="{
                  width:
                    (100 * progress(item).pos) / progress(item).length + '%',
                }"
              ></i
            ></template>
          </button>
          <div class="tile-ops">
            <button @click="emit('play', item)" aria-label="播放短剧">
              <Play :size="17" fill="currentColor" />
            </button>
            <button @click="emit('go', item)" aria-label="查看详情">
              <Info :size="18" />
            </button>
            <button
              @click="toggle(item)"
              :aria-label="library.saved[item.id] ? '取消收藏' : '收藏短剧'"
            >
              <Heart
                :fill="library.saved[item.id] ? 'currentColor' : 'none'"
                :size="18"
              />
            </button>
          </div>
        </div>
        <div class="caption">
          <button @click="emit('go', item)">{{ item.title }}</button><small
            v-if="wide"
            >第 {{ last(item)?.index }} 集</small
          >
        </div>
        <small v-if="!wide">{{
          item.tags.slice(0, 2).join(" · ") || item.status
        }}</small>
      </article>
      <template v-if="busy || loading"
        ><div class="art skeleton" v-for="n in 7" :key="n"></div
      ></template>
    </div>
  </section>
</template>
