import {
  ref,
  shallowRef,
  computed,
  watch,
  onActivated,
  onDeactivated,
  onBeforeUnmount,
} from "vue";
import type { Ref } from "vue";
import type { Home, Show, Season } from "../../../packages/contracts/index.ts";
import { api, library, resume } from "./data";

const pending = new Map<string, Promise<Season[]>>();
export function useSeasons(show: Ref<Show | undefined>) {
  const group = shallowRef<Season[]>([]),
    loading = ref(false),
    error = ref(false),
    active = ref(false);
  function fetchList(id: string) {
    let current = pending.get(id);
    if (!current) {
      current = api<{ items: Season[] }>("series/" + id + "/seasons")
        .then((r) => r.items)
        .finally(() => pending.delete(id));
      pending.set(id, current);
    }
    return current;
  }
  let generation = 0;
  async function refresh() {
    const id = show.value?.id,
      n = ++generation;
    if (!id) return;
    loading.value = true;
    error.value = false;
    try {
      const list = await fetchList(id);
      if (n === generation) group.value = list;
    } catch {
      if (n === generation) error.value = true;
    } finally {
      if (n === generation) loading.value = false;
    }
  }
  watch(
    () => [show.value?.id, active.value] as const,
    ([id, opened], _, cleanup) => {
      generation++;
      loading.value = false;
      group.value = [];
      error.value = false;
      if (!id || !opened) return;
      if (show.value?.season) {
        void refresh();
        return;
      }
      const t = window.setTimeout(refresh, 700);
      cleanup(() => clearTimeout(t));
    },
    { immediate: true },
  );
  onActivated(() => (active.value = true));
  onDeactivated(() => (active.value = false));
  return { group, loading, error, refresh };
}
export function useFront(enabled: boolean, expanded: Ref<boolean>) {
  const feed = shallowRef<Home>(),
    index = ref(0),
    batch = ref(0),
    hovered = ref(false),
    focused = ref(false),
    paused = ref(false);
  const error = ref(""),
    busy = ref(false),
    failed = ref(new Set<string>());
  const slides = computed(
    () => feed.value?.slides.filter((s) => !failed.value.has(s.id)) || [],
  );
  const active = computed(
    () => slides.value[index.value % slides.value.length],
  );
  const recommended = computed(() => {
    const pool = feed.value?.batches[batch.value] || [];
    const finished = (s: Show) => {
      const state = resume(library.value.recent[s.id]?.meta || s);
      return state.restart ? 2 : state.continue ? 1 : 0;
    };
    return [...pool].sort((a, b) => finished(a) - finished(b));
  });
  let tick = 0,
    poll = 0,
    refreshTimer = 0,
    last = 0,
    alive = false,
    abort: AbortController | undefined;
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  function move(n: number) {
    if (!slides.value.length) return;
    expanded.value = false;
    index.value = (n + slides.value.length) % slides.value.length;
    schedule();
  }
  function schedule() {
    clearTimeout(tick);
    if (
      !alive ||
      paused.value ||
      focused.value ||
      hovered.value ||
      expanded.value ||
      document.hidden ||
      reduced.matches ||
      slides.value.length < 2
    )
      return;
    tick = window.setTimeout(() => move(index.value + 1), 6000);
  }
  watch([slides, focused, hovered, expanded, paused], schedule);
  watch(active, () => {
    if (!alive || slides.value.length < 2) return;
    const next = slides.value[(index.value + 1) % slides.value.length];
    const img = new Image();
    img.fetchPriority = "low";
    img.src = next.hero || next.cover;
  });
  async function refresh() {
    if (!alive || busy.value || document.hidden) return;
    abort = new AbortController();
    const signal = abort.signal;
    busy.value = true;
    error.value = "";
    try {
      const update = await api<Home>("home", "GET", undefined, signal);
      if (signal.aborted) return;
      const changed =
        feed.value?.day !== update.day || feed.value?.slot !== update.slot;
      if (changed) {
        index.value = 0;
        failed.value.clear();
        expanded.value = false;
      }
      if (
        feed.value?.day !== update.day ||
        batch.value >= update.batches.length
      )
        batch.value = 0;
      feed.value = update;
      last = Date.now();
      clearTimeout(poll);
      if (update.updating) poll = window.setTimeout(refresh, 2200);
    } catch (e) {
      if (!signal.aborted) error.value = (e as Error).message;
    } finally {
      if (!signal.aborted) busy.value = false;
    }
  }
  function check() {
    if (
      !document.hidden &&
      (feed.value?.updating ||
        Date.now() - last >= 7200000 ||
        (feed.value && feed.value.slot !== Math.floor(Date.now() / 7200000)))
    )
      void refresh();
    schedule();
  }
  function leave() {
    if (!enabled) return;
    alive = false;
    abort?.abort();
    busy.value = false;
    clearInterval(refreshTimer);
    clearTimeout(poll);
    clearTimeout(tick);
    document.removeEventListener("visibilitychange", check);
    reduced.removeEventListener("change", schedule);
  }
  onActivated(() => {
    if (!enabled) return;
    alive = true;
    hovered.value = focused.value = false;
    document.addEventListener("visibilitychange", check);
    reduced.addEventListener("change", schedule);
    check();
    refreshTimer = window.setInterval(check, 60000);
  });
  onDeactivated(leave);
  onBeforeUnmount(leave);
  return {
    feed,
    active,
    batch,
    slides,
    move,
    hovered,
    paused,
    focused,
    failed,
    index,
    recommended,
    busy,
    error,
    refresh,
  };
}
