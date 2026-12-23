/**
 * 宿主侧 i18n（0.2.18）：通知/输入框/错误提示等宿主文案的中英文自适应。
 *
 * - 词典唯一来源：src/shared/i18nDict.ts（中文原文 → 英文译文）。
 * - 语言偏好持久化在 globalState 的 LOCALE_KEY，'auto' 跟随 vscode.env.language。
 * - 解析结果只可能是 'zh' | 'en'，由控制器 setHostLocale 写入模块态后随 init 下发；
 *   宿主任意模块可直接 import { ht } 翻译，无需层层传参。
 * - Webview 侧见 src/ui/core/i18n.js（同一词典）。
 */
import { EN } from './i18nDict.ts';

export type LocalePref = 'auto' | 'zh' | 'en';
export type Locale = 'zh' | 'en';

export const LOCALE_KEY = 'structedit.locale';

let hostLocale: Locale = 'zh';
let hostPref: LocalePref = 'auto';

/** 'auto' 时按 VS Code 环境语言解析：en* → 英文，其余 → 中文。 */
export function resolveLocale(pref: LocalePref | undefined, envLanguage: string | undefined): Locale {
  if (pref === 'zh') return 'zh';
  if (pref === 'en') return 'en';
  return /^en\b/i.test(String(envLanguage || '')) ? 'en' : 'zh';
}

export function normalizePref(v: unknown): LocalePref {
  return v === 'zh' || v === 'en' ? v : 'auto';
}

export function setHostLocale(l: Locale): void { hostLocale = l; }
export function getHostLocale(): Locale { return hostLocale; }
export function setLocalePref(p: LocalePref): void { hostPref = p; }
export function getLocalePref(): LocalePref { return hostPref; }

function interpolate(s: string, params?: Record<string, string | number>): string {
  if (!params) return s;
  let out = s;
  for (const k of Object.keys(params)) out = out.split('{' + k + '}').join(String(params[k]));
  return out;
}

/** 宿主翻译：en 走词典（缺失回退原文），zh 原样返回；{x} 占位符用 params 替换。 */
export function ht(s: string, params?: Record<string, string | number>): string {
  return interpolate(hostLocale === 'en' ? (EN[s] ?? s) : s, params);
}
