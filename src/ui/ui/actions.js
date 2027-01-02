/* ui/actions.js —— 主动动作（审阅流转、确认弹框、toast、目录菜单）。
 * 动作层可触发视图刷新，但不直接写视图状态字段。 */
import {
  post,
} from '../core/api';

import {
  selectedUris,
} from '../core/filters';

import {
  commitInstructions,
  flushPending,
  sendGlob,
  sendScope,
} from '../core/protocol';

import {
  S,
  persist,
  rt,
} from '../core/state';

import {
  el,
  esc,
  ic,
} from '../core/util';

import {
  t as tr,
} from '../core/i18n';

import {
  applyPolicyToActive,
  renderInstructions,
} from '../views/instructions';

import {
  renderScopePreserve,
} from '../views/scope';

import {
  announce,
  toast,
} from '../views/widgets';

export function tagList(key) {
  const p = String(key).split(':');
  if (p[0] === 'policy') return { arr: p[1] === 'exclude' ? S.customExclude : S.customInclude, commit: onPolicyChanged };
  if (p[0] === 'glob') return { arr: p[1] === 'exclude' ? S.selection.baseExclude : S.selection.baseInclude, commit: onGlobChanged };
  if (p[0] === 'ins') {
    const ins = S.instructions.find(function (i) { return i.id === p[1]; });
    if (ins) {
      if (ins.fileScope.mode !== 'custom') ins.fileScope = { mode: 'custom', include: [], exclude: [] };
      if (!Array.isArray(ins.fileScope.include)) ins.fileScope.include = [];
      if (!Array.isArray(ins.fileScope.exclude)) ins.fileScope.exclude = [];
      return {
        arr: p[2] === 'exclude' ? ins.fileScope.exclude : ins.fileScope.include,
        commit: function () { onInsScopeChanged(ins); },
      };
    }
  }
  return { arr: [], commit: function () {} };
}

function onPolicyChanged() {
  applyPolicyToActive();
  commitInstructions(true);
  renderScopePreserve();
  renderInstructions();
  persist();
}

function onGlobChanged() {
  S.globMode = 'edit'; S.customSelection = false;
  sendGlob();
  renderScopePreserve();
  persist();
}

function onInsScopeChanged(ins) {
  sendScope(ins);
  commitInstructions(true);
  renderInstructions();
  persist();
}

/* ── 审阅动作 / 批量二次确认 / toast ───────────────────── */

export function reviewAction(action) {
  const uri = S.review.item ? S.review.item.uri : undefined;
  const msg = { type: 'review', action: action };
  if (uri && (action === 'selectNext' || action === 'skip' || action === 'prev')) msg.uri = uri;
  post(msg);
}

export function toggleReviewCurrent() {
  const it = S.review.item; if (!it) return;
  const f = S.flat.find(function (x) { return x.uri === it.uri || x.path === it.path; });
  const checked = f ? !!f.checked : false;
  post({ type: 'select', uri: it.uri, checked: !checked });
  announce(checked ? tr('已取消选择当前项') : tr('已选择当前项'));
}

export function showConfirm(title, body, cb) {
  el('confirm-title').textContent = title;
  el('confirm-body').innerHTML = body;
  rt.confirmCallback = cb;
  el('confirm-modal').hidden = false;
  el('confirm-ok').focus();
}

export function hideConfirm() { el('confirm-modal').hidden = true; rt.confirmCallback = null; }

export function requestApply() {
  flushPending(); // 先把未落定的编辑交给宿主，再取当前范围/补丁
  const uris = selectedUris();
  if (!uris.length) { toast(tr('请先选择文件范围')); return; }
  const n = S.counts.changes || 0;
  // 0.1.4 反馈：应用不再弹「逐条列明细」确认框——文件多时根本核对不过来。
  // 点击即提交并保存：diff 明细已在第 ③ 步预览里可见，应用后可一键回退整体还原。
  post({ type: 'apply', uris: uris });
  toast(tr('正在应用 {n} 处变更（{f} 个文件）…', { n: n, f: uris.length }));
}

export function buildExpressionSet() {
  return {
    version: 3,
    name: 'Batch Replace 会话',
    // 0.2.30：根目录与过滤条件随集保存（宿主在导出时以权威值覆写）；文件勾选状态
    // （overrides）不保存——导入后文件按过滤条件呈现，用户点「全选过滤项」即可复现会话。
    scopeRoot: S.scopeRoot || '',
    selection: {
      include: S.selection.baseInclude.slice(),
      exclude: S.selection.baseExclude.slice(),
      treeFilter: S.filter.raw,
      overrides: { add: [], remove: [] },
    },
    instructions: S.instructions.map(function (i) { return JSON.parse(JSON.stringify(i)); }),
  };
}

/* ── 事件委托 ───────────────────────────────────────────── */

export function openDirMenu(anchor, path) {
  closeDirMenu();
  const m = document.createElement('div');
  m.className = 'dir-menu'; m.id = 'dir-menu'; m.setAttribute('role', 'menu');
  m.innerHTML =
    '<button type="button" role="menuitem" data-action="dir-op" data-op="selectDirHits" data-dir="' + esc(path) + '">' + ic('check-all') + ' ' + tr('仅勾选本目录命中项') + '</button>' +
    '<button type="button" role="menuitem" data-action="dir-op" data-op="deselectDirHits" data-dir="' + esc(path) + '">' + ic('circle-slash') + ' ' + tr('取消本目录命中项') + '</button>';
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, Math.max(0, window.innerWidth - 190)) + 'px';
  m.style.top = (r.bottom + 2) + 'px';
}

export function closeDirMenu() { const m = el('dir-menu'); if (m) m.remove(); }
