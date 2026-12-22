<script setup lang="ts">
import { notice } from "./data";
</script>
<template>
  <RouterView v-slot="{ Component, route }">
    <KeepAlive :max="8"
      ><component
        :is="Component"
        :key="
          route.path.startsWith('/watch/')
            ? 'watch'
            : route.path === '/search'
              ? JSON.stringify(['search', route.query.q])
              : route.fullPath
        "
    /></KeepAlive>
  </RouterView>
  <div v-if="notice" class="toast" role="status">
    {{ notice }} <button @click="notice = ''">知道了</button>
  </div>
</template>
