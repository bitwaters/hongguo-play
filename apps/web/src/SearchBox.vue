<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { Search, X } from "lucide-vue-next";
import { library, update } from "./data";
const props = defineProps<{ initial: string }>();
const router = useRouter(),
  keyword = ref(props.initial),
  focusInput = ref<HTMLInputElement>();
const historyOpen = defineModel<boolean>({ required: true });
function blur(e: FocusEvent) {
  if (
    !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)
  )
    historyOpen.value = false;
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
function removeTerm(i?: number) {
  if (i === undefined && !confirm("清空搜索历史？")) return;
  void update((s) => {
    if (i === undefined) s.terms = [];
    else s.terms.splice(i, 1);
  });
}
</script>
<template>
  <div
    class="find"
    @click.stop
    @keydown.esc="historyOpen = false"
    @focusout="blur"
  >
    <Search :size="18" /><input
      v-model="keyword"
      ref="focusInput"
      maxlength="60"
      placeholder="搜索短剧"
      type="text"
      aria-label="搜索短剧"
      @focus="historyOpen = true"
      @click="historyOpen = true"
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
    <div class="search-history" v-if="historyOpen && library.terms.length">
      <div><b>搜索历史</b><button @click="removeTerm()">清空</button></div>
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
</template>
