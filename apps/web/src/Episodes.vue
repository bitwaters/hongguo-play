<script setup lang="ts">
import { ref, computed, watch, nextTick } from "vue";
import { ArrowDownUp, AudioLines, Check, LocateFixed } from "lucide-vue-next";
import type { Details, Episode } from "../../../packages/contracts/index.ts";
import { library } from "./data";
const props = defineProps<{
  data: Details;
  current?: string;
  side?: boolean;
}>();
const emit = defineEmits<{ choose: [ep: Episode] }>();
const reverse = ref(false),
  group = ref(0),
  grid = ref<HTMLElement>();
const sections = computed(() => {
  const eps = props.data.episodes;
  const groups = [];
  for (let n = 0; n < eps.length; n += 40) groups.push(eps.slice(n, n + 40));
  return groups;
});
const visible = computed(() => {
  const rows = sections.value[group.value] || [];
  return reverse.value ? [...rows].reverse() : rows;
});
function locate(focus = false) {
  group.value = Math.max(
    0,
    sections.value.findIndex((eps) => eps.some((e) => e.id === props.current)),
  );
  if (focus)
    nextTick(() =>
      grid.value?.querySelector<HTMLButtonElement>(".chosen")?.focus(),
    );
}
watch(
  () => [props.current, props.data],
  () => locate(),
  { immediate: true },
);
const marks = computed(() => library.value.progress[props.data.meta.id] || {});
</script>
<template>
  <div class="selection">
    <div class="groups">
      <div class="groups-inner">
        <button
          :class="{ on: group === i }"
          v-for="(eps, i) in sections"
          :key="i"
          @click="group = i"
        >
          {{ eps[0].index }} – {{ eps.at(-1)?.index }}
        </button>
      </div>
      <button class="order" @click="reverse = !reverse">
        <ArrowDownUp :size="16" />{{ reverse ? "倒序" : "正序" }}
      </button>
    </div>
    <div class="episodes" ref="grid">
      <button
        v-for="ep in visible"
        :key="ep.id || ep.index"
        :disabled="!ep.available"
        :aria-label="
          '第 ' + ep.index + ' 集' + (marks[ep.id]?.ended ? ' 已看完' : '')
        "
        :title="ep.available ? ep.title : '本集不可用'"
        :class="{ chosen: ep.id === current, seen: marks[ep.id]?.ended }"
        @click="emit('choose', ep)"
      >
        <AudioLines v-if="ep.id === current" :size="15" /><Check
          v-else-if="marks[ep.id]?.ended"
          :size="12"
        />{{ ep.index }}
        <i
          v-if="marks[ep.id]"
          :style="{
            width:
              (marks[ep.id].ended
                ? 100
                : (100 * marks[ep.id].pos) / marks[ep.id].length) + '%',
          }"
        ></i>
      </button>
    </div>
    <div v-if="side" class="legend">
      <small>━　已看　 <b>━</b>　正在看</small
      ><button @click="locate(true)">
        <LocateFixed :size="16" />定位当前集
      </button>
    </div>
  </div>
</template>
