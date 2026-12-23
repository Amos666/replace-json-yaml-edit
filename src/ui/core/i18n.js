/* core/i18n.js —— Webview 侧翻译（0.2.18 中英文自适应）。
 *
 * 语言由宿主随 init 下发（payload.language：'zh' | 'en'），Webview 不自行探测；
 * 用户在设置浮层切换后宿主重发 init，这里 setLang 后整体重渲染。
 * 词典唯一来源 src/shared/i18nDict.ts（中文原文 → 英文），缺失 key 回退原文，
 * 因此新文案不需要等词典补全即可工作。
 */
import { EN } from '../../shared/i18nDict.ts';

let lang = 'zh';

export function setLang(l) { lang = l === 'en' ? 'en' : 'zh'; }
export function getLang() { return lang; }

/** 翻译：en 走词典，zh 原样；{x} 占位符用 params 替换。 */
export function t(s, params) {
  let out = lang === 'en' ? (Object.prototype.hasOwnProperty.call(EN, s) ? EN[s] : s) : s;
  if (params) {
    const ks = Object.keys(params);
    for (let i = 0; i < ks.length; i += 1) out = out.split('{' + ks[i] + '}').join(String(params[ks[i]]));
  }
  return out;
}

/** 静态 HTML（panel.html / sidebar.html）整体翻译：data-i18n=textContent / data-i18n-aria=aria-label / data-i18n-title=title / data-i18n-placeholder=placeholder。
 * 属性值必须是词典 key（中文原文）；带图标等子元素的按钮请在文本外套一层 <span data-i18n>，避免覆盖子节点。 */
export function translateStatic() {
  document.querySelectorAll('[data-i18n]').forEach(function (n) { n.textContent = t(n.getAttribute('data-i18n')); });
  document.querySelectorAll('[data-i18n-aria]').forEach(function (n) { n.setAttribute('aria-label', t(n.getAttribute('data-i18n-aria'))); });
  document.querySelectorAll('[data-i18n-title]').forEach(function (n) { n.setAttribute('title', t(n.getAttribute('data-i18n-title'))); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(function (n) { n.setAttribute('placeholder', t(n.getAttribute('data-i18n-placeholder'))); });
}
