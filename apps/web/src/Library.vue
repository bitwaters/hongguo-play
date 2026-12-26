<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  shallowReactive,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  watch,
  nextTick,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  History,
  Heart,
  Play,
  Info,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Flame,
  X,
  Trash2,
  RotateCcw,
  ArrowRight,
  RefreshCw,
  Pause,
} from "lucide-vue-next";
import {
  api,
  ApiError,
  info,
  markPlayback,
  library,
  update,
  notice,
  clear,
  toggle,
  resume,
  clock,
} from "./data";
import type {
  Show,
  Catalog,
  Home,
  Details,
  Episode,
} from "../../../packages/contracts/index.ts";
import { genres, type Genre } from "../../../packages/contracts/index.ts";
import { useFront, useSeasons } from "./discovery";
import Episodes from "./Episodes.vue";
import SearchBox from "./SearchBox.vue";
import CatalogFilters from "./CatalogFilters.vue";
import Rail from "./Rail.vue";
const route = useRoute(),
  router = useRouter();
const path = route.path,
  detail = path.startsWith("/series/"),
  id = String(route.params.id || ""),
  home = path === "/",
  saved = path === "/favorites",
  past = path === "/history",
  rank = path === "/rank",
  search = path === "/search";
const params = shallowReactive({ ...route.query } as Record<string, string>);
watch(
  () => route.fullPath,
  () => {
    if (search && route.path === path && route.query.q === params.q) {
      for (const k of Object.keys(params))
        if (!(k in route.query)) delete params[k];
      Object.assign(params, route.query);
    }
  },
);
const historyOpen = ref(false),
  stuck = ref(false),
  expanded = ref(false);
const {
  feed,
  active: slide,
  batch,
  slides,
  move,
  hovered,
  paused,
  focused,
  failed,
  index,
  recommended,
  busy: frontBusy,
  error: frontError,
  refresh: refreshFront,
} = useFront(home, expanded);
const genre = Object.hasOwn(genres, params.genre)
  ? (params.genre as Genre)
  : undefined;
const board = params.board || "hot";
const picks = path === "/browse" && params.view === "picks";
const browse = path === "/browse" && !picks;
const offsets = ref("");
const channels = Object.entries(genres);
const results = shallowRef<Show[]>([]),
  meta = shallowRef<Show>(),
  episodes = shallowRef<Episode[]>(),
  filters = ref<Catalog["filters"]>({ theme: [], status: [], sort: [] });
const busy = ref(true),
  error = ref(""),
  page = ref<number | null>(0),
  selected = ref("全部"),
  bottomTime = ref(""),
  seen = ref(false);
const lookup = ref<Record<string, Details>>({});
const log = computed(() =>
  Object.values(library.value.recent).sort((a, b) => b.at - a.at),
);
const favorites = computed(() =>
  Object.values(library.value.saved)
    .sort((a, b) => b.at - a.at)
    .map((x) => x.meta),
);
const target = (row: Show) =>
  resume(lookup.value[row.id]?.meta || row, lookup.value[row.id]?.episodes);
const continued = computed(() =>
  log.value
    .map((x) => lookup.value[x.meta.id]?.meta || x.meta)
    .filter((x) => target(x).continue),
);
const {
  group,
  loading: seasonsLoading,
  error: seasonsError,
  refresh: retrySeasons,
} = useSeasons(meta);
const allSeasons = ref(false);
const seasonStrip = ref<HTMLElement>();
function locateSeason() {
  nextTick(() => {
    const strip = seasonStrip.value,
      chosen = strip?.querySelector<HTMLElement>(".on");
    if (strip && chosen)
      strip.scrollLeft =
        chosen.offsetLeft - (strip.clientWidth - chosen.offsetWidth) / 2;
  });
}
watch([group, allSeasons], locateSeason);
const featured = computed(() => (detail ? meta.value : slide.value));
const mediaError = ref(false);
watch(
  () => featured.value?.id,
  () => (mediaError.value = false),
);
const nav = [
  ["/", "首页"],
  ["/browse", "分类"],
  ["/rank", "排行榜"],
];
const details = computed(() =>
  meta.value && episodes.value
    ? { meta: meta.value, episodes: episodes.value }
    : undefined,
);
const query = computed(() => params.q || "");
const rails = computed(() => {
  const reserved = new Set(continued.value.map((s) => s.id));
  return (feed.value?.rows || [])
    .map((row) => ({
      ...row,
      items: row.items.filter((item) => !reserved.has(item.id)),
    }))
    .filter((row) => row.items.length);
});
const tab = computed(() =>
  home
    ? "首页"
    : rank
      ? "排行榜"
      : past
        ? "观看历史"
        : saved
          ? "我的收藏"
          : search
            ? "“" + query.value + "” 的搜索结果"
            : picks
              ? "今日推荐"
              : "分类",
);
const text = (s: Show) =>
  s.count
    ? (s.status === "完结" ? "全 " : s.status ? "更新至 " : "") +
      s.count +
      " 集"
    : "";
const searchList = computed(() => {
  const data = results.value.filter(
    (x) =>
      !search ||
      ((!params.theme || x.tags.includes(params.theme)) &&
        (!params.status || x.status === params.status)),
  );
  if (search && params.sort === "热度") data.sort((a, b) => b.plays - a.plays);
  if (search && params.sort === "集数")
    data.sort((a, b) => (b.count || 0) - (a.count || 0));
  return data;
});
const heat = computed(() =>
  home && featured.value?.genre ? genres[featured.value.genre] : "",
);
const currentEpisode = computed(() => {
  if (!details.value) return;
  if (
    params.episode &&
    details.value.episodes.some((e) => e.id === params.episode)
  )
    return params.episode;
  const last = library.value.recent[id];
  return last && !last.ended ? last.episode.id : undefined;
});
const byDate = computed(() => {
  const dates = new Map<string, typeof log.value>();
  const mid = new Date();
  mid.setHours(0, 0, 0, 0);
  for (const r of log.value) {
    const finished = !!target(r.meta).restart;
    if (
      (selected.value === "已看完" && !finished) ||
      (selected.value === "未看完" && finished)
    )
      continue;
    const key =
      r.at >= +mid
        ? "今天"
        : r.at >= +mid - 86400000
          ? "昨天"
          : new Date(r.at).toLocaleDateString("zh-CN");
    if (!dates.has(key)) dates.set(key, []);
    dates.get(key)!.push(r);
  }
  return [...dates];
});
let abort = new AbortController(),
  active = false,
  focus: HTMLElement | null = null;
function onScroll() {
  stuck.value = scrollY > 25;
  historyOpen.value = false;
}
// Only visible history and resume cards should compete with playback for directory work.
const content = ref<HTMLElement>();
const visibleRows = new Set<HTMLElement>();
const checked = new Set<string>();
let refreshing = false,
  generation = 0;
const visibility =
  home || past
    ? new IntersectionObserver((entries) => {
        for (const e of entries) {
          const row = e.target as HTMLElement;
          if (e.isIntersecting) visibleRows.add(row);
          else visibleRows.delete(row);
        }
        void refreshHistory();
      })
    : undefined;
function observeRows() {
  visibility?.disconnect();
  visibleRows.clear();
  if (active && visibility)
    content.value
      ?.querySelectorAll<HTMLElement>("[data-progress-id]")
      .forEach((row) => visibility.observe(row));
}
watch(
  () =>
    home
      ? continued.value.map((x) => x.id).join(",")
      : past
        ? byDate.value
            .flatMap(([, rows]) => rows.map((x) => x.meta.id))
            .join(",")
        : "",
  observeRows,
  { flush: "post" },
);
async function refreshHistory() {
  if (!active || refreshing || document.hidden) return;
  const playback = openSeq,
    turn = generation;
  refreshing = true;
  try {
    while (
      active &&
      turn === generation &&
      playback === openSeq &&
      !document.hidden
    ) {
      const key = Array.from(visibleRows, (row) => row.dataset.progressId).find(
        (id) => id && !checked.has(id),
      );
      if (!key) break;
      await new Promise((resolve) => setTimeout(resolve, 180));
      if (
        !active ||
        turn !== generation ||
        playback !== openSeq ||
        document.hidden
      )
        break;
      if (
        !Array.from(visibleRows).some((row) => row.dataset.progressId === key)
      )
        continue;
      checked.add(key);
      try {
        const result = await info(key);
        if (active && turn === generation && playback === openSeq)
          lookup.value[key] = result;
      } catch (e) {
        if (
          e instanceof ApiError &&
          (e.retry || e.status === 429 || e.status === 403)
        ) {
          visibility?.disconnect();
          break;
        }
      }
    }
  } finally {
    if (turn === generation) refreshing = false;
  }
}
async function load() {
  abort.abort();
  abort = new AbortController();
  const signal = abort.signal;
  busy.value = true;
  error.value = "";
  try {
    if (detail) {
      const current = await info(id, { refresh: true });
      if (signal.aborted) return;
      meta.value = current.meta;
      episodes.value = current.episodes;
      lookup.value[id] = current;
      if (params.episode) {
        await nextTick();
        document.getElementById("episodes")?.scrollIntoView({ block: "start" });
      }
    } else if (!saved && !past) {
      if (picks) {
        const data = await api<Home>("home", "GET", undefined, signal);
        if (!signal.aborted) {
          const index = Number(params.batch) || 0;
          const batches = data.batches.slice();
          if (batches[index]) batches.unshift(...batches.splice(index, 1));
          results.value = batches.flat();
          page.value = null;
          seen.value = !data.updating;
          if (data.updating) {
            const retry = window.setTimeout(() => {
              if (active && !signal.aborted) void load();
            }, 2500);
            signal.addEventListener("abort", () => clearTimeout(retry), {
              once: true,
            });
          }
        }
        return;
      }
      const q = new URLSearchParams();
      for (const key of search
        ? ["q"]
        : ["status", "theme", "sort", "genre", "board"])
        if (params[key]) q.set(key, params[key]);
      if (rank) {
        q.set("genre", genre || "short_play");
        q.set("ranking", "1");
        q.delete("board");
        if (genre === "comic_series" && board !== "collect")
          q.set("board", board === "new" ? "new" : "hot");
        else
          q.set(
            "sort",
            board === "new"
              ? "最新上架"
              : board === "collect"
                ? "最高收藏"
                : "最高热度",
          );
      }
      if (browse && !genre) {
        q.set("genre", "all");
        if (offsets.value) q.set("offsets", offsets.value);
      }
      q.set("cursor", String(page.value || 0));
      q.set("limit", "24");
      const result = await api<Catalog>(
        "catalog?" + q,
        "GET",
        undefined,
        signal,
      );
      if (signal.aborted) return;
      results.value = [
        ...new Map(
          [...results.value, ...result.items].map((x) => [x.id, x]),
        ).values(),
      ];
      filters.value = result.filters;
      offsets.value = result.offsets || "";
      if (search && !filters.value.theme.length) {
        const tags = [
          ...new Set(
            results.value.flatMap((x) => x.tags).filter((t) => t.length <= 5),
          ),
        ];
        const status = [
          ...new Set(results.value.map((x) => x.status).filter(Boolean)),
        ];
        filters.value = {
          theme: tags.slice(0, 12),
          status,
          sort: [
            "集数",
            ...(results.value.some((x) => x.plays > 0) ? ["热度"] : []),
          ],
        };
      }
      page.value = result.next;
      bottomTime.value = new Date().toLocaleTimeString("zh-CN", {
        hour: "2-digit",
        minute: "2-digit",
      });
    }
    seen.value = true;
  } catch (e) {
    if (!signal.aborted) error.value = (e as Error).message;
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}
function go(item: Show) {
  void router.push("/series/" + item.id);
}
let openSeq = 0;
async function watchItem(item: Show, episode?: Episode, reset = false) {
  const intent = ++openSeq,
    clicked = performance.now();
  try {
    const d = await info(item.id, { episode: episode?.id });
    if (!active || intent !== openSeq) return;
    lookup.value[item.id] = d;
    const r = resume(d.meta, d.episodes);
    const target = episode
      ? d.episodes.find((e) => e.id === episode.id)
      : reset
        ? d.episodes.find((x) => x.index === 1)
        : r.target;
    if (!target?.available) {
      notice.value = "当前剧集不可用，请重新选集";
      go(item);
      return;
    }
    markPlayback(item.id, target.id, clicked);
    void router.push({
      path: "/watch/" + item.id + "/" + target.id,
      query: reset || (!episode && r.restart) ? { start: "1" } : {},
    });
  } catch (e) {
    if (active && intent === openSeq) notice.value = (e as Error).message;
  }
}
function historyClear() {
  if (confirm("清空全部观看历史及播放进度？收藏和搜索记录会保留。"))
    void clear();
}
function resetFilters() {
  void router.replace({ path, query: search ? { q: params.q } : {} });
}
function filter(k: string, v: string) {
  const q = { ...params, [k]: v };
  if (!v) delete q[k];
  void router.replace({ path, query: q });
}
function fallback(e: Event) {
  (e.target as HTMLElement).style.visibility = "hidden";
}
function remember(e: Event) {
  focus = e.target as HTMLElement;
}
function cancel() {
  abort.abort();
  busy.value = false;
  error.value = "已取消加载";
}
onActivated(() => {
  active = true;
  historyOpen.value = false;
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();
  if (!home && (!seen.value || detail || picks)) void load();
  if (visibility) {
    checked.clear();
    nextTick(observeRows);
    document.addEventListener("visibilitychange", refreshHistory);
  }
  nextTick(() => {
    if (focus?.isConnected) focus.focus({ preventScroll: true });
  });
});
function leave() {
  openSeq++;
  generation++;
  refreshing = false;
  visibility?.disconnect();
  visibleRows.clear();
  document.removeEventListener("visibilitychange", refreshHistory);
  active = false;
  abort.abort();
  busy.value = false;
  window.removeEventListener("scroll", onScroll);
}
onDeactivated(leave);
onBeforeUnmount(leave);
</script>
<template>
  <div
    class="library"
    :class="{
      'has-hero': (home || detail) && (featured || (home ? frontBusy : busy)),
    }"
    @click="historyOpen = false"
    @focusin="remember"
  >
    <header class="nav" :class="{ solid: stuck || (!home && !detail) }">
      <div class="wrap nav-inner">
        <RouterLink class="logo" to="/" aria-label="红果短剧首页"
          ><span><Play fill="white" :size="18" /></span
          ><em>红果短剧</em></RouterLink
        >
        <nav>
          <RouterLink
            v-for="[url, t] of nav"
            :key="url"
            :to="url"
            exact-active-class="selected"
            >{{ t }}</RouterLink
          >
        </nav>
        <div class="space"></div>
        <SearchBox :initial="query" v-model="historyOpen" />
        <RouterLink to="/history" :class="{ current: past }"
          ><History :size="20" />观看历史</RouterLink
        >
        <RouterLink to="/favorites" :class="{ current: saved }"
          ><Heart :size="20" />收藏</RouterLink
        >
      </div>
    </header>
    <main ref="content" class="wrap main-content">
      <template v-if="home || detail">
        <section
          v-if="featured || (home ? frontBusy : busy)"
          class="hero"
          :class="{ detail }"
          @mouseenter="hovered = true"
          @mouseleave="hovered = false"
          @focusin="focused = true"
          @focusout="focused = false"
        >
          <template v-if="featured">
            <div
              class="billboard"
              :key="featured.id"
              :class="{ portrait: !featured.hero || mediaError }"
            >
              <img
                v-if="featured.cover && (!featured.hero || mediaError)"
                class="blur"
                :src="featured.cover"
                alt=""
              />
              <img
                :key="featured.id"
                class="feature-art"
                fetchpriority="high"
                :src="(!mediaError && featured.hero) || featured.cover"
                alt=""
                @error="
                  featured.hero && featured.cover && !mediaError
                    ? (mediaError = true)
                    : home && slides.length > 1
                      ? failed.add(featured.id)
                      : fallback($event)
                "
              />
            </div>
            <div class="hero-copy" :key="'copy-' + featured.id">
              <div v-if="heat" class="heat">
                <Flame fill="#ff374a" :color="'#ff374a'" :size="19" />{{ heat }}
              </div>
              <h1
                :class="{
                  long: featured.title.length > 6,
                  huge: featured.title.length > 13,
                }"
                :title="featured.title"
              >
                {{ featured.title }}
              </h1>
              <div class="facts">
                <span v-if="detail && featured.genre">{{
                  genres[featured.genre]
                }}</span>
                <span v-if="featured.count">{{ text(featured) }}</span><span
                  v-if="featured.tags.length"
                  >{{ featured.tags.slice(0, 3).join(" · ") }}</span
                ><span v-if="episodes?.[0]?.duration"
                  >每集约
                  {{ Math.max(1, Math.round(episodes[0].duration / 60000)) }}
                  分钟</span
                >
              </div>
              <button
                v-if="featured.intro"
                class="intro"
                :class="{ expanded }"
                @click="expanded = !expanded"
                :title="featured.intro"
              >
                {{ featured.intro }}
              </button>
              <div class="actions">
                <button class="primary" @click="watchItem(featured)">
                  <Play fill="currentColor" :size="22" />{{
                    target(featured).label
                  }}
                </button>
                <button v-if="home" class="secondary" @click="go(featured)">
                  <Info :size="22" />查看详情
                </button>
                <button
                  v-if="home"
                  class="heart-btn"
                  :aria-label="library.saved[featured.id] ? '取消收藏' : '收藏'"
                  @click="toggle(featured)"
                >
                  <Heart
                    :size="21"
                    :fill="library.saved[featured.id] ? '#ff384d' : 'none'"
                  />
                </button>
                <template v-else
                  ><button class="secondary" @click="toggle(featured)">
                    <Heart
                      :size="20"
                      :fill="library.saved[id] ? 'currentColor' : 'none'"
                    />{{ library.saved[id] ? "已收藏" : "收藏" }}
                  </button>
                  <button
                    v-if="target(featured).continue"
                    @click="watchItem(featured, undefined, true)"
                  >
                    <RotateCcw :size="17" />从头播放
                  </button></template
                >
              </div>
            </div>
          </template>
          <div
            v-else-if="home ? frontBusy : busy"
            class="hero-skeleton skeleton"
          ></div>
          <div v-if="home && slides.length > 1" class="spot-nav">
            <button @click="move(index - 1)" aria-label="上一张">
              <ChevronLeft :size="18" />
            </button>
            <button
              v-for="(s, i) in slides"
              :key="s.id"
              class="spot-dot"
              :aria-label="'切换到' + s.title"
              :aria-pressed="slide?.id === s.id"
              @click="move(i)"
            ></button>
            <button @click="move(index + 1)" aria-label="下一张">
              <ChevronRight :size="18" />
            </button>
            <button
              @click="paused = !paused"
              :aria-label="paused ? '自动轮播' : '暂停轮播'"
              class="auto-rotate"
            >
              <component :is="paused ? Play : Pause" :size="14" />
            </button>
          </div>
        </section>
        <section v-if="details" class="selection-main">
          <section
            class="seasons"
            v-if="group.length"
            :class="{ expanded: allSeasons }"
            @keydown.esc="allSeasons = false"
          >
            <button
              v-if="allSeasons"
              class="season-shade"
              aria-label="关闭选季"
              @click="allSeasons = false"
            ></button>
            <div class="section-title">
              <h2>选季</h2>
              <small>可选 {{ group.length }} 季</small>
              <div class="space"></div>
              <button v-if="group.length > 5" @click="allSeasons = !allSeasons">
                {{ allSeasons ? "收起" : "展开全部" }}<ChevronDown :size="15" />
              </button>
            </div>
            <div
              class="season-strip"
              ref="seasonStrip"
              :class="{ open: allSeasons }"
            >
              <RouterLink
                v-for="s in group"
                :key="s.id"
                :to="'/series/' + s.id"
                :class="{ on: id === s.id }"
                :title="s.title"
                :aria-current="id === s.id ? 'page' : undefined"
                >第 {{ s.season }} 季
                <small v-if="s.showTitle" class="season-title">{{
                  s.title
                }}</small>
                <small v-if="s.count">{{ s.count }} 集</small></RouterLink
              >
            </div>
            <small
              class="season-note"
              v-if="group.some((s, i) => s.season !== i + 1)"
              >仅显示已收录分集的季，保留原季号</small
            >
          </section>
          <p
            class="season-status reserved"
            v-else-if="seasonsLoading && meta?.season"
          >
            正在查找其他季…
          </p>
          <button
            class="season-status"
            v-else-if="seasonsError"
            @click="retrySeasons"
          >
            重新查找其他季
          </button>
          <p class="season-note" v-if="details.meta.staleAt" role="status">
            上游目录暂不可用，正在显示
            {{ new Date(details.meta.staleAt).toLocaleString() }} 的历史目录。
          </p>
          <p class="season-note" v-if="details.meta.partial" role="status">
            部分剧集缺失或集号待核实，已暂停自动连播。请选择可用集数。
          </p>
          <div id="episodes" class="section-title">
            <h2>选集</h2>
            <small>{{ text(details.meta) }}</small>
            <div class="space"></div>
            <small v-if="library.recent[id] || params.episode"
              >━　已看
              <template v-if="currentEpisode"
                >　<b>━</b>　{{
                  params.episode ? "已选择" : "上次观看"
                }}</template
              ></small
            >
          </div>
          <Episodes
            :data="details"
            :current="currentEpisode"
            @choose="watchItem(details!.meta, $event)"
          />
        </section>
      </template>
      <div class="local-error" v-if="error" role="alert">
        {{ error }}<button @click="load">重新加载</button>
      </div>
      <template v-if="home">
        <Rail
          v-if="continued.length"
          title="继续观看"
          to="/history"
          :items="continued"
          :details="lookup"
          wide
          @play="watchItem"
          @go="go"
        />
        <div class="local-error" v-if="frontError" role="alert">
          {{ frontError }}<button @click="refreshFront">重试</button>
        </div>
        <Rail
          v-if="recommended.length || frontBusy"
          title="今日推荐"
          :to="feed?.updating ? undefined : '/browse?view=picks&batch=' + batch"
          :items="recommended"
          :busy="frontBusy"
          :key="'picks' + batch"
          @play="watchItem"
          @go="go"
        >
          <button
            class="shuffle"
            v-if="feed && !feed.updating && feed.batches.length > 1"
            @click="batch = (batch + 1) % feed.batches.length"
          >
            <RefreshCw :size="15" />换一批
          </button>
        </Rail>
        <Rail
          v-for="row in rails"
          :key="row.title"
          :title="row.title"
          :to="row.to"
          :items="row.items"
          lazy
          @play="watchItem"
          @go="go"
        />
      </template>
      <template v-else-if="!detail">
        <div class="page-title" :class="{ searchTitle: search }">
          <h1>{{ tab }}</h1>
          <small v-if="search || rank">{{
            rank
              ? "加载于 " + bottomTime
              : "已加载 " +
                results.length +
                " 部" +
                (params.theme || params.status
                  ? " · 符合 " + searchList.length + " 部"
                  : "")
          }}</small>
          <div class="space"></div>
          <button v-if="past && log.length" @click="historyClear">
            <Trash2 :size="17" />清空历史
          </button>
        </div>
        <div v-if="browse || rank" class="choice-row">
          <div class="chips">
            <button
              v-if="browse"
              :class="{ act: !genre }"
              @click="filter('genre', '')"
            >
              全部剧种
            </button>
            <button
              v-for="[g, t] in channels"
              :key="g"
              :class="{ act: (genre || (rank ? 'short_play' : '')) === g }"
              @click="filter('genre', g)"
            >
              {{ t }}
            </button>
          </div>
          <div v-if="rank" class="chips">
            <button
              v-for="[k, label] in [
                ['hot', '热播榜'],
                ['new', '新剧榜'],
                ['collect', '收藏榜'],
              ]"
              :key="k"
              :class="{ act: board === k }"
              @click="filter('board', k)"
            >
              {{ label }}
            </button>
          </div>
          <details v-if="rank" class="rank-note">
            <summary>榜单说明</summary>
            <small>{{
              genre === "comic_series" && board !== "collect"
                ? "上游漫剧榜单"
                : "按" +
                  (board === "new"
                    ? "上架时间"
                    : board === "collect"
                      ? "收藏数"
                      : "热度") +
                  "排序"
            }}</small>
          </details>
        </div>
        <template v-if="past">
          <div class="filters history-filters" aria-label="按整剧进度筛选">
            <button
              v-for="t in ['全部', '未看完', '已看完']"
              :key="t"
              @click="selected = t"
              :class="{ act: selected === t }"
            >
              {{ t }}
            </button>
          </div>
          <section
            v-for="[date, rows] in byDate"
            :key="date"
            class="history-day"
          >
            <h3>{{ date }}</h3>
            <article
              v-for="r in rows"
              :key="r.meta.id"
              :data-progress-id="r.meta.id"
            >
              <button class="still" @click="watchItem(r.meta)">
                <img
                  :src="lookup[r.meta.id]?.meta.cover || r.meta.cover"
                  @error="fallback"
                  alt=""
                /><i :style="{ width: (100 * r.pos) / r.length + '%' }"></i>
              </button>
              <div class="hist-text">
                <button @click="go(r.meta)">{{ r.meta.title }}</button><span
                  >第 {{ r.episode.index }} 集</span
                ><small
                  >已看 {{ clock(r.pos) }} / {{ clock(r.length) }}　·　{{
                    r.ended
                      ? target(r.meta).restart
                        ? "整剧已看完"
                        : "本集已看完"
                      : "剩余 " + clock(r.length - r.pos)
                  }}</small
                >
              </div>
              <time
                >{{
                  new Date(r.at).toLocaleTimeString("zh-CN", {
                    hour: "2-digit",
                    minute: "2-digit",
                  })
                }}
                观看</time
              >
              <button class="resume" @click="watchItem(r.meta)">
                <Play :size="15" fill="currentColor" />{{
                  target(r.meta).label
                }}
              </button>
              <button aria-label="移除历史" @click="clear(r.meta.id)">
                <X :size="19" />
              </button>
            </article>
          </section>
          <p v-if="!byDate.length" class="empty">暂无符合条件的观看历史</p>
        </template>
        <template v-else>
          <CatalogFilters
            v-if="search || browse"
            :filters="filters"
            :params="params"
            @change="filter"
            @reset="resetFilters"
          />
          <Rail
            grid
            :rank="rank"
            :saved="saved"
            :items="saved ? favorites : searchList"
            :busy="busy"
            @play="watchItem"
            @go="go"
          />
          <div v-if="busy" class="empty">
            <button @click="cancel">取消加载</button>
          </div>
          <div
            v-else-if="!error && !(saved ? favorites : searchList).length"
            class="empty"
          >
            {{
              saved
                ? "还没有收藏的短剧"
                : search && page !== null
                  ? "已加载的结果中暂无匹配"
                  : "未找到匹配的短剧"
            }}<RouterLink
              v-if="!browse && (!search || page === null)"
              to="/browse"
              >浏览分类 <ArrowRight :size="15"
            /></RouterLink>
          </div>
          <button
            v-if="!saved && !busy && !error && page !== null"
            class="more"
            @click="load"
          >
            {{
              search && (params.theme || params.status)
                ? "继续查找"
                : "加载更多"
            }}<ChevronDown :size="16" />
          </button>
          <Rail
            v-if="search && page === null && !busy && !error"
            :exclude="results"
            title="热门短剧"
            query="sort=最高热度"
            @play="watchItem"
            @go="go"
          />
        </template>
      </template>
    </main>
  </div>
</template>
