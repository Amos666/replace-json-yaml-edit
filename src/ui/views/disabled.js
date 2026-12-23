/* views/disabled.js —— 四态（可用/禁用/进行中/失败）的禁用态渲染。 */
import {
  hitUris,
} from '../core/filters';

import {
  S,
} from '../core/state';

import {
  el,
} from '../core/util';

import {
  t,
} from '../core/i18n';

/* ── 四态：禁用 ─────────────────────────────────────────── */
// 只操作「本层标记为 busy」的元素，不触碰结构性禁用（🔒 徽标/不兼容快捷片）的 aria-disabled。
// 同时设置原生 disabled，阻止键盘对已聚焦控件的输入；title 仅在原本没有时补，避免覆盖既有 tooltip。

function markDisabled(c, on, reason) {
  if (on) {
    if (c.getAttribute('aria-disabled') !== 'true') {
      c.setAttribute('data-busy', '1');
      c.setAttribute('aria-disabled', 'true');
      if ('disabled' in c) c.disabled = true;
      if (!c.getAttribute('title')) { c.setAttribute('data-busy-title', '1'); c.setAttribute('title', reason); }
    }
  } else if (c.getAttribute('data-busy') === '1') {
    c.removeAttribute('aria-disabled'); c.removeAttribute('data-busy');
    if ('disabled' in c) c.disabled = false;
    if (c.getAttribute('data-busy-title') === '1') { c.removeAttribute('title'); c.removeAttribute('data-busy-title'); }
  }
}

function setSectionDisabled(secId, disabled, reason) {
  const sec = el(secId); if (!sec) return;
  sec.classList.toggle('is-disabled', disabled);
  const sbody = sec.querySelector('.sec-body');
  if (sbody) sbody.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  const head = sec.querySelector('.sec-head');
  if (head) {
    if (disabled) { if (!head.getAttribute('title')) { head.setAttribute('data-busy-title', '1'); head.setAttribute('title', reason); } }
    else if (head.getAttribute('data-busy-title') === '1') { head.removeAttribute('title'); head.removeAttribute('data-busy-title'); }
  }
  sec.querySelectorAll('.sec-head button, .sec-head input, .sec-head select, .sec-body button, .sec-body input, .sec-body select, .sec-body textarea, .sec-body [role="checkbox"], .step-footer button').forEach(function (c) {
    if (c.closest && c.closest('.batchbar')) return; // 批量条单独处理，避免两套逻辑互相覆盖
    markDisabled(c, disabled, reason);
  });
}

export function applyDisabled() {
  const busy = S.phase === 'applying';
  const busyReason = t('正在应用变更，请稍候');
  ['sec-instructions', 'sec-scope', 'sec-results'].forEach(function (id) { setSectionDisabled(id, busy, busyReason); });
  document.querySelectorAll('.toolbar .btn').forEach(function (b) { markDisabled(b, busy, busyReason); });
  const bar = document.querySelector('.batchbar');
  if (bar) {
    const noHits = hitUris().length === 0;
    const on = busy || noHits;
    const reason = busy ? busyReason : t('当前无命中文件，请先设置文件范围或放宽筛选条件');
    bar.querySelectorAll('.btn').forEach(function (b) { markDisabled(b, on, reason); });
  }
}
