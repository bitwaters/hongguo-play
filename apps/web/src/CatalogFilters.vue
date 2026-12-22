<script setup lang="ts">
import {
  ref,
  watch,
  computed,
  onActivated,
  onMounted,
  onBeforeUnmount,
} from "vue";
import type { Catalog } from "../../../packages/contracts/index.ts";
const props = defineProps<{
  filters: Catalog["filters"];
  params: Record<string, string>;
}>();
const emit = defineEmits<{ change: [key: string, value: string]; reset: [] }>();
const filter = (key: string, value: string) => emit("change", key, value);
const expanded = ref(false),
  overflow = ref(false),
  chips = ref<HTMLElement>();
const filtered = computed(
  () =>
    !!(
      props.params.theme ||
      props.params.status ||
      props.params.sort ||
      props.params.genre
    ),
);
function reveal() {
  const row = chips.value;
  if (!row || !row.clientWidth || expanded.value) return;
  overflow.value = row.scrollWidth > row.clientWidth + 1;
  const chosen = row.querySelector(".act");
  if (chosen)
    row.scrollLeft +=
      chosen.getBoundingClientRect().left -
      row.getBoundingClientRect().left -
      (row.clientWidth - chosen.clientWidth) / 2;
}
const resize = new ResizeObserver(reveal);
watch(
  chips,
  (el) => {
    resize.disconnect();
    if (el) resize.observe(el);
  },
  { flush: "post" },
);
watch([expanded, () => props.params.theme, () => props.filters], reveal, {
  flush: "post",
});
onMounted(reveal);
onActivated(reveal);
onBeforeUnmount(() => resize.disconnect());
</script>
<template>
  <div
    class="filters catalog-filters"
    v-if="filters.theme.length || filters.sort.length || filtered"
  >
    <div v-if="filters.theme.length" class="themes">
      <div ref="chips" class="chips" :class="{ expanded }">
        <button
          v-for="t in ['', ...filters.theme]"
          :key="t"
          :class="{ act: (params.theme || '') === t }"
          @click="filter('theme', t)"
        >
          {{ t || "全部" }}
        </button>
      </div>
      <button
        v-if="overflow || expanded"
        class="expand-themes"
        @click="expanded = !expanded"
        :aria-expanded="expanded"
      >
        {{ expanded ? "收起" : "展开" }}
      </button>
    </div>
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
    <button v-if="filtered" class="reset" @click="emit('reset')">重置</button>
  </div>
</template>
