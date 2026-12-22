import { createApp } from "vue";
import { createRouter, createWebHistory } from "vue-router";
import { initialize } from "./data";
import App from "./App.vue";
import Library from "./Library.vue";
import Watch from "./Watch.vue";
import "./style.css";
const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/watch/:show/:episode", component: Watch },
    ...[
      "/",
      "/search",
      "/browse",
      "/rank",
      "/favorites",
      "/history",
      "/series/:id",
    ].map((path) => ({ path, component: Library })),
    { path: "/:rest(.*)*", redirect: "/" },
  ],
  scrollBehavior(to, from, saved) {
    if (!saved && to.hash === "#episodes") return false;
    if (
      !saved &&
      to.path === "/search" &&
      from.path === to.path &&
      to.query.q === from.query.q
    )
      return false;
    return new Promise((resolve) =>
      setTimeout(() => resolve(saved || { top: 0 }), 60),
    );
  },
});
initialize().then(() => createApp(App).use(router).mount("#app"));
