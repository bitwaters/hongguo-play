import { createHash } from "node:crypto";
export const hash = (v: string) => createHash("sha256").update(v).digest("hex");
export class Fault extends Error {
  status: number;
  code: string;
  delay?: number;
  constructor(status: number, code: string, message: string, delay?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.delay = delay;
  }
}
export const bad = () => new Fault(400, "BAD_INPUT", "请求参数有误");
export const unavailable = () =>
  new Fault(404, "NOT_FOUND", "内容或会话不存在");
export const denied = () => new Fault(403, "DENIED", "访问已失效，请重新验证");
export const limited = (ms = 2000) =>
  new Fault(429, "RATE_LIMITED", "当前请求较多，请稍后再试", ms);
export const number = (key: string, fallback: number, min = 1) => {
  const n = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(n) || n < min) throw Error("无效配置 " + key);
  return n;
};
export function issue(error: unknown) {
  if (error instanceof Fault) return error;
  if ((error as any)?.code === "ENOSPC")
    return new Fault(507, "NO_SPACE", "缓存空间不足");
  if ((error as any)?.code === "ERR_BVC2_ONLY")
    return new Fault(415, "UNSUPPORTED", "无兼容视频轨道");
  return new Fault(502, "SOURCE_ERROR", "暂时无法加载内容，请稍后再试");
}
export type MemoState = "fresh" | "expired" | "pending" | "hit";
export class Memo<T> {
  entries = new Map<
    string,
    { end: number; value: Promise<T>; pending: boolean }
  >();
  get(
    key: string,
    ttl: number,
    fn: () => Promise<T>,
    report?: (state: MemoState) => void,
  ) {
    const now = Date.now(),
      hit = this.entries.get(key);
    if (hit && hit.end > now) {
      report?.(hit.pending ? "pending" : "hit");
      return hit.value;
    }
    report?.(hit ? "expired" : "fresh");
    if (this.entries.size >= 500)
      this.entries.delete(this.entries.keys().next().value!);
    const value = fn().then(
      (data) => {
        const current = this.entries.get(key);
        if (current?.value === value) current.pending = false;
        return data;
      },
      (e) => {
        if (this.entries.get(key)?.value === value) this.entries.delete(key);
        throw e;
      },
    );
    this.entries.set(key, { end: now + ttl, value, pending: true });
    return value;
  }
}
