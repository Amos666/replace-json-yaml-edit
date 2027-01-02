/* views/shell.js —— 外壳视图（概览、底栏、错误条、审阅卡、预览弹框、步骤条）。纯视图。 */
import {
  post,
} from '../core/api';

import {
  isLocked,
  selectedUris,
  whitelistText,
} from '../core/filters';

import {
  flushPending,
} from '../core/protocol';

import {
  S,
  curEngine,
} from '../core/state';

import {
  t,
  translateStatic,
} from '../core/i18n';

import {
  el,
  esc,
  ic,
} from '../core/util';

import {
  applyDisabled,
} from './disabled';

import {
  renderInstructions,
} from './instructions';

import {
  renderDiffLines,
  renderResults,
} from './results';

import {
  renderScopePreserve,
} from './scope';

import {
  announce,
} from './widgets';

const STEPS = [
  { id: 1, label: '选要修改文件' },
  { id: 2, label: '写修改的命令' },
  { id: 3, label: '应用执行' },
];

/* ── 概览 / 错误条 / 审阅 / 底栏 ───────────────────────── */

export function renderOverview() {
  const c = S.counts;
  // 0.2.7 P0 U2/U8：范围摘要（根目录 · 已选 N/M · 格式分布），计数来自同一份 S 状态。
  const sumEl = el('ov-summary');
  if (sumEl) {
    const flat = Array.isArray(S.flat) ? S.flat : [];
    // U8：三处计数同源 —— 与筛选区/底栏一致（已选且未被结构化白名单锁定）
    const selected = flat.filter(function (f) { return f.checked === true && !isLocked(f); });
    const yaml = selected.filter(function (f) { return /ya?ml$/i.test(f.ext || ''); }).length;
    const json = selected.filter(function (f) { return /jsonc?$/i.test(f.ext || ''); }).length;
    const root = S.scopeRoot ? S.scopeRoot.split(/[\/]/).filter(Boolean).pop() : (S.workspaceName || t('工作区'));
    sumEl.innerHTML = ic('folder') + ' <b>' + esc(root || t('工作区')) + '</b>' +
      ' · ' + t('已选 <b>{n}</b>/{m} 个文件', { n: selected.length, m: flat.length }) +
      (selected.length ? ' · ' + yaml + ' YAML / ' + json + ' JSON' : '');
    // 0.2.9 UI对齐：把同一份摘要镜像到标题块副标题（宿主状态单一真相，UI 只渲染）。
    // 0.2.23：根目录按钮已移除（根目录管理在侧栏完成），仅保留副标题。
    const sub = el('tb-subtitle');
    if (sub) sub.innerHTML = esc(root || t('工作区')) + ' · ' + t('{n} 个文件已选', { n: selected.length }) +
      (selected.length ? ' · ' + yaml + ' YAML / ' + json + ' JSON' : '');
  }
  // 0.2.9：一级模式 tabs 移到内容区顶部，状态同步点也移到总览渲染（随每次状态更新刷新）
  const eng = curEngine();
  const tabS = el('tab-structured'), tabT = el('tab-text');
  if (tabS) tabS.setAttribute('aria-selected', String(eng === 'structured'));
  if (tabT) tabT.setAttribute('aria-selected', String(eng === 'text'));
  const plugTitle = el('plug-title');
  if (plugTitle) plugTitle.textContent = S.title || t('批量修改');
  const stats = [
    { k: 'changes', label: t('变更'), v: c.changes, ico: 'edit' },
    { k: 'files', label: t('文件'), v: c.files, ico: 'file' },
    { k: 'warnings', label: t('警示'), v: c.warnings, ico: 'warning', bad: 'warn' },
    { k: 'parseErrors', label: t('解析失败'), v: c.parseErrors, ico: 'error', bad: 'bad' },
    { k: 'conflicts', label: t('冲突'), v: c.conflicts, ico: 'issues', bad: 'bad' },
  ];
  el('ov-stats').innerHTML = stats.map(function (s) {
    return '<button type="button" class="ov-stat ' + (s.v > 0 && s.bad ? ('is-' + s.bad) : '') + '" data-action="jump" data-group="' + s.k + '" ' +
      'aria-label="' + s.label + ' ' + s.v + '，' + t('点击跳转到结果分组') + '" title="' + t('跳转到「{g}」分组', { g: s.label }) + '">' +
      ic(s.ico) + '<span class="ov-label">' + s.label + '</span><span class="ov-num">' + s.v + '</span></button>';
  }).join('');
  // 0.1.7 反馈：删掉「就绪 N/M」数量对比与进度条（逐文件广播是性能大头）。
  // 只保留手动刷新 / 取消两个图标入口。
  const scanning = S.phase === 'scanning';
  el('ov-scan').innerHTML =
    '<button type="button" class="icon-btn" data-action="scan" aria-label="' + t('重新载入文件列表') + '" title="' + t('重新载入文件列表') + '">' + ic('refresh') + '</button>' +
    '<button type="button" class="icon-btn" data-action="cancel-scan" aria-label="' + t('取消扫描') + '" ' + (scanning ? '' : 'aria-disabled="true" ') + 'title="' + (scanning ? t('取消当前扫描') : t('仅扫描进行中可取消')) + '">' + ic('close') + '</button>';
}

export function renderErrorStrip() {
  const box = el('error-strip');
  if (!S.errors.length) { box.hidden = true; box.innerHTML = ''; return; }
  const e = S.errors[S.errors.length - 1];
  box.hidden = false;
  box.innerHTML = ic('error') +
    '<div class="err-text"><strong>' + esc(e.message) + '</strong>' +
    (e.detail ? '<div class="err-detail">' + esc(e.detail) + '</div>' : '') + '</div>' +
    '<div class="err-actions">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="retry-scan">' + ic('refresh') + ' ' + t('重试扫描') + '</button>' +
    '<button type="button" class="icon-btn" data-action="dismiss-error" aria-label="' + t('关闭错误提示') + '" title="' + t('关闭') + '">' + ic('close') + '</button></div>';
}

function reviewActionsHtml() {
  return '<div class="review-actions">' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="review" data-ra="prev">' + ic('arrow-left') + ' ' + t('上一个') + '</button>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="review" data-ra="selectNext">' + t('选中并下一个') + ' ' + ic('arrow-right') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="review" data-ra="skip">' + t('跳过') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="review" data-ra="selectRest">' + t('全选剩余') + '</button>' +
    '<button type="button" class="btn btn-sec btn-sm" data-action="review" data-ra="end">' + t('结束审阅') + '</button></div>';
}

export function renderReview() {
  const card = el('review-card');
  if (!card) return; // 0.2.10：随文件范围区一起移除
  if (!S.review.active) { card.hidden = true; card.innerHTML = ''; return; }
  card.hidden = false;
  const r = S.review, it = r.item;
  const pct = r.total ? Math.round((r.index + 1) / r.total * 100) : 0;
  let head = '<div class="review-head"><span class="review-progress" role="progressbar" aria-valuemin="0" aria-valuemax="' + r.total + '" aria-valuenow="' + (r.index + 1) + '" aria-label="' + t('逐个审阅进度') + '">' +
    (r.index + 1) + ' / ' + r.total + ' <span class="progressbar"><i style="width:' + pct + '%"></i></span></span>' +
    (r.message ? '<span class="review-msg">' + esc(r.message) + '</span>' : '') + '</div>';
  if (!it) { card.innerHTML = head + '<div class="review-msg">' + esc(r.message || t('队列已结束')) + '</div>' + reviewActionsHtml(); return; }
  card.innerHTML = head +
    '<div class="review-path">' + ic('file') + ' ' + esc(it.path) + '</div>' +
    '<div class="review-badges"><span class="ext-badge">' + esc(it.ext || '') + '</span>' +
    '<span class="badge">' + t('适用 {n} 条指令', { n: it.instructionCount }) + '</span>' +
    '<span class="badge">' + t('预计 {n} 处变更', { n: it.changeCount }) + '</span></div>' +
    (it.diff ? '<div class="review-diff">' + renderDiffLines(it.diff.lines || []) + '</div>' : '') +
    reviewActionsHtml();
}

/* ── 0.1.2 三步向导 ─────────────────────────────────────── */

export function renderWizard() {
  const w = el('wizard'); if (!w) return;
  // 每步实时状态徽标：① 已选 N ② 指令 N ③ 变更 N（不抢主色，tabular-nums）
  const badgeLabels = [t('已选'), t('指令'), t('变更')];
  // 脚本镜像指令（yqScript）不计入「指令 N」徽标
  const badgeVals = [selectedUris().length, S.instructions.filter(function (i) { return i.yqScript === undefined; }).length, S.counts.changes || 0];
  const steps = STEPS.map(function (st, i) {
    return (i ? '<span class="wiz-sep" aria-hidden="true"></span>' : '') +
      '<button type="button" class="wiz-step' + (st.id < S.step ? ' is-done' : '') + '" data-action="wizard-step" data-step="' + st.id + '"' +
      (S.step === st.id ? ' aria-current="step"' : '') + ' title="' + t('跳到第 {n} 步：{label}', { n: st.id, label: st.label }) + '">' +
      '<span class="wiz-n">' + (st.id < S.step ? ic('check') : st.id) + '</span>' + esc(t(st.label)) +
      '<span class="wiz-badge"><span class="wb-label">' + badgeLabels[i] + '</span><span class="wb-n">' + badgeVals[i] + '</span></span>' +
      '</button>';
  }).join('');
  // 0.1.7 反馈：删除「扫描文件」按钮，改为设定目录/筛选条件后自动载入。
  // 0.1.9：前一步/后一步引导统一由底栏提供，向导条不再重复按钮（步骤本身可点跳转）。
  w.innerHTML = steps;
  const h = el('wiz-hint');
  if (h) {
    const hints = [
      t('默认全部不选中，点「全选匹配」加入修改列表；换筛选条件不会清空已选，可多次追加（仅 {scope} 显示并可修改，其它后缀已隐藏）。', { scope: whitelistText() || t('全部类型') }),
      t('添加指令：设置 / 删除 / 新增值，或切到文本 sed 做正则替换。'),
      t('核对 Diff 后点「应用」一次提交并保存，误改可一键回退。'),
    ];
    h.innerHTML = ic('info') + '<span>' + esc(hints[S.step - 1] || hints[0]) + '</span>';
  }
  renderStepFooters();
}

/** 每步区块底部的「步骤落点」：左侧状态摘要 + 右侧下一步主 CTA（第③步落点是底栏，不加）。 */

function renderStepFooters() {
  const sf = el('scope-footer');
  if (sf) sf.innerHTML = ''; // 第①步落点已合并进「文件选择器」底部的确认条（实时刷新）
  const inf = el('ins-footer');
  if (inf) inf.innerHTML = ''; // 下一步引导统一由底栏提供
}

/** 换步统一入口：先 flush 未落定编辑，再换步；进入第③步时按需自动预览一次。 */

export function gotoStep(st) {
  flushPending(); // 换步前先把未落定的编辑发给宿主，避免下一步拿到过期结果
  S.step = (st >= 1 && st <= 3) ? st : 1;
  const single = document.body.classList.contains('single-page');
  renderWizard(); applyStep(); renderBottomBar(); renderResults(); applyDisabled();
  if (single) {
    // 单页：步骤条已隐藏，仅滚动到目标 section；diff 由宿主 postDiffs 自动刷新。
    const target = { 1: 'sec-scope', 2: 'sec-instructions', 3: 'sec-results' }[S.step];
    const n = target ? el(target) : null;
    if (n && n.scrollIntoView) n.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  announce(t('已进入第 {n} 步：{label}', { n: S.step, label: t(STEPS[S.step - 1].label) }));
  if (S.step === 3 && S.phase !== 'applying' && S.phase !== 'scanning') {
    post({ type: 'previewAll' });
  }
}

function applyStep() {
  // 0.2.7 P0：单页模式下所有 section 同时显示，不再按 step 隐藏。
  // 保留 wizard-hidden class 仅作兼容（CSS 在 single-page 下覆盖为 display:block）。
  if (document.body.classList.contains('single-page')) return;
  const shown = { 1: 'sec-scope', 2: 'sec-instructions', 3: 'sec-results' }[S.step] || 'sec-scope';
  ['sec-instructions', 'sec-scope', 'sec-results'].forEach(function (id) {
    const n = el(id); if (n) n.classList.toggle('wizard-hidden', shown !== id);
  });
}

/* ── 0.1.2 双击文件预览 ─────────────────────────────────── */
/** 0.2.7 P3 F16：设置浮层（只读，展示宿主配置项与修改位置）。
 * 0.2.12 对齐原型设置页 §5：按「写入与安全 / 预览 / 表达式 / 历史与回退」分组展示。
 * 0.2.18 i18n：顶部新增「界面语言」切换（跟随系统 / 中文 / English），切换后宿主重发 init。 */

export function showSettings() {
  const body = el('settings-body');
  if (body) {
    const cfg = 'batchReplace.';
    const row = function (t0, d, key) {
      return '<div class="set-row"><div class="desc"><div class="t">' + esc(t0) + '</div>' +
        '<div class="d">' + d + '</div></div>' +
        '<div class="ctl"><code class="set-key">' + esc(key) + '</code></div></div>';
    };
    const langBtn = function (loc, label) {
      return '<button type="button" class="btn btn-sec btn-sm lang-btn' + (S.localePref === loc ? ' on' : '') +
        '" data-action="set-locale" data-locale="' + loc + '" aria-pressed="' + (S.localePref === loc) + '">' + label + '</button>';
    };
    body.innerHTML =
      '<div class="set-group"><h3>' + ic('globe') + t('界面语言') + '</h3>' +
      '<div class="set-row"><div class="desc"><div class="t">' + t('界面语言') + '</div>' +
      '<div class="d">' + t('默认跟随 VS Code 环境语言；可手动固定为中文或 English，切换立即生效。') + '</div></div>' +
      '<div class="ctl lang-pick">' + langBtn('auto', t('跟随系统')) + langBtn('zh', '中文') + langBtn('en', 'English') + '</div></div>' +
      '</div>' +
      '<div class="settings-note">' + t('以下配置在 VS Code 的 <code>settings.json</code> 中修改（搜索 <code>{cfg}</code>）。写入前会校验文件哈希并备份到 <code>.batchedit/backups/</code>，误改可一键回退。', { cfg: esc(cfg) }) + '</div>' +
      '<div class="set-group"><h3>' + ic('save') + t('写入与安全') + '</h3>' +
      row(t('应用前自动备份'), t('写入前把原文件复制到 <code>.batchedit/backups/</code>，支持一键整体回退（内置行为）。'), t('（内置）')) +
      row(t('写入前校验文件哈希'), t('预览生成后若文件被外部修改，跳过写入并在报告中说明。'), t('（内置）')) +
      row(t('最大同时处理文件数'), t('文件树最多拉取多少个文件；超大工作区建议调低后用筛选收敛范围。'), cfg + 'maxFiles') +
      row(t('单文件大小上限'), t('超过该大小的文件由文本引擎跳过。'), cfg + 'maxFileSizeMB') +
      row(t('单文件命中上限'), t('单条指令在一个文件内最多产生的匹配数，超出截断并警示。'), cfg + 'maxMatchesPerFile') +
      '</div>' +
      '<div class="set-group"><h3>' + ic('target') + t('预览') + '</h3>' +
      row(t('默认排除目录'), t('扫描文件树时排除的 glob（默认排除 node_modules / dist / 以 . 开头的隐藏文件与目录）。可在侧栏「文件显示规则」面板添加或修改。'), cfg + 'defaultExclude') +
      row(t('只显示文件'), t('文件树只保留命中这些 glob 的文件（如 **/*.json），留空显示全部；与排除规则可同时配置、同时生效。可在侧栏「文件显示规则」面板添加或修改。'), cfg + 'includeOnly') +
      row(t('实时计算命中'), t('指令或勾选变化后自动轻量重算并刷新 diff 与行尾徽标。'), t('（内置）')) +
      '</div>' +
      '<div class="set-group"><h3>' + ic('symbol-function') + t('表达式') + '</h3>' +
      row(t('结构化语法'), t('路径 <code>$.a.b[0].c</code> / JS 正则文本引擎；yq 脚本为 yq v4 子集（实验性）。'), t('（内置）')) +
      row(t('表达式集目录'), t('导入/导出的表达式集默认存放在工作区 <code>.batchedit/</code>；根目录与过滤条件随集保存（文件勾选状态除外）。'), t('（内置）')) +
      '</div>' +
      '<div class="set-group"><h3>' + ic('history') + t('历史与回退') + '</h3>' +
      row(t('一键回退'), t('每次应用保存原文快照；「一键回退」把上次应用的全部文件整体还原（Ctrl+Alt+Z）。'), t('（内置）')) +
      row(t('备用快捷键'), t('启用 <code>Ctrl+Alt+Shift+B</code> 作为打开面板的备用快捷键。'), cfg + 'enableAltShortcut') +
      '</div>';
  }
  const m = el('settings-modal'); if (m) m.hidden = false;
}

export function hideSettings() { const m = el('settings-modal'); if (m) m.hidden = true; }

export function hidePreview() { const m = el('preview-modal'); if (m) m.hidden = true; }

/** 0.2.6：渲染预览弹框正文（文本 / 结构节点两视图）。 */

export function renderPreviewBody(p) {
  const body = el('preview-body');
  if (!body) return;
  if (p.error) { body.innerHTML = '<div class="pv-error">' + ic('warning') + ' ' + esc(p.error) + '</div>'; return; }
  if (S.pvView === 'structure' && S.pvNodes.length) {
    let html = '<div class="pv-nodes">';
    html += '<div class="pv-nodes-head"><span>' + t('路径（点击复制）') + '</span><span>' + t('类型 / 值') + '</span></div>';
    S.pvNodes.forEach(function (n) {
      html += '<div class="pv-node-row" data-node-path="' + esc(n.path) + '">' +
        '<button type="button" class="pv-node-copy" data-action="copy-node-path" data-path="' + esc(n.path) + '" title="' + t('复制路径 {p}', { p: n.path }) + '">' +
          '<span class="pv-node-path">' + esc(n.path) + '</span>' + ic('copy') +
        '</button>' +
        '<span class="pv-node-meta"><span class="pv-node-type">' + esc(n.type) + '</span><span class="pv-node-val" title="' + esc(n.preview) + '">' + esc(n.preview) + '</span><span class="pv-node-line">L' + n.line + '</span></span>' +
        '</div>';
    });
    html += '</div>';
    body.innerHTML = html;
    return;
  }
  const lines = String(p.text || '').split('\n');
  const shown = lines.slice(0, 1500);
  const linePaths = S.pvLinePaths || [];
  let html = '<div class="pv-code">';
  shown.forEach(function (ln, i) {
    const p2 = linePaths[i] || '';
    html += '<div class="pv-line' + (p2 ? ' has-path' : '') + '"' +
      (p2 ? ' data-path="' + esc(p2) + '" title="' + esc(p2) + '"' : '') +
      '><span class="pv-no">' + (i + 1) +
      '</span><span class="pv-text">' + esc(ln || ' ') + '</span></div>';
  });
  html += '</div>';
  body.innerHTML = html;
}

export function onFileContent(p) {
  // 0.2.14：结果预览区的原始文件内容（双击无改动文件）→ 渲染进结果区，不开弹框
  if (p && p.into === 'results') {
    S.plainPreview = {
      uri: p.uri || '',
      path: p.path || p.uri || '',
      text: String(p.text || ''),
      truncated: !!p.truncated,
      error: p.error || '',
      loading: false,
      linePaths: Array.isArray(p.linePaths) ? p.linePaths : [],
    };
    renderResults();
    return;
  }
  S.previewUri = p.uri || '';
  S.pvLinePaths = Array.isArray(p.linePaths) ? p.linePaths : [];
  const title = el('preview-title');
  if (title) {
    title.innerHTML = ic('file') + '<span class="pv-path">' + esc(p.path || p.uri || '') + '</span>' +
      (p.ext ? '<span class="badge ext-badge">' + esc(p.ext) + '</span>' : '');
  }
  S.pvText = String(p.text || '');
  S.pvNodes = Array.isArray(p.nodes) ? p.nodes : [];
  if (!S.pvNodes.length) S.pvView = 'text';
  const tb = el('pv-toolbar');
  if (tb) {
    let bar = '';
    if (S.pvNodes.length) {
      bar += '<div class="seg" role="group" aria-label="' + t('预览视图') + '">' +
        '<button type="button" class="seg-btn" data-action="pv-view" data-view="text" aria-pressed="' + (S.pvView === 'text') + '">' + t('文本') + '</button>' +
        '<button type="button" class="seg-btn" data-action="pv-view" data-view="structure" aria-pressed="' + (S.pvView === 'structure') + '">' + t('结构节点 ({n})', { n: S.pvNodes.length }) + '</button>' +
        '</div>';
    }
    bar += ic('info') + '<span>' + t('源文件只读预览 · 用于定位要修改的值，不会改动文件') + '</span>';
    tb.innerHTML = bar;
  }
  const body = el('preview-body');
  renderPreviewBody(p);
  const note = el('pv-note-inline');
  if (note && p.truncated && S.pvView === 'text') {
    note.innerHTML = ic('warning') + ' ' + t('内容已截断（只预览前 128KB / 节点只取前 1500 行）');
  } else if (note) note.innerHTML = '';
  const m = el('preview-modal');
  if (m) { m.hidden = false; const b = m.querySelector('[data-action="preview-close"]'); if (b) b.focus(); }
}

function bottomBarNavHtml() {
  const step = S.step;
  const labels = ['', '写修改命令', '预览并应用'];
  const hints = [
    '',
    '第 ① 步：确认要修改的文件范围',
    '第 ② 步：写好要写入 / 删除的命令',
  ];
  const prev = step > 1
    ? '<button type="button" class="btn btn-sec" data-action="wizard-step" data-step="' + (step - 1) + '">' + ic('arrow-left') + ' ' + t('上一步') + '</button>'
    : '';
  const next = '<button type="button" class="btn btn-primary" data-action="wizard-step" data-step="' + (step + 1) + '">' +
    t('下一步：{label}', { label: t(labels[step]) }) + ' ' + ic('arrow-right') + '</button>';
  return '<div class="bb-nav">' +
    '<span class="bb-nav-hint">' + ic('info') + ' ' + esc(t(hints[step])) + '</span>' +
    '<span class="row-spacer"></span>' + prev + next + '</div>';
}

function bottomBarActionsHtml() {
  const n = S.counts.changes || 0, f = S.counts.files || 0;
  const sel = selectedUris().length;
  const disabled = sel === 0 || S.phase === 'applying';
  return '<div class="bb-stats">' + t('变更 <span class="bb-n">{n}</span> · 文件 <span class="bb-n">{f}</span> · 已选 <span class="bb-n">{s}</span>', { n: n, f: f, s: sel }) + '</div>' +
    '<div class="bb-actions">' +
    '<button type="button" class="btn btn-sec" data-action="preview-all">' + ic('preview') + ' ' + t('重新预览') + '</button>' +
    '<button type="button" class="btn btn-primary" data-action="apply"' + (disabled ? ' aria-disabled="true"' : '') +
    ' title="' + (disabled ? t('请先选择文件范围或等待应用完成') : t('点击即保存所选变更（无需确认），误改可一键回退')) + '">' +
    ic('check') + ' ' + t('应用修改（{f} 文件 / {n} 处）', { f: f, n: n }) + ic('arrow-right') + '</button>' +
    '<button type="button" class="btn btn-sec" data-action="undo-last"' + (S.canUndo ? '' : ' aria-disabled="true"') +
    ' title="' + (S.canUndo ? t('把上次应用过的 {n} 个文件整体还原并保存', { n: S.undoFiles }) : t('暂无可回退的批量修改')) + '">' +
    ic('discard') + ' ' + t('一键回退') + '</button>' +
    '</div>' +
    '<div class="bb-hint">' + ic('info') + ' ' + t('应用即全部保存 · 误改可一键回退（Ctrl+Alt+Z）') + '</div>';
}

export function renderBottomBar() {
  const bb = el('bottombar');
  if (S.review.active) {
    bb.innerHTML = '<div class="bb-review">' +
      '<button type="button" class="btn btn-sec" data-action="review" data-ra="prev">' + ic('arrow-left') + ' ' + t('上一个') + '</button>' +
      '<span class="review-progress" role="progressbar" aria-valuemin="0" aria-valuemax="' + S.review.total + '" aria-valuenow="' + (S.review.index + 1) + '" aria-label="' + t('审阅进度') + '">' + (S.review.index + 1) + ' / ' + S.review.total + '</span>' +
      '<button type="button" class="btn btn-primary" data-action="review" data-ra="selectNext">' + t('选中并下一个') + ' ' + ic('arrow-right') + '</button>' +
      '<button type="button" class="btn btn-sec" data-action="review" data-ra="skip">' + t('跳过') + '</button>' +
      '<button type="button" class="btn btn-sec btn-sm" data-action="review" data-ra="selectRest">' + t('全选剩余') + '</button>' +
      '<button type="button" class="btn btn-sec" data-action="review" data-ra="end">' + t('结束') + '</button></div>';
    return;
  }
  // 0.2.7 P0：单页模式动作条常驻（唯一主按钮「应用修改」）；分步模式保留旧逻辑。
  const single = document.body.classList.contains('single-page');
  bb.innerHTML = (single || S.step === 3) ? bottomBarActionsHtml() : bottomBarNavHtml();
}

/* ── 总渲染 ─────────────────────────────────────────────── */

export function renderAll() {
  translateStatic();
  renderOverview();
  renderErrorStrip();
  renderInstructions();
  renderScopePreserve();
  renderResults();
  renderReview();
  renderBottomBar();
  renderWizard();
  applyStep();
  applyDisabled();
}
