/* views/results.js —— 结果预览区（预览头 + 逐行 diff + 问题分组）渲染。纯视图。
 * 0.2.12 对齐原型 §2.3：不再有左侧结果树 —— 变更文件清单合并到侧栏 TreeView 的
 * 行尾徽标（N 处 / 失败），本面板只保留「结果预览 = 文件 diff」一件事。 */
import {
  S,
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

/** 0.2.14：双击无改动文件 → 结果预览区直接显示原始文件内容（行号 + 只读文本）。
 * 指令命中该文件后 plainPreview 被丢弃，自动切回修改前后对比（diffPaneHtml）。 */
function plainPaneHtml() {
  const pv = S.plainPreview;
  if (!pv || pv.uri !== S.activeDiff) return '';
  const head = '<div class="diff-head">' +
    '<span class="diff-title">' + esc(pv.path) + '</span>' +
    '<span class="pill">' + ic('file') + (pv.loading ? ' 正在读取原始文件…' : ' 原始文件 · 尚无修改') + '</span>' +
    '<span class="small muted">输入修改指令并命中此文件后，此处显示修改前后对比</span>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="icon-btn" data-action="open-file" data-uri="' + esc(pv.uri) + '" aria-label="在编辑器中查看 ' + esc(pv.path) + '" title="在编辑器中查看">' + ic('go-to-file') + '</button>' +
    '</div>';
  if (pv.error) {
    return '<div class="diff-pane">' + head + '<div class="pv-error">' + ic('warning') + ' ' + esc(pv.error) + '</div></div>';
  }
  const lines = String(pv.text || '').split('\n').map(function (t, i) {
    return { kind: 'ctx', text: t, oldNo: String(i + 1), newNo: '' };
  });
  const trunc = pv.truncated
    ? '<div class="diff-warn">' + ic('warning') + ' 内容已截断（只预览前 128KB）</div>' : '';
  return '<div class="diff-pane">' + head + trunc +
    '<div class="diff-scroll" role="list" aria-label="' + esc(pv.path) + ' 的原始内容">' + renderDiffLines(lines) + '</div></div>';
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

/** 0.2.12：问题分组（警示 / 解析失败 / 冲突 / 跳过说明）—— diff 下方紧凑折叠条，
 * 替代原「变更文件目录树」（变更文件已在侧栏行尾徽标与左侧树中可见）。 */

function issuesHtml() {
  const reasons = S.tree.filter(function (n) { return n.reason; });
  let html = countGroup('group-warnings', '警示', S.counts.warnings, 'warning', 'is-warn');
  html += countGroup('group-parseErrors', '解析失败', S.counts.parseErrors, 'error', 'is-bad');
  html += countGroup('group-conflicts', '冲突', S.counts.conflicts, 'issues', 'is-bad');
  if (reasons.length) {
    html += '<div class="group"><summary>' + ic('info') + ' 跳过说明 <span class="g-count">' + reasons.length + '</span></summary>' +
      '<div class="group-body">' + reasons.slice(0, 40).map(function (n) {
        return '<div class="group-item">' + ic(n.kind === 'dir' ? 'folder' : 'file') +
          '<span class="gi-path">' + esc(n.path) + '</span><span class="gi-reason" title="' + esc(n.reason) + '">' + esc(n.reason) + '</span></div>';
      }).join('') + '</div></div>';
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
    '<span class="small muted preview-hint">双击左侧文件：无修改看原文，有修改看对比</span>' +
    '<button type="button" class="icon-btn" data-action="diff-toggle-failed" aria-pressed="' + S.diffOnlyFailed + '" title="仅看失败">' + ic('filter') + '</button>' +
    '</div>';
  // 0.2.12 对齐原型 §2.3：预览区只有文件对比，占满整行；问题分组折叠在 diff 下方。
  const issues = issuesHtml();
  const emptyResults = !S.diffs.length && !S.counts.warnings && !S.counts.parseErrors &&
    !S.counts.conflicts && !S.report;
  const pane = plainPaneHtml() || diffPaneHtml();
  body.innerHTML = errHtml + reportHtml + pvHead +
    '<div class="preview-block">' + pane + '</div>' +
    (emptyResults ? '' : issues);
  applyDisabled();
}
