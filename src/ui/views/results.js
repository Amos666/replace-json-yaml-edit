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
  t as tr,
} from '../core/i18n';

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
    (n > 0 ? '<div class="issue-line">' + ic(ico) + ' ' + tr('共 {n} 项{label}，请逐条核对后应用。', { n: n, label: label }) + '</div>' : '<div class="issue-line">' + tr('无') + '</div>') +
    '</div></div>';
}

/* ── 0.2.20 diff 渲染：统一（原文/审阅卡）与左右对比（结果预览默认）两种布局 ── */

/** 中段字符 LCS：返回两侧「变更区间」列表与匹配长度（对齐 VS Code 行内 diff 算法）。 */
function lcsRuns(mx, my) {
  const n = mx.length, m = my.length, w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i -= 1) {
    const row = i * w, next = row + w;
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[row + j] = mx[i] === my[j] ? dp[next + j + 1] + 1 : Math.max(dp[next + j], dp[row + j + 1]);
    }
  }
  const ops = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (mx[i] === my[j]) { ops.push(1); i += 1; j += 1; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push(-1); i += 1; }
    else { ops.push(2); j += 1; }
  }
  while (i < n) { ops.push(-1); i += 1; }
  while (j < m) { ops.push(2); j += 1; }
  const del = [], add = [];
  let lcs = 0, ix = 0, jy = 0;
  for (const op of ops) {
    if (op === 1) { lcs += 1; ix += 1; jy += 1; continue; }
    const arr = op === -1 ? del : add;
    const at = op === -1 ? ix : jy;
    const last = arr[arr.length - 1];
    if (last && last[1] === at) last[1] = at + 1; else arr.push([at, at + 1]);
    if (op === -1) ix += 1; else jy += 1;
  }
  return { del: del, add: add, lcs: lcs };
}

/** 相邻 del/add 配对行内做字符级 diff（git 提交同款高亮）：
 * 公共前后缀裁剪 → 中段 LCS 得到若干变更区间；纯插入/纯删除只标新增/删除侧；
 * 几乎整行重写（相似度过低）不给行内高亮，只留整行底色 —— 与 VS Code 一致。 */
function charChangeRuns(x, y) {
  const minLen = Math.min(x.length, y.length);
  let p = 0;
  while (p < minLen && x[p] === y[p]) p += 1;
  let sf = 0;
  while (sf < x.length - p && sf < y.length - p && x[x.length - 1 - sf] === y[y.length - 1 - sf]) sf += 1;
  const mx = x.slice(p, x.length - sf);
  const my = y.slice(p, y.length - sf);
  if (!mx.length) return my.length ? { del: [], add: [[p, p + my.length]] } : { del: [], add: [] };
  if (!my.length) return { del: [[p, p + mx.length]], add: [] };
  const wide = Math.max(mx.length, my.length);
  let runs;
  if (mx.length * my.length <= 500000) runs = lcsRuns(mx, my);
  else runs = { del: [[0, mx.length]], add: [[0, my.length]], lcs: 0 };
  if (wide > 12 && runs.lcs * 3 < wide) return { del: [], add: [] };
  const shift = function (list) {
    return list.map(function (r) { return [p + r[0], p + r[1]]; });
  };
  return { del: shift(runs.del), add: shift(runs.add) };
}

/** 连续 remove/add 块按序号配对（remove[i] ↔ add[i]，VS Code/git 同款），
 * 纯插入/纯删除行不配对。返回 Map<行对象, Array<[start, end]>>。 */
function computeWordRuns(shown) {
  const isChange = function (l) { return l.kind === 'remove' || l.kind === 'add'; };
  const runs = new Map();
  let i = 0;
  while (i < shown.length) {
    if (!isChange(shown[i])) { i += 1; continue; }
    const dels = [], adds = [];
    while (i < shown.length && isChange(shown[i])) {
      (shown[i].kind === 'remove' ? dels : adds).push(shown[i]);
      i += 1;
    }
    const n = Math.min(dels.length, adds.length);
    for (let k = 0; k < n; k += 1) {
      const r = charChangeRuns(dels[k].text, adds[k].text);
      if (r.del.length) runs.set(dels[k], r.del);
      if (r.add.length) runs.set(adds[k], r.add);
    }
  }
  return runs;
}

function lineTextHtml(l, runs) {
  if (runs && runs.length) {
    const wc = l.kind === 'remove' ? 'word-del' : (l.kind === 'add' ? 'word-add' : 'word-hi');
    let html = '';
    let pos = 0;
    for (let k = 0; k < runs.length; k += 1) {
      const s = runs[k][0], e = runs[k][1];
      if (s > pos) html += esc(l.text.slice(pos, s));
      html += '<mark class="' + wc + '">' + esc(l.text.slice(s, e)) + '</mark>';
      pos = e;
    }
    if (pos < l.text.length) html += esc(l.text.slice(pos));
    return html;
  }
  return esc(l.text);
}

function lineAria(l) {
  const oldNo = l.oldNo == null ? '' : l.oldNo;
  const newNo = l.newNo == null ? '' : l.newNo;
  return l.kind === 'remove' ? tr('删除第 {n} 行：{text}', { n: oldNo, text: l.text })
    : (l.kind === 'add' ? tr('新增第 {n} 行：{text}', { n: newNo, text: l.text }) : tr('上下文第 {n} 行：{text}', { n: oldNo, text: l.text }));
}

/** 结构化命中的行：悬停 title 显示 路径 → 新值，行尾复制按钮 + 双击复制 key 路径。 */
function pathTipHtml(l) {
  if (!l.path) return { tip: '', copy: '', cls: '' };
  const tip = l.path + (l.value ? ' → ' + l.value : '');
  const copy = '<button type="button" class="icon-btn line-copy" data-action="copy-node-path" data-path="' + esc(l.path) +
    '" aria-label="' + esc(tr('复制路径 {p}', { p: l.path })) + '" title="' + esc(tr('复制路径 {p}', { p: l.path })) + '">' + ic('copy') + '</button>';
  return { tip: ' title="' + esc(tip) + '"', copy: copy, cls: ' has-path' };
}

function diffLineHtml(l, runs, gutterNo, extraCls) {
  const sign = l.kind === 'remove' ? '−' : (l.kind === 'add' ? '+' : ' ');
  const pt = pathTipHtml(l);
  return '<div class="diff-line ' + (l.kind === 'remove' ? 'del' : (l.kind === 'add' ? 'add' : 'ctx')) + (pt.cls || '') + (extraCls || '') +
    '" role="listitem" aria-label="' + esc(lineAria(l)) + '"' + (l.path ? ' data-path="' + esc(l.path) + '"' : '') + pt.tip + '>' +
    '<span class="gutter" aria-hidden="true">' + esc(gutterNo) + '</span>' +
    '<span class="sign" aria-hidden="true">' + sign + '</span>' +
    '<span class="text">' + lineTextHtml(l, runs) + '</span>' + pt.copy + '</div>';
}

/** 左右对比：相邻 remove/add 配对成一行，ctx 行左右同显，单侧缺行补空格子。 */
function pairRows(shown) {
  const rows = [];
  for (let i = 0; i < shown.length; i += 1) {
    const l = shown[i];
    if (l.kind === 'remove') {
      const nxt = shown[i + 1];
      if (nxt && nxt.kind === 'add') { rows.push({ left: l, right: nxt }); i += 1; }
      else rows.push({ left: l, right: null });
    } else if (l.kind === 'add') {
      rows.push({ left: null, right: l });
    } else {
      rows.push({ left: l, right: l });
    }
  }
  return rows;
}

export function renderDiffLines(lines, opts) {
  const split = !!(opts && opts.split);
  if (S.diffTextMode) {
    return '<pre class="diff-textmode">' + lines.map(function (l) {
      const t = esc(l.text);
      if (l.kind === 'remove') return '<span class="tm-del">− ' + t + '</span>';
      if (l.kind === 'add') return '<span class="tm-add">+ ' + t + '</span>';
      return '  ' + t;
    }).join('\n') + '</pre>';
  }
  const shown = S.diffIgnoreWs
    ? lines.filter(function (l) {
      // 宿主 diff 的上下文行 kind 是 'context'，原文预览本地行是 'ctx' —— 统一按非 remove/add 判断
      return (l.kind === 'remove' || l.kind === 'add') || l.text.trim() !== '';
    })
    : lines;
  const wordRuns = computeWordRuns(shown);
  if (split) {
    return pairRows(shown).map(function (r) {
      const left = r.left
        ? diffLineHtml(r.left, wordRuns.get(r.left), r.left.oldNo == null ? '' : r.left.oldNo, ' sbs-left')
        : '<div class="diff-line sbs-empty" aria-hidden="true"></div>';
      const right = r.right
        ? diffLineHtml(r.right, wordRuns.get(r.right), r.right.newNo == null ? '' : r.right.newNo, ' sbs-right')
        : '<div class="diff-line sbs-empty" aria-hidden="true"></div>';
      return '<div class="sbs-row">' + left + right + '</div>';
    }).join('');
  }
  return shown.map(function (l) {
    const no = l.oldNo != null ? l.oldNo : l.newNo;
    return diffLineHtml(l, wordRuns.get(l), no == null ? '' : no);
  }).join('');
}

/** 0.2.14：双击无改动文件 → 结果预览区直接显示原始文件内容（行号 + 只读文本）。
 * 指令命中该文件后 plainPreview 被丢弃，自动切回修改前后对比（diffPaneHtml）。 */
function plainPaneHtml() {
  const pv = S.plainPreview;
  if (!pv || pv.uri !== S.activeDiff) return '';
  const head = '<div class="diff-head">' +
    '<span class="diff-title">' + esc(pv.path) + '</span>' +
    '<span class="pill">' + ic('file') + (pv.loading ? ' ' + tr('正在读取原始文件…') : ' ' + tr('原始文件 · 尚无修改')) + '</span>' +
    '<span class="small muted">' + tr('输入修改指令并命中此文件后，此处显示修改前后对比') + '</span>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="icon-btn" data-action="open-file" data-uri="' + esc(pv.uri) + '" aria-label="' + esc(tr('在编辑器中查看 {p}', { p: pv.path })) + '" title="' + tr('在编辑器中查看') + '">' + ic('go-to-file') + '</button>' +
    '</div>';
  if (pv.error) {
    return '<div class="diff-pane">' + head + '<div class="pv-error">' + ic('warning') + ' ' + esc(pv.error) + '</div></div>';
  }
  const lines = String(pv.text || '').split('\n').map(function (t, i) {
    return { kind: 'ctx', text: t, oldNo: String(i + 1), newNo: '', path: (pv.linePaths && pv.linePaths[i]) || '' };
  });
  const trunc = pv.truncated
    ? '<div class="diff-warn">' + ic('warning') + ' ' + tr('内容已截断（只预览前 128KB）') + '</div>' : '';
  return '<div class="diff-pane">' + head + trunc +
    '<div class="diff-scroll" role="list" aria-label="' + esc(pv.path) + ' ' + tr('的原始内容') + '">' + renderDiffLines(lines) + '</div></div>';
}

function diffPaneHtml() {
  if (!S.diffs.length) {
    const hint = S.flat && S.flat.length && !S.flat.some(function (f) { return f.checked; })
      ? tr('尚未选择文件。请在左侧侧栏勾选要修改的文件。')
      : (!S.instructions.length ? tr('尚无命令。请在上方写一条修改指令。') : tr('尚无 Diff。检查命令是否命中文件，或点击「重新预览」。'));
    return '<div class="diff-pane"><div class="diff-head"><span class="diff-title">' + tr('Diff 预览') + '</span></div>' +
      emptyState('diff-multiple', hint, tr('重新预览'), 'preview-all') + '</div>';
  }
  // F9：仅看失败
  const list = S.diffOnlyFailed ? S.diffs.filter(function (d) { return d.failed; }) : S.diffs;
  if (!list.length) {
    return '<div class="diff-pane"><div class="diff-head"><span class="diff-title">' + tr('Diff 预览') + '</span></div>' +
      emptyState('diff-multiple', tr('没有失败文件。'), tr('显示全部'), 'diff-toggle-failed') + '</div>';
  }
  const cur = list.find(function (d) { return d.uri === S.activeDiff; }) || list[0];
  S.activeDiff = cur.uri;
  const idx = list.indexOf(cur);
  const opts = list.map(function (d) {
    return '<option value="' + esc(d.uri) + '"' + (d.uri === cur.uri ? ' selected' : '') + '>' + esc(d.path) + '</option>';
  }).join('');
  const warn = S.counts.warnings > 0
    ? '<div class="diff-warn">' + ic('warning') + ' ' + tr('存在 {n} 处警示，请逐条核对后再应用', { n: S.counts.warnings }) + '</div>' : '';
  const failedBtn = '<button type="button" class="btn btn-sec btn-sm" data-action="diff-toggle-failed" aria-pressed="' + S.diffOnlyFailed + '" title="' + tr('只看有失败/冲突的文件') + '">' + (S.diffOnlyFailed ? tr('显示全部') : tr('仅看失败')) + '</button>';
  const nav = '<button type="button" class="icon-btn" data-action="diff-prev" aria-label="' + tr('上一个文件') + '" title="' + tr('上一个文件') + '"' + (idx <= 0 ? ' aria-disabled="true"' : '') + '>' + ic('arrow-left') + '</button>' +
    '<button type="button" class="icon-btn" data-action="diff-next" aria-label="' + tr('下一个文件') + '" title="' + tr('下一个文件') + '"' + (idx >= list.length - 1 ? ' aria-disabled="true"' : '') + '>' + ic('arrow-right') + '</button>';
  const changeCount = cur.lines ? cur.lines.filter(function (l) { return l.kind === 'add' || l.kind === 'remove'; }).length : 0;
  const foot = '<div class="diff-foot">' + ic('check') + ' ' + tr('预览副本已计算 {n} 处差异，尚未写入磁盘', { n: changeCount }) +
    '<span class="spacer"></span><span class="muted">' + tr('写入前校验文件哈希 · 备份至 .batchedit/backups/') + '</span></div>';
  return '<div class="diff-pane"><div class="diff-head">' +
    '<span class="diff-title">' + esc(cur.path) + '</span>' +
    '<span class="pill ok">' + tr('{n} 处修改', { n: changeCount }) + '</span>' +
    '<select class="diff-file-select" id="diff-file-select" aria-label="' + tr('选择查看的文件 Diff') + '">' + opts + '</select>' +
    nav +
    '<span class="diff-ws"><span class="small muted">' + tr('忽略空白') + '</span><button type="button" class="switch' + (S.diffIgnoreWs ? ' on' : '') + '" data-action="diff-toggle-ws" aria-pressed="' + S.diffIgnoreWs + '" aria-label="' + tr('忽略空白') + '" title="' + tr('忽略空白上下文行') + '"></button></span>' +
    failedBtn +
    '<div class="seg seg-view" role="group" aria-label="' + tr('Diff 视图') + '">' +
      '<button type="button" class="seg-btn' + (!S.diffTextMode ? ' on' : '') + '" data-action="diff-mode" data-view="split" aria-pressed="' + (!S.diffTextMode) + '" title="' + tr('左右对比') + '">' + ic('split-horizontal') + '</button>' +
      '<button type="button" class="seg-btn' + (S.diffTextMode ? ' on' : '') + '" data-action="diff-mode" data-view="text" aria-pressed="' + S.diffTextMode + '" title="' + tr('文本视图') + '">' + ic('notebook') + '</button>' +
    '</div>' +
    '<button type="button" class="icon-btn" data-action="open-file" data-uri="' + esc(cur.uri) + '" aria-label="' + esc(tr('在编辑器中查看 {p}', { p: cur.path })) + '" title="' + tr('在编辑器中查看') + '">' + ic('go-to-file') + '</button>' +
    '</div>' + warn +
    '<div class="diff-scroll' + (S.diffTextMode ? '' : ' diff-split') + '" role="list" aria-label="' + esc(cur.path) + ' ' + tr('的逐行 diff') + '">' + renderDiffLines(cur.lines || [], { split: !S.diffTextMode }) + '</div>' + foot + '</div>';
}

function reportPanelHtml(r) {
  const c = function (x) { return esc(x); };
  const skip = (r.skipped || []).map(function (s) { return '<div class="rl-item">' + ic('warning') + '<span>' + c(s.uri) + ' — ' + c(s.reason) + '</span></div>'; }).join('');
  const conf = (r.conflicts || []).map(function (s) { return '<div class="rl-item">' + ic('issues') + '<span>' + c(s.uri) + ' — ' + c((s.instructionIds || []).join(', ')) + '</span></div>'; }).join('');
  const det = (r.details || []).slice(0, 40).map(function (d) { return '<div class="rl-item">' + ic('file') + '<span>' + c(d.path) + ' · ' + c(d.changeCount) + ' ' + tr('处') + '</span></div>'; }).join('');
  return '<div class="report-panel"><div class="report-head">' + ic('pass') + ' <strong>' + tr('执行报告') + '</strong><span class="sec-note">' + c(r.appliedAt || '') + '</span></div>' +
    '<div class="report-grid">' +
    '<div class="report-cell"><div class="rc-n">' + c(r.changedFiles) + '</div><div class="rc-l">' + tr('变更文件') + '</div></div>' +
    '<div class="report-cell"><div class="rc-n">' + c(r.changes) + '</div><div class="rc-l">' + tr('变更处数') + '</div></div>' +
    '<div class="report-cell"><div class="rc-n">' + (r.skipped || []).length + '</div><div class="rc-l">' + tr('跳过') + '</div></div>' +
    '</div>' +
    (skip || conf || det ? '<div class="report-list">' + skip + conf + det + '</div>' : '') +
    '<div class="report-actions">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="export-report">' + ic('cloud-upload') + ' ' + tr('导出报告') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="history">' + ic('history') + ' ' + tr('查看报告') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="report-close">' + ic('close') + ' ' + tr('返回结果') + '</button>' +
    '</div></div>';
}

/** 0.2.12：问题分组（警示 / 解析失败 / 冲突 / 跳过说明）—— diff 下方紧凑折叠条，
 * 替代原「变更文件目录树」（变更文件已在侧栏行尾徽标与左侧树中可见）。 */

function issuesHtml() {
  const reasons = S.tree.filter(function (n) { return n.reason; });
  let html = countGroup('group-warnings', tr('警示'), S.counts.warnings, 'warning', 'is-warn');
  html += countGroup('group-parseErrors', tr('解析失败'), S.counts.parseErrors, 'error', 'is-bad');
  html += countGroup('group-conflicts', tr('冲突'), S.counts.conflicts, 'issues', 'is-bad');
  if (reasons.length) {
    html += '<div class="group"><summary>' + ic('info') + ' ' + tr('跳过说明') + ' <span class="g-count">' + reasons.length + '</span></summary>' +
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
    ic('target') + '<span>' + tr('结果预览') + '</span>' +
    '<span class="pill ok">' + tr('{f} 个文件 / {c} 处', { f: S.counts.files || 0, c: S.counts.changes || 0 }) + '</span>' +
    (failedN ? '<span class="pill err">' + tr('{n} 个失败', { n: failedN }) + '</span>' : '') +
    '<span class="spacer"></span>' +
    '<span class="small muted preview-hint">' + tr('双击左侧文件：无修改看原文，有修改看对比') + '</span>' +
    '<button type="button" class="icon-btn" data-action="diff-toggle-failed" aria-pressed="' + S.diffOnlyFailed + '" title="' + tr('仅看失败') + '">' + ic('filter') + '</button>' +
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
