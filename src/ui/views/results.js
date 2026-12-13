/* views/results.js —— 结果预览区（结果树 + 逐行 diff）渲染。纯视图。 */
import {
  S,
  rebuildMaps,
  rt,
} from '../core/state';

import {
  el,
  esc,
  ic,
} from '../core/util';

import {
  applyDisabled,
} from './disabled';

import {
  emptyState,
  errBox,
  skeletonHtml,
} from './widgets';

/* ── 结果区渲染 ─────────────────────────────────────────── */

function opBadges() {
  const set = new Set();
  S.instructions.filter(function (i) { return i.enabled; }).forEach(function (i) {
    if (i.engine === 'structured') { if (i.kind) set.add(i.kind); } else set.add('sed');
  });
  const map = { set: 'op-set', delete: 'op-del', insert: 'op-ins', sed: 'op-sed' };
  const lab = { set: 'set', delete: 'del', insert: 'ins', sed: 'sed' };
  return Array.from(set).map(function (k) { return '<span class="badge badge-op ' + (map[k] || '') + '">' + (lab[k] || esc(k)) + '</span>'; }).join('');
}

function countGroup(id, label, n, ico, cls) {
  return '<div class="group" id="' + id + '"><summary class="' + (n > 0 ? cls : '') + '">' + ic(ico) + ' ' + label +
    ' <span class="g-count">' + n + '</span></summary><div class="group-body">' +
    (n > 0 ? '<div class="issue-line">' + ic(ico) + ' 共 ' + n + ' 项' + label + '，请逐条核对后应用。</div>' : '<div class="issue-line">无</div>') +
    '</div></div>';
}

export function renderDiffLines(lines) {
  if (S.diffTextMode) {
    return '<pre class="diff-textmode">' + lines.map(function (l) {
      const t = esc(l.text);
      if (l.kind === 'remove') return '<span class="tm-del">− ' + t + '</span>';
      if (l.kind === 'add') return '<span class="tm-add">+ ' + t + '</span>';
      return '  ' + t;
    }).join('\n') + '</pre>';
  }
  const shown = S.diffIgnoreWs
    ? lines.filter(function (l) { return l.kind !== 'ctx' || l.text.trim() !== ''; })
    : lines;
  // F7：相邻 del/add 对做公共前后缀，只高亮真正变化的 token。
  const wordHi = new Map();
  for (let i = 0; i + 1 < shown.length; i += 1) {
    const a = shown[i], b = shown[i + 1];
    if (a.kind === 'remove' && b.kind === 'add') {
      const x = a.text, y = b.text;
      let p = 0; while (p < x.length && p < y.length && x[p] === y[p]) p += 1;
      let sf = 0; while (sf < x.length - p && sf < y.length - p && x[x.length - 1 - sf] === y[y.length - 1 - sf]) sf += 1;
      wordHi.set(i, [p, x.length - sf]);
      wordHi.set(i + 1, [p, y.length - sf]);
    }
  }
  return shown.map(function (l, idx) {
    const oldNo = l.oldNo == null ? '' : l.oldNo;
    const newNo = l.newNo == null ? '' : l.newNo;
    const sign = l.kind === 'remove' ? '−' : (l.kind === 'add' ? '+' : ' ');
    const aria = l.kind === 'remove' ? ('删除第 ' + oldNo + ' 行：' + l.text)
      : (l.kind === 'add' ? ('新增第 ' + newNo + ' 行：' + l.text) : ('上下文第 ' + oldNo + ' 行：' + l.text));
    let textHtml = esc(l.text);
    const hi = wordHi.get(idx);
    if (hi && hi[1] > hi[0]) {
      // 0.2.8：原型双色词级高亮 —— 删除行红底、新增行绿底
      const wc = l.kind === 'remove' ? 'word-del' : (l.kind === 'add' ? 'word-add' : 'word-hi');
      textHtml = esc(l.text.slice(0, hi[0])) + '<mark class="' + wc + '">' + esc(l.text.slice(hi[0], hi[1])) + '</mark>' + esc(l.text.slice(hi[1]));
    }
    return '<div class="diff-line ' + (l.kind === 'remove' ? 'del' : (l.kind === 'add' ? 'add' : 'ctx')) + '" role="listitem" aria-label="' + esc(aria) + '">' +
      '<span class="gutter" aria-hidden="true"><span>' + esc(oldNo) + '</span><span>' + esc(newNo) + '</span></span>' +
      '<span class="sign" aria-hidden="true">' + sign + '</span>' +
      '<span class="text">' + textHtml + '</span></div>';
  }).join('');
}

function diffPaneHtml() {
  if (!S.diffs.length) {
    const hint = S.flat && S.flat.length && !S.flat.some(function (f) { return f.checked; })
      ? '尚未选择文件。请在左侧侧栏勾选要修改的文件。'
      : (!S.instructions.length ? '尚无命令。请在上方写一条修改指令。' : '尚无 Diff。检查命令是否命中文件，或点击「重新预览」。');
    return '<div class="diff-pane"><div class="diff-head"><span class="diff-title">Diff 预览</span></div>' +
      emptyState('diff-multiple', hint, '重新预览', 'preview-all') + '</div>';
  }
  // F9：仅看失败
  const list = S.diffOnlyFailed ? S.diffs.filter(function (d) { return d.failed; }) : S.diffs;
  if (!list.length) {
    return '<div class="diff-pane"><div class="diff-head"><span class="diff-title">Diff 预览</span></div>' +
      emptyState('diff-multiple', '没有失败文件。', '显示全部', 'diff-toggle-failed') + '</div>';
  }
  const cur = list.find(function (d) { return d.uri === S.activeDiff; }) || list[0];
  S.activeDiff = cur.uri;
  const idx = list.indexOf(cur);
  const opts = list.map(function (d) {
    return '<option value="' + esc(d.uri) + '"' + (d.uri === cur.uri ? ' selected' : '') + '>' + esc(d.path) + '</option>';
  }).join('');
  const warn = S.counts.warnings > 0
    ? '<div class="diff-warn">' + ic('warning') + ' 存在 ' + S.counts.warnings + ' 处警示，请逐条核对后再应用</div>' : '';
  const failedBtn = '<button type="button" class="btn btn-sec btn-sm" data-action="diff-toggle-failed" aria-pressed="' + S.diffOnlyFailed + '" title="只看有失败/冲突的文件">' + (S.diffOnlyFailed ? '显示全部' : '仅看失败') + '</button>';
  const nav = '<button type="button" class="icon-btn" data-action="diff-prev" aria-label="上一个文件" title="上一个文件"' + (idx <= 0 ? ' aria-disabled="true"' : '') + '>' + ic('arrow-left') + '</button>' +
    '<button type="button" class="icon-btn" data-action="diff-next" aria-label="下一个文件" title="下一个文件"' + (idx >= list.length - 1 ? ' aria-disabled="true"' : '') + '>' + ic('arrow-right') + '</button>';
  const changeCount = cur.lines ? cur.lines.filter(function (l) { return l.kind === 'add' || l.kind === 'remove'; }).length : 0;
  const foot = '<div class="diff-foot">' + ic('check') + ' 预览副本已计算 ' + changeCount + ' 处差异，尚未写入磁盘' +
    '<span class="spacer"></span><span class="muted">写入前校验文件哈希 · 备份至 .batchedit/backups/</span></div>';
  return '<div class="diff-pane"><div class="diff-head">' +
    '<span class="diff-title">' + esc(cur.path) + '</span>' +
    '<span class="pill ok">' + changeCount + ' 处修改</span>' +
    '<select class="diff-file-select" id="diff-file-select" aria-label="选择查看的文件 Diff">' + opts + '</select>' +
    nav +
    '<span class="diff-ws"><span class="small muted">忽略空白</span><button type="button" class="switch' + (S.diffIgnoreWs ? ' on' : '') + '" data-action="diff-toggle-ws" aria-pressed="' + S.diffIgnoreWs + '" aria-label="忽略空白" title="忽略空白上下文行"></button></span>' +
    failedBtn +
    '<div class="seg seg-view" role="group" aria-label="Diff 视图">' +
      '<button type="button" class="seg-btn' + (!S.diffTextMode ? ' on' : '') + '" data-action="diff-mode" data-view="unified" aria-pressed="' + (!S.diffTextMode) + '" title="统一视图">' + ic('diff') + '</button>' +
      '<button type="button" class="seg-btn' + (S.diffTextMode ? ' on' : '') + '" data-action="diff-mode" data-view="text" aria-pressed="' + S.diffTextMode + '" title="文本视图">' + ic('notebook') + '</button>' +
    '</div>' +
    '<button type="button" class="icon-btn" data-action="open-file" data-uri="' + esc(cur.uri) + '" aria-label="在编辑器中查看 ' + esc(cur.path) + '" title="在编辑器中查看">' + ic('go-to-file') + '</button>' +
    '</div>' + warn +
    '<div class="diff-scroll" role="list" aria-label="' + esc(cur.path) + ' 的逐行 diff">' + renderDiffLines(cur.lines || []) + '</div>' + foot + '</div>';
}

function reportPanelHtml(r) {
  const c = function (x) { return esc(x); };
  const skip = (r.skipped || []).map(function (s) { return '<div class="rl-item">' + ic('warning') + '<span>' + c(s.uri) + ' — ' + c(s.reason) + '</span></div>'; }).join('');
  const conf = (r.conflicts || []).map(function (s) { return '<div class="rl-item">' + ic('issues') + '<span>' + c(s.uri) + ' — ' + c((s.instructionIds || []).join(', ')) + '</span></div>'; }).join('');
  const det = (r.details || []).slice(0, 40).map(function (d) { return '<div class="rl-item">' + ic('file') + '<span>' + c(d.path) + ' · ' + c(d.changeCount) + ' 处</span></div>'; }).join('');
  return '<div class="report-panel"><div class="report-head">' + ic('pass') + ' <strong>执行报告</strong><span class="sec-note">' + c(r.appliedAt || '') + '</span></div>' +
    '<div class="report-grid">' +
    '<div class="report-cell"><div class="rc-n">' + c(r.changedFiles) + '</div><div class="rc-l">变更文件</div></div>' +
    '<div class="report-cell"><div class="rc-n">' + c(r.changes) + '</div><div class="rc-l">变更处数</div></div>' +
    '<div class="report-cell"><div class="rc-n">' + (r.skipped || []).length + '</div><div class="rc-l">跳过</div></div>' +
    '</div>' +
    (skip || conf || det ? '<div class="report-list">' + skip + conf + det + '</div>' : '') +
    '<div class="report-actions">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="export-report">' + ic('cloud-upload') + ' 导出报告</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="history">' + ic('history') + ' 查看报告</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="report-close">' + ic('close') + ' 返回结果</button>' +
    '</div></div>';
}

/** 0.2.1：第③步「命中树」改为只读树状目录 —— 不可选择，只可展开/折叠，视觉与第①步统一。 */

function resultTreeHtml() {
  rebuildMaps();
  const changedAll = S.flat.filter(function (f) { return f.changeCount > 0; });
  const changed = changedAll.slice(0, 500); // 分页保护；计数仍显示真实总数
  if (!changed.length) return '';

  // 由变更文件的相对路径构建目录树（仅包含有变更的分支，空目录天然不出现）
  const root = { dirs: new Map(), files: [] };
  changed.forEach(function (f) {
    const parts = f.path.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      let d = cur.dirs.get(seg);
      if (!d) {
        d = { dirs: new Map(), files: [], path: parts.slice(0, i + 1).join('/') };
        cur.dirs.set(seg, d);
      }
      cur = d;
    }
    cur.files.push({ name: parts[parts.length - 1], f: f });
  });

  const ops = opBadges();
  const MAX = 1500;
  const rows = [];
  function walk(node, level) {
    if (rows.length >= MAX) return;
    const pad = 6 + level * 14;
    // 目录：按名称排序
    const dirs = [...node.dirs.entries()].sort(function (a, b) { return a[0].localeCompare(b[0]); });
    dirs.forEach(function (pair) {
      if (rows.length >= MAX) return;
      const name = pair[0], d = pair[1];
      const isOpen = S.resultExpanded[d.path] !== false; // 默认展开
      const cnt = countChangedUnder(changed, d.path);
      rows.push('<div class="tree-row is-dir is-readonly" role="treeitem" aria-level="' + (level + 1) + '" ' +
        'aria-expanded="' + isOpen + '" data-rpath="' + esc(d.path) + '" style="padding-left:' + pad + 'px">' +
        '<button type="button" class="tree-chevron" data-action="result-toggle-dir" data-rpath="' + esc(d.path) + '" ' +
        'aria-label="' + (isOpen ? '收起 ' : '展开 ') + esc(name) + '" aria-expanded="' + isOpen + '">' +
        ic(isOpen ? 'chevron-down' : 'chevron-right') + '</button>' +
        ic('folder', 'tree-icon') +
        '<span class="tree-label">' + esc(name) + '</span>' +
        '<span class="row-badge"><span class="badge badge-outline" aria-label="' + cnt + ' 个变更文件">' + cnt + ' 个文件</span></span>' +
        '</div>');
      if (isOpen) walk(d, level + 1);
    });
    // 文件：只读，无勾选框
    node.files.sort(function (a, b) { return a.name.localeCompare(b.name); }).forEach(function (it) {
      if (rows.length >= MAX) return;
      const fUri = (rt.flatByPath[it.f.path] && rt.flatByPath[it.f.path].uri) || it.f.uri || '';
      rows.push('<div class="tree-row is-file is-readonly" role="treeitem" aria-level="' + (level + 1) + '" ' +
        'data-rpath="' + esc(it.f.path) + '" data-diff-uri="' + esc(fUri) + '" ' +
        'title="双击查看该文件的变更 Diff" style="padding-left:' + (pad + 14) + 'px">' +
        '<span class="tree-chevron" aria-hidden="true"></span>' + ic('file', 'tree-icon') +
        '<span class="tree-label" title="' + esc(it.f.path) + '">' + esc(it.name) + '</span>' +
        '<span class="row-badge"><span class="badge" aria-label="' + it.f.changeCount + ' 处变更">●' + it.f.changeCount + '</span></span>' +
        ops +
        '<span class="row-actions"><button type="button" class="icon-btn" data-action="open-file" data-path="' + esc(it.f.path) + '" ' +
        'aria-label="在编辑器中查看 ' + esc(it.f.path) + '" title="在编辑器中查看">' + ic('go-to-file') + '</button></span>' +
        '</div>');
    });
  }
  walk(root, 0);
  const truncated = changedAll.length > changed.length
    ? '<div class="tree-truncated">' + ic('info') + ' 仅列出前 ' + changed.length + ' 个变更文件（共 ' + changedAll.length + ' 个）。</div>'
    : '';
  return '<div class="result-tree-wrap"><div class="tree result-tree" id="group-changes" role="tree" aria-label="变更文件树（只读）">' +
    rows.join('') + truncated + '</div></div>';
}

function countChangedUnder(files, dir) {
  return files.filter(function (f) { return f.path.indexOf(dir + '/') === 0; }).length;
}

function groupsHtml() {
  rebuildMaps();
  const changedAll = S.flat.filter(function (f) { return f.changeCount > 0; });
  const ops = opBadges();
  const reasons = S.tree.filter(function (n) { return n.reason; });
  let html = '<div class="result-head"><span>' + ic('list-tree') + ' 变更文件 <span class="g-count">' + changedAll.length + '</span></span>' +
    '<span class="sec-note">只读目录树 · 点击目录展开 / 收起</span></div>';
  html += resultTreeHtml() || '<div class="issue-line">扫描后显示变更文件目录树</div>';
  html += countGroup('group-warnings', '警示', S.counts.warnings, 'warning', 'is-warn');
  html += countGroup('group-parseErrors', '解析失败', S.counts.parseErrors, 'error', 'is-bad');
  html += countGroup('group-conflicts', '冲突', S.counts.conflicts, 'issues', 'is-bad');
  if (reasons.length) {
    html += '<div class="group"><summary>' + ic('info') + ' 跳过说明 <span class="g-count">' + reasons.length + '</span></summary>' +
      '<div class="group-body">' + reasons.slice(0, 40).map(function (n) {
        return '<div class="group-item">' + ic(n.kind === 'dir' ? 'folder' : 'file') +
          '<span class="gi-path">' + esc(n.path) + '</span><span class="gi-reason" title="' + esc(n.reason) + '">' + esc(n.reason) + '</span></div>';
      }).join('') + '</div></div>';
  }
  if (!changedAll.length && !S.counts.warnings && !S.counts.parseErrors && !S.counts.conflicts && !S.report) {
    html = emptyState('search', '尚无结果。配置指令与文件范围后执行扫描，再预览 Diff。', '立即扫描', 'scan');
  }
  return html;
}

export function renderResults() {
  const body = el('results-body');
  if (!S.hasInit) { body.innerHTML = skeletonHtml(4); return; }
  const errHtml = S.errors.length ? errBox(S.errors[S.errors.length - 1].message) : '';
  const reportHtml = (S.report && S.phase === 'report') ? reportPanelHtml(S.report) : '';
  // 0.2.8 UI对齐：结果预览头（pill 计数 + 失败数 + 「在左侧树中点选文件查看差异」）
  const failedN = S.diffs.filter(function (d) { return d.failed; }).length;
  const pvHead = '<div class="preview-head">' +
    ic('target') + '<span>结果预览</span>' +
    '<span class="pill ok">' + (S.counts.files || 0) + ' 个文件 / ' + (S.counts.changes || 0) + ' 处</span>' +
    (failedN ? '<span class="pill err">' + failedN + ' 个失败</span>' : '') +
    '<span class="spacer"></span>' +
    '<span class="small muted preview-hint">在左侧树中点选文件查看差异</span>' +
    '<button type="button" class="icon-btn" data-action="diff-toggle-failed" aria-pressed="' + S.diffOnlyFailed + '" title="仅看失败">' + ic('filter') + '</button>' +
    '</div>';
  body.innerHTML = errHtml + reportHtml + pvHead +
    '<div class="results-grid"><div class="results-left">' +
    '<div class="results-tabs"><span class="field-label">变更文件目录树（只读）</span></div>' + groupsHtml() +
    '</div><div class="results-right">' + diffPaneHtml() + '</div></div>';
  applyDisabled();
}
