/* views/scope.js —— 文件范围区（筛选器 + 文件树）渲染。纯视图。 */
import {
  composeRaw,
  filterSummary,
  isLocked,
  lockBadgeHtml,
  lockedByPath,
  rowMatches,
  selectedUris,
  validateGlob,
  viewSelectState,
  visibleFlat,
  whitelistText,
} from '../core/filters';

import {
  S,
  ariaChecked,
  rebuildMaps,
  rt,
  shortRoot,
} from '../core/state';

import {
  el,
  esc,
  ic,
} from '../core/util';

import {
  t,
} from '../core/i18n';

import {
  applyDisabled,
} from './disabled';

import {
  tagEditor,
} from './tags';

import {
  emptyState,
  errBox,
  highlight,
  skeletonHtml,
} from './widgets';

/* ── 文件范围区（§8.10）渲染 ────────────────────────────── */

function policyTextHtml() {
  const mode = S.extPolicy;
  return '<div class="panel policy">' +
    '<div class="panel-head"><span>' + ic('globe') + ' ' + t('扩展名策略（文本 sed）') + '</span></div>' +
    '<div class="panel-body">' +
    '<div class="policy-radios">' +
    '<label class="radio"><input type="radio" name="policy-mode" data-action="policy-mode" data-mode="all" ' + (mode === 'all' ? 'checked' : '') + '> ' + t('全部类型（不过滤）') + '</label>' +
    '<label class="radio"><input type="radio" name="policy-mode" data-action="policy-mode" data-mode="custom" ' + (mode === 'custom' ? 'checked' : '') + '> ' + t('自定义') + '</label>' +
    '</div>' +
    (mode === 'all'
      ? '<div class="sec-note">' + t('当前作用于全部文件类型，二进制/非 UTF-8 会自动跳过。切换「自定义」可指定扩展名/文件名与排除项。') + '</div>'
      : '<div class="tag-line"><span class="tag-label">' + t('包含') + '</span>' + tagEditor('policy:include', S.customInclude, t('py / .env / Dockerfile / *.tf*，回车添加')) + '</div>' +
        '<div class="tag-line"><span class="tag-label">' + t('排除') + '</span>' + tagEditor('policy:exclude', S.customExclude, t('*.min.js / *.lock，回车添加')) + '</div>') +
    '</div></div>';
}

function filterEchoHtml() {
  const raw = composeRaw();
  if (!raw) return t('已解析：') + '<span class="k">' + t('（无筛选条件，显示全部候选文件）') + '</span>';
  const parts = raw.split(/\s+/).filter(Boolean).map(function (tok) {
    if (tok[0] === '!' || tok[0] === '-') return '¬ ' + esc(tok.slice(1) || tok);
    return esc(tok);
  });
  const v = validateGlob(raw);
  return (v.ok ? t('已解析：') : t('glob 语法错误：')) + '<span class="k">' + parts.join(' ∧ ') + '</span>' +
    (v.ok ? '' : ' — ' + esc(v.msg));
}

export function renderFilterEcho() {
  const n = el('filter-echo'); if (!n) return;
  const ok = validateGlob(composeRaw()).ok;
  n.classList.toggle('is-invalid', !ok);
  n.innerHTML = filterEchoHtml();
  const fi = el('filter-input');
  if (fi) {
    fi.classList.toggle('is-invalid', !ok);
    if (!ok) fi.setAttribute('aria-invalid', 'true'); else fi.removeAttribute('aria-invalid');
  }
}

function crumbHtml() {
  var dirs = S.filter.dirs;
  var out = '<div class="filter-levels" role="group" aria-label="' + t('目录层级筛选') + '">' +
    '<span class="fl-label">' + ic('list-tree') + ' ' + t('层级') + '</span>' +
    '<button type="button" class="crumb' + (dirs.length ? '' : ' is-active') + '" data-action="filter-crumb" data-index="-1" title="' + t('显示全部目录层级') + '">' + t('全部') + '</button>';
  dirs.forEach(function (d, i) {
    var name = d.split('/').pop() || d;
    out += '<span class="crumb-sep" aria-hidden="true">/</span>' +
      '<button type="button" class="crumb' + (i === dirs.length - 1 ? ' is-active' : '') + '" data-action="filter-crumb" data-index="' + i + '" title="' + esc(d) + '">' + esc(name) + '</button>';
  });
  out += (dirs.length ? '<button type="button" class="btn btn-sec btn-sm" data-action="filter-crumb-clear" title="' + t('清除目录层级聚焦') + '">' + ic('clear-all') + ' ' + t('清除层级') + '</button>' : '') +
    '<span class="fl-tip">' + t('点树中目录的 {ico} 可逐级聚焦', { ico: ic('target') }) + '</span></div>';
  return out;
}

function condRowHtml(row) {
  var dims = [['path', t('路径 / 名称')], ['ext', t('扩展名')], ['state', t('状态')]];
  var ops = [['include', t('包含')], ['exclude', t('排除')]];
  var states = [['selected', t('已勾选')], ['hits', t('有命中')], ['applicable', t('适用指令')]];
  var count = S.flat.filter(function (f) { return rowMatches(f, row); }).length;
  var valueCtrl;
  if (row.dim === 'state') {
    valueCtrl = '<select class="cond-value" id="cv-' + esc(row.id) + '" data-filter-field="value" data-id="' + esc(row.id) + '" aria-label="' + t('状态条件值') + '">' +
      states.map(function (o) { return '<option value="' + o[0] + '"' + (row.value === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>';
  } else {
    valueCtrl = '<input class="cond-value" id="cv-' + esc(row.id) + '" type="text" data-filter-field="value" data-id="' + esc(row.id) + '" value="' + esc(row.value) + '" placeholder="' +
      esc(row.dim === 'ext' ? t('yaml 或 yaml,yml') : t('子串 / glob，如 conf 或 *.yaml')) + '" aria-label="' + t('筛选条件值') + '" autocomplete="off" spellcheck="false">';
  }
  return '<div class="filter-cond-row" data-id="' + esc(row.id) + '">' +
    '<select class="cond-dim" id="cd-' + esc(row.id) + '" data-filter-field="dim" data-id="' + esc(row.id) + '" aria-label="' + t('筛选维度') + '">' +
    dims.map(function (o) { return '<option value="' + o[0] + '"' + (row.dim === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
    '<select class="cond-op" id="co-' + esc(row.id) + '" data-filter-field="op" data-id="' + esc(row.id) + '" aria-label="' + t('包含或排除') + '">' +
    ops.map(function (o) { return '<option value="' + o[0] + '"' + (row.op === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
    valueCtrl +
    '<span class="cond-count" title="' + t('该条件单独命中的文件数') + '">' + t('命中 <b>{n}</b>', { n: count }) + '</span>' +
    '<button type="button" class="icon-btn" data-action="filter-row-del" data-id="' + esc(row.id) + '" aria-label="' + t('删除此条件') + '" title="' + t('删除此条件') + '">' + ic('close') + '</button>' +
    '</div>';
}

function advancedFilterHtml() {
  var fl = S.filter;
  var n = fl.rows.filter(function (r) { return r.value.trim(); }).length;
  var open = fl.advanced || n > 0;
  return '<div class="filter-advanced">' +
    '<div class="fa-head">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="filter-advanced" aria-expanded="' + open + '" title="' + t('展开/收起多级筛选条件') + '">' +
    ic('filter') + ' ' + t('多级筛选') + (n ? ' <span class="fa-badge">' + n + '</span>' : '') + ' ' + ic(open ? 'chevron-down' : 'chevron-right') + '</button>' +
    '<div class="seg" role="group" aria-label="' + t('条件之间的逻辑关系') + '">' +
    '<button type="button" class="seg-btn" data-action="filter-mode" data-mode="and" aria-pressed="' + (fl.mode === 'and') + '" title="' + t('所有包含条件同时满足') + '">AND</button>' +
    '<button type="button" class="seg-btn" data-action="filter-mode" data-mode="or" aria-pressed="' + (fl.mode === 'or') + '" title="' + t('任一包含条件满足即可') + '">OR</button>' +
    '</div>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="filter-add" title="' + t('新增一条筛选条件') + '">' + ic('add') + ' ' + t('添加条件') + '</button>' +
    '<label class="fa-check"><input type="checkbox" data-action="filter-only-selected" ' + (fl.onlySelected ? 'checked' : '') + '> ' + t('只看已选') + '</label>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="clear-filter" title="' + t('清空全部筛选条件（勾选状态保留）') + '">' + ic('clear-all') + ' ' + t('清除全部') + '</button>' +
    '</div>' +
    (open ? '<div class="fa-body">' +
      (fl.rows.length ? fl.rows.map(condRowHtml).join('') : '<div class="fa-empty">' + t('暂无条件。点「添加条件」按路径、扩展名或状态逐级收敛范围。') + '</div>') +
      '</div>' : '') +
    '</div>';
}

function chipsHtml() {
  const chips = ['*.yaml', '*.yml', '*.json', '*.env', '*.py', '*.md'];
  // 结构化修改只作用于 .json/.jsonc/.yaml/.yml；文本（sed）模式不限制后缀。
  const structured = S.targetFormat !== 'sed';
  return chips.map(function (c) {
    const disabled = structured && ['yaml', 'yml', 'json'].indexOf(c.slice(2)) < 0;
    const why = disabled
      ? t('结构化修改只支持 .json / .jsonc / .yaml / .yml，与 {c} 不兼容', { c: c })
      : '';
    return '<button type="button" class="chip" data-action="chip" data-value="' + esc(c) + '"' +
      (disabled ? ' aria-disabled="true"' : '') + ' title="' + esc(why || t('点击填入筛选条件 {c}', { c: c })) + '">' + esc(c) + '</button>';
  }).join('');
}

function batchbarHtml() {
  return '<div class="batchbar" role="toolbar" aria-label="' + t('批量选择操作（仅作用于当前筛选视图）') + '">' +
    '<span class="batch-group" role="group" aria-label="' + t('选择操作') + '">' +
    '<span class="batch-label" aria-hidden="true">' + t('选择') + '</span>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="batch" data-op="selectAll" title="' + t('勾选当前筛选视图内的全部文件（筛选外的已勾选项不受影响）') + '">' + ic('check-all') + ' ' + t('全选命中') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="batch" data-op="deselectAll" title="' + t('仅取消当前筛选视图内文件的勾选') + '">' + ic('circle-slash') + ' ' + t('取消命中') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="batch" data-op="invert" title="' + t('当前筛选视图内逐个取反') + '">' + ic('sync') + ' ' + t('反选') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="batch" data-op="keepOnly" title="' + t('把选择集收敛为当前筛选视图（需二次确认）') + '">' + ic('filter') + ' ' + t('仅保留') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="review-start" title="' + t('进入逐个审阅（依次选择）') + '">' + ic('debug-step-over') + ' ' + t('依次选择') + '</button>' +
    '</span>' +
    '<span class="batch-sep" aria-hidden="true"></span>' +
    '<span class="batch-group" role="group" aria-label="' + t('视图开关') + '">' +
    '<span class="batch-label" aria-hidden="true">' + t('视图') + '</span>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="batch" data-op="onlyApplicable" aria-pressed="' + S.onlyApplicable + '" title="' + t('只显示候选扩展名文件') + '">' + ic('eye') + ' ' + t('只看适用') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="clear-filter" title="' + t('恢复全量视图，勾选状态原样保留') + '">' + ic('clear-all') + ' ' + t('清除筛选') + '</button>' +
    '</span>' +
    '</div>';
}

function treeToolbarHtml() {
  return '<button type="button" class="icon-btn" data-action="collapse-all" aria-label="' + t('折叠全部目录') + '" title="' + t('折叠全部') + '">' + ic('chevron-up') + '</button>' +
    '<button type="button" class="icon-btn" data-action="expand-all" aria-label="' + t('展开全部目录') + '" title="' + t('展开全部') + '">' + ic('chevron-down') + '</button>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="only-hits" aria-pressed="' + S.onlyHits + '" title="' + t('只看有命中的文件（审阅降噪）') + '">' + ic('eye') + ' ' + t('只看命中') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="show-all" aria-pressed="' + S.showAll + '" title="' + t('临时显示其它后缀的文件（结构化模式下默认隐藏）') + '">' + ic('list-flat') + ' ' + t('显示全部') + '</button>';
}

function globPanelHtml() {
  const custom = S.globMode === 'summary' || S.customSelection;
  const open = !!S.globExpanded;   // 纯 UI 折叠态，默认折叠成紧凑摘要行
  const n = selectedUris().length;
  const globs = S.equivalentGlob.length ? S.equivalentGlob : ['（无）'];
  const lines = globs.map(function (g) {
    return '<div class="glob-line"><span class="g-tag">include</span><span>' + esc(g) + '</span></div>';
  }).join('');
  const summ = '<div class="glob-summary" aria-label="' + t('等效 glob 摘要（含扩展名表达式）') + '">' + lines + '</div>';
  const toggleBtn = '<button type="button" class="icon-btn" data-action="glob-toggle" aria-expanded="' + open + '" aria-label="' + (open ? t('折叠等效 glob 面板') : t('展开查看或编辑 glob')) + '" title="' + (open ? t('折叠') : t('展开查看/编辑')) + '">' + ic(open ? 'chevron-up' : 'chevron-down') + '</button>';
  if (!open) {
    // 折叠态：一行紧凑摘要 + 保留 glob-reset / glob-show-edit 入口
    const joined = globs.join(' ');
    return '<div class="panel glob-panel">' +
      '<div class="panel-head"><span>' + ic('globe') + ' ' + t('等效 glob') +
      (custom ? ' <span class="badge badge-outline" title="' + t('当前为自定义勾选，glob 仅作只读摘要') + '">' + t('自定义 {n}', { n: n }) + '</span>' : '') +
      '</span>' + toggleBtn + '</div>' +
      '<div class="panel-body">' +
      '<div class="glob-summary glob-compact" title="' + esc(joined) + '"><span class="g-tag">include</span><span class="g-text">' + esc(joined) + '</span></div>' +
      '<div class="glob-actions">' +
      '<button type="button" class="btn btn-sec btn-sm" data-action="glob-reset">' + ic('discard') + ' ' + t('重置') + (custom ? t('为 glob') : '') + '</button>' +
      (custom ? '<button type="button" class="btn btn-sec btn-sm" data-action="glob-show-edit">' + t('查看等效 glob') + '</button>' : '') +
      '</div></div></div>';
  }
  if (custom) {
    return '<div class="panel glob-panel">' +
      '<div class="panel-head"><span>' + ic('globe') + ' ' + t('等效 glob 摘要') + '</span>' +
      '<span class="glob-head-actions">' +
      '<button type="button" class="icon-btn" data-action="glob-show-edit" aria-label="' + t('展开查看或编辑 glob') + '" title="' + t('展开查看/编辑') + '">' + ic('chevron-down') + '</button>' +
      toggleBtn + '</span></div>' +
      '<div class="panel-body">' +
      '<div class="glob-custom"><span>' + ic('edit') + ' ' + t('自定义选择（{n} 个文件）', { n: n }) + '</span><span class="badge badge-outline">' + t('只读摘要态') + '</span></div>' +
      summ +
      '<div class="glob-actions">' +
      '<button type="button" class="btn btn-sec btn-sm" data-action="glob-reset">' + ic('discard') + ' ' + t('重置为 glob') + '</button>' +
      '<button type="button" class="btn btn-sec btn-sm" data-action="glob-show-edit">' + t('查看等效 glob') + '</button>' +
      '</div></div></div>';
  }
  return '<div class="panel glob-panel">' +
    '<div class="panel-head"><span>' + ic('globe') + ' ' + t('等效 glob（include / exclude）') + '</span>' + toggleBtn + '</div>' +
    '<div class="panel-body">' +
    '<div class="glob-block"><span class="glob-block-title">' + t('include（目录 glob）') + '</span>' + tagEditor('glob:include', S.selection.baseInclude, t('config/** ，回车添加')) + '</div>' +
    '<div class="glob-block"><span class="glob-block-title">' + t('exclude（排除 glob）') + '</span>' + tagEditor('glob:exclude', S.selection.baseExclude, t('**/legacy/** ，回车添加')) + '</div>' +
    '<div class="glob-block"><span class="glob-block-title">' + t('等效摘要（含扩展名表达式，只读）') + '</span>' + summ + '</div>' +
    '<div class="glob-actions"><button type="button" class="btn btn-sec btn-sm" data-action="glob-reset">' + ic('discard') + ' ' + t('重置') + '</button></div>' +
    '</div></div>';
}

export function isExpanded(path, level) {
  if (Object.prototype.hasOwnProperty.call(S.expanded, path)) return S.expanded[path];
  if ((S.filter.raw || '').trim()) return true;     // 过滤态展开含命中的目录
  return true;                                      // 默认全部展开：否则两层以内的文件永远看不到（bug3）
}

const MAX_ROWS = 1500;

function buildDirStats(vis) {
  rt.dirStats = Object.create(null);
  for (const f of vis) {
    if (isLocked(f)) continue; // 不可选文件不参与目录三态，避免「全选」误判
    const parts = f.path.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? acc + '/' + parts[i] : parts[i];
      let st = rt.dirStats[acc];
      if (!st) { st = rt.dirStats[acc] = { tot: 0, sel: 0 }; }
      st.tot++;
      if (f.checked === true) st.sel++;
    }
  }
}

function countHitsUnder(dir) {
  const st = rt.dirStats[dir];
  return st ? st.tot : 0;
}

function selText(dir) {
  const st = rt.dirStats[dir];
  return st && st.tot ? (st.sel + '/' + st.tot + ' ' + t('已选(可见)')) : '';
}

function dirCheckState(path) {
  const st = rt.dirStats[path];
  if (!st || !st.tot || st.sel === 0) return false;
  if (st.sel === st.tot) return true;
  return 'mixed';
}

function truncatedHtml(shownCount, total) {
  return '<div class="tree-truncated">' + ic('info') +
    ' ' + t('仅显示前 {n} 个文件（共 {total} 个）。请用筛选条件缩小范围，或在设置中调高 batchReplace.maxFiles。', { n: shownCount, total: total }) + '</div>';
}

function treeRowHtml(node, level, isDir, expanded, checked, visSet) {
  const pad = 6 + level * 14;
  const chevron = isDir
    ? '<button type="button" class="tree-chevron" data-action="toggle-dir" data-path="' + esc(node.path) + '" aria-label="' + (expanded ? t('收起 ') : t('展开 ')) + esc(node.name) + '" aria-expanded="' + expanded + '">' + ic(expanded ? 'chevron-down' : 'chevron-right') + '</button>'
    : '<span class="tree-chevron" aria-hidden="true"></span>';
  const ico = ic(isDir ? 'folder' : 'file', 'tree-icon');
  const cnt = isDir ? countHitsUnder(node.path) : ((rt.flatByPath[node.path] && rt.flatByPath[node.path].changeCount) || node.changeCount || 0);
  const sel = isDir ? selText(node.path) : '';
  const nonCand = !node.applicable;
  const locked = !isDir && lockedByPath(node.path);
  // 0.2.2：结构化模式下树里显示的文件都是目标后缀（非目标已隐藏），一律按「可选」渲染。
  // applicable 仅作 tip 说明（当前启用指令可能不作用于它），不再灰显 —— 切换目标格式/Sed
  // 时宿主的 applicable 不变，若继续用它灰显会让可选文件看起来是置灰不可选。
  const tip = locked ? t('目标格式只支持 {scope}，此后缀不可勾选', { scope: whitelistText() || t('全部类型') })
    : (nonCand ? (t('当前指令暂不作用于此文件') + (node.reason ? '：' + node.reason : '')) : '');
  return '<div class="tree-row ' + (isDir ? 'is-dir' : 'is-file') + (locked ? ' is-locked' : '') + '" ' +
    'role="treeitem" aria-level="' + (level + 1) + '" aria-selected="false" ' +
    (isDir ? 'aria-expanded="' + expanded + '" ' : '') +
    'tabindex="-1" data-path="' + esc(node.path) + '" data-kind="' + node.kind + '" ' +
    'style="padding-left:' + pad + 'px"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' +
    chevron + ico +
    '<span class="tri" role="checkbox" aria-checked="' + ariaChecked(locked ? false : checked) + '" ' +
    (locked ? 'aria-disabled="true" tabindex="-1" ' : 'tabindex="0" ') +
    'data-action="tri" data-path="' + esc(node.path) + '" data-kind="' + node.kind + '" aria-label="' + (locked ? t('不可选择 ') : t('选择 ')) + esc(node.name) + '"></span>' +
    '<span class="tree-label">' + highlight(node.name, node.hitRanges) + '</span>' +
    (locked ? lockBadgeHtml() : '') +
    (cnt ? '<span class="row-badge"><span class="badge" aria-label="' + t('{n} 处命中', { n: cnt }) + '">●' + cnt + '</span></span>' : '') +
    (sel ? '<span class="row-badge"><span class="badge badge-outline">' + esc(sel) + '</span></span>' : '') +
    '<span class="row-actions">' +
    (isDir ? '<button type="button" class="icon-btn" data-action="focus-dir" data-path="' + esc(node.path) + '" aria-label="' + t('仅看此目录并逐级聚焦') + '" title="' + t('逐级聚焦：仅看此目录') + '">' + ic('target') + '</button>' : '') +
    (isDir ? '<button type="button" class="icon-btn" data-action="dir-menu" data-path="' + esc(node.path) + '" aria-label="' + t('目录批量操作') + '" title="' + t('目录批量操作') + '">' + ic('kebab-vertical') + '</button>' : '') +
    (!isDir ? '<button type="button" class="icon-btn" data-action="open-file" data-path="' + esc(node.path) + '" aria-label="' + esc(t('在编辑器中查看 {p}', { p: node.name })) + '" title="' + t('在编辑器中查看') + '">' + ic('go-to-file') + '</button>' : '') +
    '</span></div>';
}

function renderTreeNode(node, level, visSet, dirSet, rows) {
  if (rows.length >= MAX_ROWS) return;
  const isDir = node.kind === 'dir';
  if (isDir && !dirSet.has(node.path)) return;
  if (!isDir && !visSet.has(node.path)) return;
  const expanded = isDir ? isExpanded(node.path, level) : false;
  const checked = isDir ? dirCheckState(node.path)
    : (rt.flatByPath[node.path] ? !!rt.flatByPath[node.path].checked : !!node.checked);
  rows.push(treeRowHtml(node, level, isDir, expanded, checked, visSet));
  if (isDir && expanded && Array.isArray(node.children)) {
    for (const c of node.children) {
      if (rows.length >= MAX_ROWS) break;
      renderTreeNode(c, level + 1, visSet, dirSet, rows);
    }
  }
}

function flatRowHtml(f) {
  const nonCand = !f.applicable;
  const locked = isLocked(f);
  const tip = locked ? t('目标格式只支持 {scope}，此后缀不可勾选', { scope: whitelistText() || t('全部类型') })
    : (nonCand ? t('当前指令暂不作用于此文件') : '');
  return '<div class="tree-row is-file' + (locked ? ' is-locked' : '') + '" role="treeitem" aria-level="1" aria-selected="false" tabindex="-1" ' +
    'data-path="' + esc(f.path) + '" data-kind="file"' + (tip ? ' title="' + esc(tip) + '"' : '') + '>' +
    '<span class="tree-chevron" aria-hidden="true"></span>' + ic('file', 'tree-icon') +
    '<span class="tri" role="checkbox" aria-checked="' + ariaChecked(locked ? false : !!f.checked) + '" ' +
    (locked ? 'aria-disabled="true" tabindex="-1" ' : 'tabindex="0" ') +
    'data-action="tri" data-path="' + esc(f.path) + '" data-kind="file" aria-label="' + (locked ? t('不可选择 ') : t('选择 ')) + esc(f.path) + '"></span>' +
    '<span class="tree-label flat-path">' + highlight(f.path, f.hitRanges) + '</span>' +
    '<span class="row-badge"><span class="ext-badge">' + esc(f.ext || '') + '</span></span>' +
    (locked ? lockBadgeHtml() : '') +
    '<span class="row-badge"><span class="badge" aria-label="' + t('适用 {n} 条指令', { n: f.instructionCount }) + '">' + t('{n} 指令', { n: f.instructionCount }) + '</span></span>' +
    (f.changeCount ? '<span class="row-badge"><span class="badge" aria-label="' + t('{n} 处变更', { n: f.changeCount }) + '">●' + f.changeCount + '</span></span>' : '') +
    '<span class="row-actions"><button type="button" class="icon-btn" data-action="open-file" data-path="' + esc(f.path) + '" aria-label="' + t('在编辑器中查看') + '" title="' + t('在编辑器中查看') + '">' + ic('go-to-file') + '</button></span>' +
    '</div>';
}

function renderTree() {
  rebuildMaps();
  const vis = visibleFlat();
  buildDirStats(vis);
  const visSet = new Set(vis.map(function (f) { return f.path; }));
  const dirSet = new Set();
  vis.forEach(function (f) {
    const p = f.path.split('/'); let acc = '';
    for (let i = 0; i < p.length - 1; i++) { acc = acc ? acc + '/' + p[i] : p[i]; dirSet.add(acc); }
  });
  const rows = [];
  S.tree.forEach(function (n) { if (rows.length < MAX_ROWS) renderTreeNode(n, 0, visSet, dirSet, rows); });
  if (rows.length >= MAX_ROWS && vis.length > rows.length) rows.push(truncatedHtml(rows.length, vis.length));
  return rows.length ? rows.join('') : emptyState('folder', t('目录为空'), t('清除筛选条件'), 'clear-filter');
}

function renderFlat() {
  rebuildMaps();
  const vis = visibleFlat();
  const shown = vis.slice(0, MAX_ROWS);
  const html = shown.map(flatRowHtml).join('');
  return html + (vis.length > shown.length ? truncatedHtml(shown.length, vis.length) : '');
}

function treeOrFlatHtml() {
  const vis = visibleFlat();
  if (!vis.length && S.flat.length === 0) {
    // 首屏懒加载：尚未扫描。引导直接指向上方唯一的过滤框（一件事的入口），
    // 不再重复一个「选择目录」按钮（主栏已有）。
    return '<div class="state-empty pk-empty">' +
      '<span class="codicon codicon-search empty-icon" aria-hidden="true"></span>' +
      '<span class="empty-text">' + t('在上方输入过滤条件即可自动载入文件（如 <b>*.yaml</b> 或 <b>config</b>）。载入后<b>默认全部不选中</b>，点「全选匹配」加入修改列表；换条件可多次追加。也可点左上角目录按钮更换扫描目录。') + '</span>' +
      '</div>';
  }
  if (!vis.length) {
    return emptyState('search', t('没有匹配文件。可清除筛选条件或扩大文件范围。'), t('清除筛选条件'), 'clear-filter') +
      '<div style="padding:0 8px 8px 8px"><button type="button" class="btn btn-sec btn-sm" data-action="show-all">' + ic('eye') + ' ' + t('扩大文件范围（显示全部）') + '</button></div>';
  }
  return S.view === 'flat' ? renderFlat() : renderTree();
}

function initRoving() {
  const tree = el('scope-tree'); if (!tree) return;
  const rows = Array.from(tree.querySelectorAll('[role="treeitem"]'));
  rows.forEach(function (r) { r.setAttribute('tabindex', '-1'); });
  if (rows.length) {
    let target = rows[0];
    if (S.focusPath) { const f = rows.find(function (r) { return r.getAttribute('data-path') === S.focusPath; }); if (f) target = f; }
    target.setAttribute('tabindex', '0');
  }
}

export function setRoving(row) {
  const tree = el('scope-tree'); if (!tree) return;
  tree.querySelectorAll('[role="treeitem"]').forEach(function (r) { r.setAttribute('tabindex', '-1'); });
  row.setAttribute('tabindex', '0');
  S.focusPath = row.getAttribute('data-path');
}

export function focusRow(path) {
  const tree = el('scope-tree'); if (!tree) return;
  const rows = Array.from(tree.querySelectorAll('[role="treeitem"]'));
  const r = rows.find(function (x) { return x.getAttribute('data-path') === path; });
  if (r) { setRoving(r); r.focus(); }
}

/* ── 第①步：单一「文件选择器」──────────────────────────────
 * 把「选目录 → 输入过滤条件 → 树里批量勾选 → 确认范围」合成一条连续动线。
 * 主区只保留：目录/格式主栏、一个过滤框、结果统计+全选、占满高度的树、确认条。
 * 其余次要控件收进默认折叠的「更多」面板（DOM 与 data-action 全部保留）。 */

function renderScope() {
  const body = el('scope-body');
  // 0.2.10：文件范围区已移除（筛选全部在侧栏 TreeView），此处不再渲染。
  if (!body) return;
  if (!S.hasInit) { body.innerHTML = skeletonHtml(5); return; }
  const tf = S.targetFormat;
  const structured = tf !== 'sed';
  const sm = filterSummary();

  // 目标格式（决定可勾选后缀）：与「目录」同属"范围"，放主栏
  const fmtSeg = '<div class="seg pk-fmt" role="group" aria-label="' + t('目标格式，决定可勾选后缀') + '">' +
    [['json', 'JSON'], ['yaml', 'YAML'], ['sed', 'Sed']].map(function (x) {
      return '<button type="button" class="seg-btn" data-action="target-format" data-format="' + x[0] + '" aria-pressed="' + (tf === x[0]) + '" title="' + (x[0] === 'sed' ? t('文本模式：全部类型可选') : t('仅 {ext} 可勾选', { ext: x[0] === 'json' ? '.json/.jsonc' : '.yaml/.yml' })) + '">' + x[1] + '</button>';
    }).join('') + '</div>';
  const dirLabel = S.scopeRoot ? shortRoot(S.scopeRoot) : t('工作区根目录');
  const pkBar = '<div class="pk-bar">' +
    '<button type="button" class="pk-dir" data-action="pick-directory" title="' + t('更换扫描目录（默认使用 VS Code 打开的工作区根目录，可选工作区外目录）') + '">' +
    ic('root-folder') + '<span class="pk-dir-name">' + esc(dirLabel) + '</span>' + ic('chevron-down') + '</button>' +
    (S.scopeRoot
      ? '<span class="scope-root-badge" title="' + esc(S.scopeRoot) + '">' + ic('folder') + ' ' + esc(shortRoot(S.scopeRoot)) + '</span>' +
        '<button type="button" class="btn btn-sec btn-sm" data-action="reset-scope-root" title="' + esc(S.scopeRoot) + '">' + ic('discard') + ' ' + t('恢复') + '</button>'
      : '') +
    '<span class="pk-sep" aria-hidden="true"></span>' +
    '<span class="pk-label">' + t('目标格式') + '</span>' + fmtSeg +
    (S.candidateExtensions === 'all' ? '<span class="sec-note">' + t('全部文件类型') + '</span>' : '') +
    '</div>';

  // 过滤框：这一步唯一的视觉焦点，输入即时过滤
  const pkSearch = '<div class="pk-search">' +
    '<span class="codicon codicon-search" aria-hidden="true"></span>' +
    '<input id="filter-input" class="filter-input pk-input" type="text" value="' + esc(S.filter.raw) + '" ' +
    'placeholder="' + t('输入路径 / 扩展名 / 关键词过滤文件，如 conf *.yaml !legacy') + '" aria-label="' + t('过滤要修改的文件') + '" aria-describedby="filter-echo" autocomplete="off" spellcheck="false">' +
    '<button type="button" class="icon-btn pk-clear" data-action="clear-filter" aria-label="' + t('清空筛选条件') + '" title="' + t('清空筛选条件') + '">' + ic('clear-all') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm pk-more-btn" data-action="toggle-more" aria-expanded="' + !!S.moreOpen + '" title="' + t('展开高级选项：视图、快捷片、多级条件、批量操作、等效 glob') + '">' +
    ic('settings-gear') + ' ' + t('更多') + ' ' + ic(S.moreOpen ? 'chevron-up' : 'chevron-down') + '</button>' +
    '</div>' +
    '<div class="filter-echo pk-echo" id="filter-echo">' + filterEchoHtml() + '</div>';

  // 结果条：统计 + 「全选匹配 / 取消全选」切换（每次筛选逻辑一致）+ 清空全部
  const vs = viewSelectState();
  const toggleOp = vs.allSelected ? 'deselectAll' : 'selectAll';
  const toggleLabel = vs.allSelected ? t('取消全选') : t('全选匹配');
  const toggleIco = vs.allSelected ? 'circle-slash' : 'check-all';
  const pkResult = '<div class="pk-result">' +
    '<span class="hit-count">' + t('匹配 <span class="num">{n}</span> / {m}', { n: sm.vis, m: sm.total }) +
    ' · ' + t('已选 <span class="num">{n}</span>', { n: sm.selected }) +
    (sm.outside ? ' <span class="outside-badge" title="' + t('这些文件已被勾选，但不在当前过滤视图内；换条件不会清空它们') + '">' + t('{n} 在视图外', { n: sm.outside }) + '</span>' : '') + '</span>' +
    '<span class="row-spacer"></span>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="batch" data-op="' + toggleOp + '"' +
    (vs.total === 0 ? ' aria-disabled="true"' : '') +
    ' title="' + (vs.allSelected ? t('取消当前筛选结果中全部文件的勾选') : t('勾选当前筛选结果中的全部可选文件，可换条件多次追加')) + '">' +
    ic(toggleIco) + ' ' + toggleLabel + ' ' + vs.total + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="batch" data-op="clearAll"' +
    (sm.selected === 0 ? ' aria-disabled="true"' : '') +
    ' title="' + t('清空全部已选文件，回到默认全不选') + '">' + ic('clear-all') + ' ' + t('清空全部') + '</button>' +
    '<label class="pk-chk"><input type="checkbox" data-action="filter-only-selected" ' + (S.filter.onlySelected ? 'checked' : '') + '> ' + t('只看已选') + '</label>' +
    '</div>';

  // 树：这一步真正的主角，占满剩余高度
  const pkTree = '<div class="pk-tree"><div class="tree" id="scope-tree" role="tree" aria-label="' + t('要修改的文件') + '">' + treeOrFlatHtml() + '</div></div>';

  // 确认条：把「范围已确认」显式化，直接通往第②步
  const wl = whitelistText();
  const pkConfirm = '<div class="pk-confirm">' +
    '<span class="pk-confirm-info">' + ic('check') + ' ' + t('只有勾选的文件会进入修改列表') +
    (wl ? ' · ' + t('仅 {scope} 可修改', { scope: esc(wl) }) : ' · ' + t('全部类型可选')) + '</span>' +
    '</div>';

  // 更多：默认折叠，保留全部次要控件（视图/快捷片/层级/多级条件/批量/树工具/等效 glob/文本策略）
  const viewToggle = '<div class="seg view-toggle" role="group" aria-label="' + t('列表视图') + '">' +
    '<button type="button" class="seg-btn" data-action="view" data-view="tree" aria-pressed="' + (S.view === 'tree') + '" title="' + t('树状视图') + '">' + ic('list-tree') + ' ' + t('树状') + '</button>' +
    '<button type="button" class="seg-btn" data-action="view" data-view="flat" aria-pressed="' + (S.view === 'flat') + '" title="' + t('跨目录扁平列表') + '">' + ic('list-flat') + ' ' + t('扁平') + '</button>' +
    '</div>';
  const pkMore = '<div class="pk-more" id="pk-more"' + (S.moreOpen ? '' : ' hidden') + '>' +
    '<div class="pk-more-row">' +
    '<span class="pk-more-label">' + t('显示') + '</span>' + viewToggle +
    '<span class="pk-more-label">' + t('快捷') + '</span><div class="filter-chips" role="group" aria-label="' + t('筛选快捷片') + '">' + chipsHtml() + '</div>' +
    '</div>' +
    crumbHtml() +
    advancedFilterHtml() +
    batchbarHtml() +
    '<div class="tree-toolbar">' + treeToolbarHtml() + '</div>' +
    (structured ? '' : policyTextHtml()) +
    '<div class="pk-glob">' + globPanelHtml() + '</div>' +
    '</div>';

  const errHtml = S.errors.length ? errBox(S.errors[S.errors.length - 1].message) : '';
  body.innerHTML = '<div class="picker">' + errHtml + pkBar + pkSearch + pkMore + pkResult + pkTree + pkConfirm + '</div>';

  const v = validateGlob(composeRaw());
  const fi = el('filter-input');
  if (fi && !v.ok) { fi.classList.add('is-invalid'); fi.setAttribute('aria-invalid', 'true'); fi.setAttribute('title', t('glob 语法错误：') + v.msg); }
  const fe = el('filter-echo');
  if (fe) fe.classList.toggle('is-invalid', !v.ok);
  initRoving();
  applyDisabled();
}

export function preserveFocus(fn) {
  const ae = document.activeElement;
  const id = ae && ae.id;
  const path = ae && ae.getAttribute ? ae.getAttribute('data-path') : null;
  let ss = null, se = null;
  try { if (ae && typeof ae.selectionStart === 'number') { ss = ae.selectionStart; se = ae.selectionEnd; } } catch (e) {}
  fn();
  let next = id ? document.getElementById(id) : null;
  if (!next && path) {
    const rows = document.querySelectorAll('[data-path]');
    for (const r of rows) { if (r.getAttribute('data-path') === path) { next = r; break; } }
  }
  if (next) {
    try { next.focus({ preventScroll: true }); } catch (e) { try { next.focus(); } catch (e2) {} }
    try { if (ss !== null && typeof next.setSelectionRange === 'function') next.setSelectionRange(ss, se); } catch (e) {}
  }
}

export function renderScopePreserve() { preserveFocus(renderScope); }
