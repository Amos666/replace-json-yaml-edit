/* core/state.js —— 前端状态与纯计算辅助。
 *
 * S 是「前端自有状态」（输入态 + 视图态），与宿主下发的扫描结果严格分开：
 * 扫描结果（tree/flat/counts/diff/报告）一律由宿主消息写入，本文件不自行推算。
 *
 * rt 是跨模块共享的可变运行时对象。之所以不用 `export let`：ESM 的 import
 * 绑定是只读的，导入方无法赋值，因此把需要跨模块改写的变量收敛到一个 holder，
 * 统一以 `rt.xxx` 形式读写，保证「谁改的、谁负责」清晰可查。
 */
export const rt = {
  flatByPath: Object.create(null),
  flatVersion: 0,
  visCache: { key: '', value: [] },
  hitCache: { key: '', value: new Set() },
  selCache: { key: '', version: -1, value: [] },
  dirStats: Object.create(null),
  confirmCallback: null,
};

import {
  vscode,
} from './api';

import {
  uid,
} from './util';

import {
  t,
} from './i18n';

/* ── 状态 ─────────────────────────────────────────────── */

const PREFS = ['targetFormat', 'extPolicy', 'customInclude', 'customExclude', 'view',
  'onlyApplicable', 'onlyHits', 'showAll', 'expanded', 'activeDiff', 'globMode',
  'activeInstructionId', 'filter'];

export function zeroCounts() {
  return { changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0, scanned: 0, total: 0 };
}

export const S = {
  hasInit: false,
  title: 'Batch Replace for JSON & YAML',
  phase: 'input',
  counts: zeroCounts(),
  instructions: [],
  targetFormat: 'json',                 // 'json' | 'yaml' | 'sed' —— 新建指令默认值（UI-only）
  extPolicy: 'all',                    // 'all' | 'custom' —— 新建文本指令默认 fileScope（UI-only）
  customInclude: [],
  customExclude: [],
  filter: {
    raw: '', include: [], exclude: [], view: 'tree',
    rows: [],          // 多级筛选条件行 [{id,dim,op,value}]
    dirs: [],          // 目录层级下钻链（逐级聚焦）
    mode: 'and',       // 条件行之间 AND / OR
    onlySelected: false,
    advanced: false,
  },
  view: 'tree',
  onlyApplicable: false,
  onlyHits: false,
  showAll: false,
  selection: {
    baseInclude: [], baseExclude: [],
    treeFilter: { raw: '', include: [], exclude: [], view: 'tree' },
    overrides: { add: [], remove: [] },
  },
  candidateExtensions: [],
  equivalentGlob: [],
  tree: [],
  flat: [],
  expanded: {},
  diffs: [],
  activeDiff: null,
  report: null,
  review: { active: false, index: 0, total: 0, item: null, message: '' },
  errors: [],
  globMode: 'edit',                    // 'edit' | 'summary'
  customSelection: false,
  activeInstructionId: null,
  // 瞬态（不持久化）
  scopeEditId: null,
  diffTextMode: false,
  diffOnlyFailed: false, // 0.2.7 P2 F9：仅看失败
  diffIgnoreWs: false,   // 0.2.7 P2 F10：忽略空白
  focusPath: null,
  globExpanded: false,              // 等效 glob 面板纯 UI 折叠态（不影响 globMode/customSelection 语义）
  step: 1,                          // 三步向导：① 选择文件 ② 编辑值 ③ 预览并应用（不持久化）
  moreOpen: false,                  // 第①步「更多」高级选项折叠态
  previewUri: '',                   // 双击预览弹框当前文件
  insSubMode: 'form',
  textSubMode: 'literal',            // 0.2.9 文本二级模式 literal/sed               // 0.2.7 P3：结构化二级模式 form/expr
  exprEditId: '',                   // 0.2.6 当前展开「表达式/条件」高级区的指令 id
  pvView: 'text',                    // 0.2.6 预览弹框视图：text=源码 / structure=节点路径树
  pvNodes: [],                      // 0.2.6 预览弹框的节点路径清单
  plainPreview: null,               // 0.2.14 双击无改动文件：结果预览区显示的原始内容 {uri,path,text,truncated,error}
  scopeRoot: null,                  // 扫描根目录（null = VS Code 打开的工作区；由宿主 init/state 下发）
  canUndo: false,                     // 是否存在可回退的上次应用快照
  undoFiles: 0,                       // 可回退的文件数
  localePref: 'auto',                 // 0.2.18 界面语言偏好（auto|zh|en）；宿主是唯一真相，init 下发
  templates: [],                      // 0.2.24 用户指令模板；宿主 globalState 持久化，init 下发、saveTemplates 回写
  tplEditId: '',                      // 模板弹框里正在重命名的模板 id（瞬态）
};

export function persist() {
  try { const o = {}; PREFS.forEach(function (k) { o[k] = S[k]; }); vscode.setState(o); } catch (e) {}
}

/** 文件列表或勾选态变化时递增，用于失效前端派生缓存。 */

export function bumpFlatVersion() {
  rt.flatVersion += 1;
  rt.visCache = { key: '', value: [] };
  rt.hitCache = { key: '', value: new Set() };
  rt.selCache = { key: '', version: -1, value: [] };
}

export function rebuildMaps() {
  rt.flatByPath = Object.create(null);
  S.flat.forEach(function (f) { rt.flatByPath[f.path] = f; });
}

/* ── 归一化 ───────────────────────────────────────────── */

export function normalizeFilter(f) {
  f = f || {};
  var rows = Array.isArray(f.rows) ? f.rows.map(function (r) {
    return {
      id: (r && typeof r.id === 'string') ? r.id : uid(),
      dim: (r && (r.dim === 'ext' || r.dim === 'state')) ? r.dim : 'path',
      op: (r && r.op === 'exclude') ? 'exclude' : 'include',
      value: (r && typeof r.value === 'string') ? r.value : '',
    };
  }) : [];
  return {
    raw: typeof f.raw === 'string' ? f.raw : '',
    include: Array.isArray(f.include) ? f.include.slice() : [],
    exclude: Array.isArray(f.exclude) ? f.exclude.slice() : [],
    view: f.view === 'flat' ? 'flat' : 'tree',
    rows: rows,
    dirs: Array.isArray(f.dirs) ? f.dirs.filter(function (d) { return typeof d === 'string' && d; }).slice() : [],
    mode: f.mode === 'or' ? 'or' : 'and',
    onlySelected: !!f.onlySelected,
    advanced: !!f.advanced,
  };
}

export function normalizeSelection(s) {
  s = s || {}; const ov = s.overrides || {};
  return {
    baseInclude: Array.isArray(s.baseInclude) ? s.baseInclude.slice() : [],
    baseExclude: Array.isArray(s.baseExclude) ? s.baseExclude.slice() : [],
    treeFilter: normalizeFilter(s.treeFilter),
    overrides: {
      add: Array.isArray(ov.add) ? ov.add.slice() : [],
      remove: Array.isArray(ov.remove) ? ov.remove.slice() : [],
    },
  };
}

export function normalizeIns(i) {
  const o = Object.assign({ id: uid(), enabled: true, engine: 'structured', fileScope: null }, i || {});
  if (!o.id) o.id = uid();
  delete o.format;
  // 结构化指令不区分 JSON/YAML：解析器按文件扩展名选，用户勾选哪些结构化文件就改哪些
  if (o.engine === 'structured') o.fileScope = { mode: 'structured' };
  else if (!o.fileScope || o.fileScope.mode !== 'all' && o.fileScope.mode !== 'custom') o.fileScope = { mode: 'all' };
  return o;
}

export function curEngine() { return S.targetFormat === 'sed' ? 'text' : 'structured'; }

export function policyScope() {
  if (S.extPolicy !== 'custom') return { mode: 'all' };
  return { mode: 'custom', include: S.customInclude.slice(), exclude: S.customExclude.slice() };
}

export function scopeText(fs) {
  fs = fs || { mode: 'all' };
  if (fs.mode === 'structured') return '*.json, *.jsonc, *.yaml, *.yml';
  if (fs.mode === 'all') return t('全部类型');
  const inc = fs.include || [], exc = fs.exclude || [];
  return t('自定义: {inc}', { inc: inc.length ? inc.join(', ') : t('（空=全部）') }) + (exc.length ? t(' · 排除 {exc}', { exc: exc.join(', ') }) : '');
}

/** 扫描根目录徽标：过长路径只保留末三段（完整路径在 title 里）。 */

export function shortRoot(p) {
  const parts = String(p).split('/').filter(Boolean);
  return parts.length <= 3 ? String(p) : '…/' + parts.slice(-3).join('/');
}

export function ariaChecked(v) { return v === 'mixed' ? 'mixed' : (v ? 'true' : 'false'); }

// 启动即恢复持久化偏好（模块加载副作用，全 Webview 仅此一处）
try {
  const saved = vscode.getState();
  if (saved && typeof saved === 'object') {
    PREFS.forEach(function (k) { if (Object.prototype.hasOwnProperty.call(saved, k)) S[k] = saved[k]; });
  }
} catch (e) { /* getState 不可用时用默认值 */ }
