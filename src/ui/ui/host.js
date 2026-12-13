/* ui/host.js —— 宿主消息处理。
 * 唯一的「宿主数据 → 前端状态」入口；收到后只更新状态并触发视图刷新。 */
import {
  sendFilter,
} from '../core/protocol';

import {
  S,
  bumpFlatVersion,
  normalizeFilter,
  normalizeIns,
  normalizeSelection,
  persist,
  zeroCounts,
} from '../core/state';

import {
  el,
} from '../core/util';

import {
  applyDisabled,
} from '../views/disabled';

import {
  renderInsStats,
  renderInstructions,
} from '../views/instructions';

import {
  renderResults,
} from '../views/results';

import {
  renderScopePreserve,
} from '../views/scope';

import {
  renderAll,
  renderBottomBar,
  renderErrorStrip,
  renderOverview,
  renderReview,
  renderWizard,
} from '../views/shell';

import {
  announce,
  toast,
} from '../views/widgets';

/* ── 消息处理 ───────────────────────────────────────────── */

export function onInit(p) {
  S.hasInit = true;
  S.title = p.title || S.title;
  S.instructions = Array.isArray(p.instructions) ? p.instructions.map(normalizeIns) : [];
  S.selection = normalizeSelection(p.selection);
  // 多级筛选条件只存在前端：面板重开时优先保留本地持久化的条件，
  // 仅当本地完全没有条件时才采用宿主下发的 raw（兼容旧表达式）。
  if (!S.filter.rows.length && !S.filter.dirs.length && !S.filter.raw.trim()) {
    S.filter = normalizeFilter(p.filter);
  }
  S.view = S.filter.view;
  S.candidateExtensions = p.candidateExtensions || [];
  S.equivalentGlob = Array.isArray(p.equivalentGlob) ? p.equivalentGlob : [];
  S.tree = Array.isArray(p.tree) ? p.tree : [];
  S.flat = Array.isArray(p.flat) ? p.flat : [];
  bumpFlatVersion();
  S.counts = p.counts || zeroCounts();
  S.phase = p.phase || 'input';
  S.scopeRoot = ('scopeRoot' in p) ? (p.scopeRoot || null) : null;
  S.customSelection = (S.selection.overrides.add.length + S.selection.overrides.remove.length) > 0;
  S.globMode = S.customSelection ? 'summary' : 'edit';
  if (!S.activeInstructionId || !S.instructions.some(function (i) { return i.id === S.activeInstructionId; })) {
    S.activeInstructionId = S.instructions.length ? S.instructions[0].id : null;
  }
  el('app-title').textContent = S.title;
  document.title = S.title;
  persist();
  renderAll();
  // 面板重开时若恢复了持久化的过滤条件，补发一次 setFilter 触发宿主自动扫描，
  // 否则用户会看到「已恢复条件但树是空的」。
  if (S.filter.raw.trim() || S.filter.rows.length || S.filter.dirs.length) sendFilter(true);
}

export function onTree(p) {
  if (!S.hasInit) return; // 初次扫描的 tree 早于 init 时丢弃，避免用空指令渲染
  if (Array.isArray(p.tree)) S.tree = p.tree;
  if (Array.isArray(p.flat)) S.flat = p.flat;
  bumpFlatVersion();
  if (p.counts) S.counts = p.counts;
  if (p.candidateExtensions) S.candidateExtensions = p.candidateExtensions;
  if (Array.isArray(p.equivalentGlob)) S.equivalentGlob = p.equivalentGlob;
  renderOverview(); renderScopePreserve(); renderResults(); renderBottomBar(); renderWizard(); applyDisabled();
}

export function onState(p) {
  S.phase = p.phase || S.phase;
  if (p.counts) S.counts = p.counts;
  // 扫描根目录变化（选目录 / 恢复工作区根）→ 重渲染第 ① 步的根目录行
  if ('scopeRoot' in p) {
    const next = p.scopeRoot || null;
    if (next !== S.scopeRoot) { S.scopeRoot = next; renderScopePreserve(); }
  }
  if (p.message) toast(p.message);
  renderOverview(); renderBottomBar(); renderWizard(); applyDisabled();
}

export function onPreview(p) {
  S.diffs = Array.isArray(p.diffs) ? p.diffs : [];
  if (!S.diffTextMode && (!S.activeDiff || !S.diffs.some(function (d) { return d.uri === S.activeDiff; }))) {
    S.activeDiff = S.diffs.length ? S.diffs[0].uri : null;
    persist();
  }
  renderResults(); renderInsStats();
}

export function onReview(p) {
  S.review = { active: !!p.active, index: p.index || 0, total: p.total || 0, item: p.item || null, message: p.message || '' };
  renderReview(); renderBottomBar(); renderScopePreserve();
}

export function onReport(p) { S.report = p; S.phase = 'report'; renderResults(); renderBottomBar(); renderOverview(); }

export function onUndoState(p) {
  S.canUndo = !!p.available;
  S.undoFiles = p.files || 0;
  renderBottomBar();
}

export function onError(p) {
  S.errors.push({ message: p.message || '发生错误', detail: p.detail || '' });
  renderErrorStrip(); renderInstructions(); renderScopePreserve(); renderResults();
  announce('错误：' + (p.message || ''));
}

/** 0.2.7 U0：侧栏点文件 → 切换右侧 Diff（纯 UI 导航，不改宿主状态）。 */
export function onFocusDiff(p) {
  const uri = p && p.uri;
  if (!uri) return;
  S.activeDiff = uri;
  persist();
  renderResults();
}
