import { ref, watch, type Ref } from "vue";

// Fallback for unprepared transitions. Hold a copy of the last frame until the replacement actually renders.
export function useHandoff(
  frame: Ref<boolean>,
  status: Ref<string>,
  failure: Ref<string>,
) {
  const still = ref<HTMLCanvasElement>();
  const switching = ref(false);
  const indicator = ref<"hidden" | "icon" | "label">("hidden");
  let timer = 0;
  function finish() {
    clearTimeout(timer);
    switching.value = false;
    indicator.value = "hidden";
    if (still.value && !still.value.hidden) {
      still.value.hidden = true;
      still.value.width = still.value.height = 1;
    }
  }
  function begin(video: HTMLVideoElement, canvas?: HTMLCanvasElement) {
    const target = still.value;
    // Rapid skips retain the last valid picture, never the intermediate blank player.
    if (frame.value && target) {
      const source = canvas && !canvas.hidden ? canvas : video;
      const w =
        source instanceof HTMLVideoElement ? source.videoWidth : source.width;
      const h =
        source instanceof HTMLVideoElement ? source.videoHeight : source.height;
      if (w && h) {
        const scale = Math.min(1, 1280 / Math.max(w, h));
        try {
          target.width = Math.round(w * scale);
          target.height = Math.round(h * scale);
          const ctx = target.getContext("2d");
          if (ctx) {
            ctx.drawImage(source, 0, 0, target.width, target.height);
            target.hidden = false;
          }
        } catch {
          target.hidden = true;
        }
      }
    }
    clearTimeout(timer);
    switching.value = true;
    indicator.value = "hidden";
    timer = window.setTimeout(() => {
      indicator.value = "icon";
      timer = window.setTimeout(() => (indicator.value = "label"), 1250);
    }, 250);
  }
  watch([frame, failure, status, switching], ([ready, error, text]) => {
    if (switching.value && (ready || error || /点击|重试|失败|离线/.test(text)))
      finish();
  });
  return { still, begin, finish, switching, indicator };
}
