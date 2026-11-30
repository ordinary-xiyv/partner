import { message as staticMessage } from 'antd';
import type { MessageInstance } from 'antd/es/message/interface';

/**
 * 全局消息提示。
 * 页面内禁止直接 import { message } from 'antd'，统一走这里，便于后续接入 i18n。
 *
 * 关于为什么要 bind：
 * antd 的静态 `message.xxx` 拿不到 ConfigProvider 的主题上下文，
 * 暗色模式下会弹出一块白底提示，控制台还会警告
 * 「Static function can not consume context like dynamic theme」。
 * ThemeProvider 内部会调用 bindMessage(useApp().message) 换成带上下文的实例，
 * 之后这里所有调用都走实例方法。
 */
let bound: MessageInstance | null = null;

/** 由 ThemeProvider 在 AntdApp 内部调用，接管消息实例 */
export function bindMessage(api: MessageInstance | null): void {
  bound = api;
}

export const notify = {
  success(content: string) {
    void (bound ?? staticMessage).success(content);
  },
  error(content: string) {
    void (bound ?? staticMessage).error(content);
  },
  warning(content: string) {
    void (bound ?? staticMessage).warning(content);
  },
  info(content: string) {
    void (bound ?? staticMessage).info(content);
  },
};

export function notifyApiSuccess(text = '操作成功') {
  notify.success(text);
}

/**
 * ★ 同一条错误只提示一次。
 *
 * 背景（2026-11-30 修的「划拨额度弹两条一模一样的红条」）：
 * 请求层 `request()` 在失败时已经 `notify.error` 过一次，页面 catch 里
 * 为了覆盖「自己构造的错误」（表单校验、金额越界）又调了 `notifyApiError`，
 * 于是后端失败的错误被弹了两遍 —— 两条文案完全相同，用户以为是两个问题。
 *
 * 为什么不去删页面里那 35 处 `notifyApiError`：
 * 这些调用点里有一半传的是**本地构造的 Error**（不走网络、请求层不会提示），
 * 删掉就等于这些错误静默失败。改成在这里按「错误对象」去重：
 * 同一个 err 实例第二次出现直接跳过，页面自己的 Error 仍然正常弹。
 *
 * 用 WeakSet 而不是比文案：两条不同的失败恰好文案相同
 * （比如连续两次拿余额都超时）也应该各提示一次，那是两次操作。
 * WeakSet 只按对象身份，不阻止 GC（错误对象弹完就可以回收）。
 */
const notifiedErrors = new WeakSet<object>();

export function notifyApiError(err: unknown, fallback = '操作失败'): void {
  const key = typeof err === 'object' && err !== null ? err : null;
  if (key && notifiedErrors.has(key)) return;
  if (key) notifiedErrors.add(key);
  notify.error(extractErrorMessage(err) || fallback);
}

/** 从 axios 错误 / 后端响应体中尽力提取可读文案 */
export function extractErrorMessage(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  const anyErr = err as {
    message?: string;
    response?: { data?: { message?: string; error?: { message?: string } } };
  };
  const fromBody = anyErr.response?.data?.message || anyErr.response?.data?.error?.message;
  if (typeof fromBody === 'string' && fromBody.trim()) return fromBody;
  if (typeof anyErr.message === 'string' && anyErr.message.trim()) return anyErr.message;
  return '';
}
