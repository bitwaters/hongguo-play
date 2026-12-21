<script setup lang="ts">
import {
  computed,
  ref,
  shallowRef,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
  watch,
  nextTick,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  Search,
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
const params = { ...route.query } as Record<string, string>;
const keyword = ref(params.q || ""),
  historyOpen = ref(false),
  focusInput = ref<HTMLInputElement>(),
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
  ...channels.map(([g, t]) => ["/browse?genre=" + g, t]),
  ["/browse", "分类"],
  ["/rank", "排行榜"],
];
function isTab(url: string) {
  return browse
    ? url === (genre ? "/browse?genre=" + genre : "/browse")
    : path === url;
}
const boardTitle = computed(() =>
  board === "new" ? "新剧榜" : board === "collect" ? "收藏榜" : "热播榜",
);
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
      ? genres[genre || "short_play"] + " · " + boardTitle.value
      : past
        ? "观看历史"
        : saved
          ? "我的收藏"
          : search
            ? "“" + query.value + "” 的搜索结果"
            : picks
              ? "今日推荐"
              : genre
                ? genres[genre]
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
  home && featured.value
    ? (featured.value.genre ? genres[featured.value.genre] + " · " : "") +
      "今日精选"
    : "",
);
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
let refreshSeq = 0;
async function refreshHistory() {
  const generation = ++refreshSeq;
  const playback = openSeq;
  const ids = [
    ...new Set([
      ...log.value.slice(0, 8).map((x) => x.meta.id),
      ...favorites.value.slice(0, 6).map((x) => x.id),
    ]),
  ];
  for (const key of ids) {
    // Yield to a click and stop speculative work on a rate limit.
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (
      !active ||
      generation !== refreshSeq ||
      playback !== openSeq ||
      document.hidden
    )
      return;
    try {
      const result = await info(key);
      if (!active || generation !== refreshSeq || playback !== openSeq) return;
      lookup.value[key] = result;
    } catch (e) {
      if (
        e instanceof ApiError &&
        (e.retry || e.status === 429 || e.status === 403)
      )
        return;
      /* keep local history when offline */
    }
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
    } else if (!saved && !past) {
      if (picks) {
        const data = await api<Home>("home", "GET", undefined, signal);
        if (!signal.aborted) {
          results.value = data.batches.flat();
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
      for (const key of ["q", "status", "theme", "sort", "genre", "board"])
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
function enter() {
  const q = keyword.value.trim();
  if (!q) {
    focusInput.value?.focus();
    return;
  }
  historyOpen.value = false;
  void update((s) => {
    s.terms = [q, ...s.terms.filter((x) => x !== q)].slice(0, 20);
  });
  void router.push({ path: "/search", query: { q } });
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
function removeTerm(i?: number) {
  if (i === undefined && !confirm("清空搜索历史？")) return;
  void update((s) => {
    if (i === undefined) s.terms = [];
    else s.terms.splice(i, 1);
  });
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
  if (home || past || saved) void refreshHistory();
  nextTick(() => {
    if (focus?.isConnected) focus.focus({ preventScroll: true });
  });
});
function leave() {
  openSeq++;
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
    :class="{ 'has-hero': home || detail }"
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
            :class="{ selected: isTab(url) }"
            >{{ t }}</RouterLink
          >
        </nav>
        <div class="space"></div>
        <div class="find" @click.stop>
          <Search :size="18" /><input
            v-model="keyword"
            ref="focusInput"
            maxlength="60"
            placeholder="搜索短剧"
            type="text"
            aria-label="搜索短剧"
            @focus="historyOpen = true"
            @keydown.enter="!$event.isComposing && enter()"
            @keydown.esc="historyOpen = false"
          />
          <button
            v-if="keyword"
            aria-label="清除关键词"
            @click="
              keyword = '';
              focusInput?.focus();
            "
          >
            <X :size="17" />
          </button>
          <div
            class="search-history"
            v-if="historyOpen && library.terms.length"
          >
            <div>
              <b>搜索历史</b><button @click="removeTerm()">清空</button>
            </div>
            <div v-for="(t, i) in library.terms" :key="t">
              <button
                @click="
                  keyword = t;
                  enter();
                "
              >
                {{ t }}</button><button
                @click="removeTerm(i)"
                aria-label="删除搜索词"
              >
                <X :size="15" />
              </button>
            </div>
          </div>
        </div>
        <RouterLink to="/history" :class="{ current: past }"
          ><History :size="20" />观看历史</RouterLink
        >
        <RouterLink to="/favorites" :class="{ current: saved }"
          ><Heart :size="20" />收藏</RouterLink
        >
      </div>
    </header>
    <main class="wrap main-content">
      <template v-if="home || detail">
        <section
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
                  <button @click="watchItem(featured, undefined, true)">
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
          <section class="seasons" v-if="group.length">
            <div class="section-title">
              <h2>选季</h2>
              <small>已收录 {{ group.length }} 季</small>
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
                >第 {{ s.season }} 季<small v-if="s.count"
                  >{{ s.count }} 集</small
                ></RouterLink
              >
            </div>
          </section>
          <p class="season-status" v-else-if="seasonsLoading && meta?.season">
            正在查找其他季…
          </p>
          <button
            class="season-status"
            v-else-if="seasonsError"
            @click="retrySeasons"
          >
            重新查找其他季
          </button>
          <div class="section-title">
            <h2>选集</h2>
            <small>{{ text(details.meta) }}</small>
            <div class="space"></div>
            <small>━　已看　 <b>━</b>　正在看</small>
          </div>
          <Episodes
            :data="details"
            :current="target(details.meta).target?.id"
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
          :to="feed?.updating ? undefined : '/browse?view=picks'"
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
        <div class="page-title">
          <h1>{{ tab }}</h1>
          <small v-if="search || rank">{{
            rank
              ? "加载于 " + bottomTime
              : "已加载 " + results.length + " 部短剧"
          }}</small>
          <div class="space"></div>
          <button v-if="past && log.length" @click="historyClear">
            <Trash2 :size="17" />清空历史
          </button>
          <button
            v-if="search && library.terms.length"
            @click.stop="
              historyOpen = !historyOpen;
              focusInput?.focus();
            "
          >
            <History :size="16" />搜索历史<ChevronDown :size="13" />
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
          <small v-if="rank">{{
            genre === "comic_series" && board !== "collect"
              ? "漫剧榜单"
              : "按" +
                (board === "new"
                  ? "上架时间"
                  : board === "collect"
                    ? "收藏数"
                    : "热度") +
                "排序"
          }}</small>
        </div>
        <template v-if="past">
          <div class="filters">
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
            <article v-for="r in rows" :key="r.meta.id">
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
                    r.ended ? "已看完" : "剩余 " + clock(r.length - r.pos)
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
          <div
            class="filters"
            v-if="
              !saved && !rank && (filters.theme.length || filters.sort.length)
            "
          >
            <div class="chips" v-if="filters.theme.length">
              <button
                v-for="t in ['', ...filters.theme]"
                :key="t"
                :class="{ act: (params.theme || '') === t }"
                @click="filter('theme', t)"
              >
                {{ t || "全部" }}
              </button>
            </div>
            <div class="space"></div>
            <select
              v-show="filters[key].length"
              v-for="key in ['status', 'sort'] as const"
              :key="key"
              :aria-label="key === 'status' ? '更新状态' : '综合排序'"
              :value="params[key] || ''"
              @change="filter(key, ($event.target as HTMLSelectElement).value)"
            >
              <option value="">
                {{ key === "status" ? "更新状态" : "综合排序" }}
              </option>
              <option v-for="t in filters[key]" :key="t">{{ t }}</option>
            </select>
          </div>
          <Rail
            grid
            :rank="rank"
            :items="
              saved ? favorites.map((x) => lookup[x.id]?.meta || x) : searchList
            "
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
            {{ saved ? "还没有收藏的短剧" : "未找到匹配的短剧"
            }}<RouterLink to="/browse"
              >浏览分类 <ArrowRight :size="15"
            /></RouterLink>
          </div>
          <button
            v-if="!saved && !busy && !error && page !== null"
            class="more"
            @click="load"
          >
            加载更多<ChevronDown :size="16" />
          </button>
          <Rail
            v-if="search"
            title="你可能还喜欢"
            query="sort=最高热度"
            @play="watchItem"
            @go="go"
          />
        </template>
      </template>
    </main>
  </div>
</template>
