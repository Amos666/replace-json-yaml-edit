/* views/widgets.js —— 通用 HTML 片段生成（纯视图，无业务判断）。 */
import {
  el,
  esc,
  ic,
} from '../core/util';
import {
  t,
} from '../core/i18n';

/* ── 小组件 HTML ───────────────────────────────────────── */

export function skeletonHtml(n) {
  let s = '<div class="state-skeleton" aria-hidden="true">';
  for (let i = 0; i < n; i++) s += '<div class="skel-line" style="width:' + (70 + ((i * 13) % 28)) + '%"></div>';
  return s + '</div>';
}

export function emptyState(icon, text, actionLabel, action) {
  return '<div class="state-empty">' +
    '<span class="codicon codicon-' + icon + ' empty-icon" aria-hidden="true"></span>' +
    '<span class="empty-text">' + esc(text) + '</span>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="' + action + '">' + esc(actionLabel) + '</button>' +
    '</div>';
}

export function panelHtml(ico, title, body) {
  return '<div class="panel"><div class="panel-head"><span>' + ic(ico) + ' ' + esc(title) + '</span></div>' +
    '<div class="panel-body">' + body + '</div></div>';
}

export function errBox(msg) {
  return '<div class="state-error">' + ic('error') +
    '<div class="err-line">' + esc(msg) + '</div>' +
    '<div class="state-actions">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="retry-scan">' + ic('refresh') + ' ' + t('重试扫描') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="help">' + ic('question') + ' ' + t('查看帮助') + '</button>' +
    '</div></div>';
}

export function highlight(text, ranges) {
  text = String(text || '');
  if (!Array.isArray(ranges) || !ranges.length) return esc(text);
  const segs = ranges.slice().sort(function (a, b) { return a[0] - b[0]; });
  let out = '', pos = 0;
  segs.forEach(function (r) {
    let s = Math.max(0, Math.min(r[0], text.length));
    let e = Math.max(s, Math.min(r[1], text.length));
    if (s > pos) out += esc(text.slice(pos, s));
    out += '<span class="hit">' + esc(text.slice(s, e)) + '</span>';
    pos = Math.max(pos, e);
  });
  if (pos < text.length) out += esc(text.slice(pos));
  return out;
}

let toastTimer = null;

export function toast(msg) {
  const box = el('toast'); box.textContent = msg; box.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(function () { box.hidden = true; }, 2600);
  announce(msg);
}

export function announce(msg) { const l = el('live'); if (l) l.textContent = msg; }
