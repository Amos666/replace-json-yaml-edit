/* ui/host.js —— 宿主消息处理。
 * 唯一的「宿主数据 → 前端状态」入口；收到后只更新状态并触发视图刷新。 */
import {
  post,
} from '../core/api';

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
  migrateInstructions,
} from '../core/structSync';

import {
  migrateTextInstructions,
} from '../core/sedSync';

import {
  el,
} from '../core/util';

import {
  setLang,
  t,
} from '../core/i18n';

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
  showSettings,
} from '../views/shell';

import {
  announce,
  toast,
} from '../views/widgets';

import {
  showTemplates,
} from '../views/templates';

/* ── 消息处理 ───────────────────────────────────────────── */

export function onInit(p) {
  S.hasInit = true;
  // 0.2.18 中英文自适应：语言由宿主下发（auto=按 VS Code 环境语言解析），webview 只跟随。
  if (p.language) setLang(p.language);
  S.localePref = p.locale || 'auto';
  S.title = p.title || S.title;
  S.templates = Array.isArray(p.templates) ? p.templates : []; // 0.2.24 指令模板（宿主 globalState 下发）
  S.instructions = Array.isArray(p.instructions) ? p.instructions.map(normalizeIns) : [];
  migrateInstructions(); // 0.2.18 反馈：恢复表单 ⇄ 表达式镜像（表单权威，或纯脚本会话解析回表单）
  migrateTextInstructions(); // 0.2.21：恢复字面量 ⇄ sed 脚本镜像（同机制）
  S.selection = normalizeSelection(p.selection);
  // 多级筛选条件只存在前端：面板重开时优先保留本地持久化的条件，
  // 仅当本地完全没有条件时才采用宿主下发的 raw（兼容旧表达式）。
  // 0.2.30：filterReset = 本次 init 的条件来自刚导入的表达式集 → 本地条件让位，
  // 否则下面的 sendFilter 会把旧条件发回宿主，覆盖刚导入的过滤条件。
  if (p.filterReset || (!S.filter.rows.length && !S.filter.dirs.length && !S.filter.raw.trim())) {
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
  // 语言切换后宿主重发 init：若设置浮层正开着，重渲染其内容以刷新语言按钮选中态
  const sm = el('settings-modal');
  if (sm && !sm.hidden) showSettings();
  // 模板弹框同上：语言切换后重渲染，刷新清单文案
  const tm = el('tpl-modal');
  if (tm && !tm.hidden) showTemplates();
  // 面板重开时若恢复了持久化的过滤条件，补发一次 setFilter 触发宿主自动扫描，
  // 否则用户会看到「已恢复条件但树是空的」。filterReset（导入表达式集）时条件已是
  // 宿主刚下发的权威值，回发只会触发一次多余扫描，跳过。
  if (!p.filterReset && (S.filter.raw.trim() || S.filter.rows.length || S.filter.dirs.length)) sendFilter(true);
}

export function onTree(p) {
  if (!S.hasInit) return; // 初次扫描的 tree 早于 init 时丢弃，避免用空指令渲染
  if (Array.isArray(p.tree)) S.tree = p.tree;
  if (Array.isArray(p.flat)) S.flat = p.flat;
  bumpFlatVersion();
  // 0.2.14：正在查看的原始内容文件已不在扫描范围内 → 丢弃，回退到常规 diff 视图
  if (S.plainPreview && !S.flat.some(function (x) { return x.uri === S.plainPreview.uri; })) {
    S.plainPreview = null;
    if (!S.diffs.some(function (d) { return d.uri === S.activeDiff; })) S.activeDiff = null;
  }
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
  // 0.2.14：用户正双击查看的无改动文件（plainPreview）→ 保持显示其原始内容，
  // 指令命中它后自动切到 diff 对比；未点选任何文件时才回退到第一个 diff。
  const pf = S.plainPreview;
  if (pf && pf.uri === S.activeDiff && !S.diffs.some(function (d) { return d.uri === pf.uri; })) {
    S.activeDiff = pf.uri;
    renderInsStats();
    // 重新拉取（文件可能已落盘变化）；旧文本保留显示，避免闪烁
    post({ type: 'previewFile', uri: pf.uri, path: pf.path, into: 'results' });
    return;
  }
  S.plainPreview = null;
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
  S.errors.push({ message: p.message || t('发生错误'), detail: p.detail || '' });
  renderErrorStrip(); renderInstructions(); renderScopePreserve(); renderResults();
  announce(t('错误：{msg}', { msg: p.message || '' }));
}

/** 0.2.7 U0：侧栏点文件 → 切换右侧 Diff（纯 UI 导航，不改宿主状态）。 */
export function onFocusDiff(p) {
  const uri = p && p.uri;
  if (!uri) return;
  S.activeDiff = uri;
  persist();
  // 0.2.14：双击的文件没有表达式修改 → 结果预览区显示原始文件内容；
  // 命中了修改指令 → 显示修改前后对比（走既有 diff 渲染）。
  if (S.diffs.some(function (d) { return d.uri === uri; })) {
    S.plainPreview = null;
    renderResults();
    return;
  }
  const f = (S.flat || []).find(function (x) { return x.uri === uri; });
  S.plainPreview = { uri: uri, path: (f && f.path) || uri, text: '', truncated: false, error: '', loading: true };
  renderResults();
  post({ type: 'previewFile', uri: uri, path: S.plainPreview.path, into: 'results' });
}
