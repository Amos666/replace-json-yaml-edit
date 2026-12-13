/* core/util.js —— 纯工具（HTML 转义、codicon、DOM 取元素、ID 生成、防抖）。
 * 无状态、无业务判断，可被任意层引用。 */
/* ── 工具 ─────────────────────────────────────────────── */

export function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function el(id) { return document.getElementById(id); }

export function ic(name, extra) {
  return '<span class="codicon codicon-' + name + (extra ? ' ' + extra : '') + '" aria-hidden="true"></span>';
}

export function uid() { return 'i' + Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-4); }

export const timers = {};

export function debounce(key, ms, fn) { clearTimeout(timers[key]); timers[key] = setTimeout(fn, ms); }
