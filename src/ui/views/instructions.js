/* views/instructions.js —— 指令区（表单 / 表达式）渲染。
 * 纯视图：读 S 产出 HTML；不直接改 S，交互一律经 commitInstructions 回写宿主。 */
import {
  sendScope,
} from '../core/protocol';

import {
  S,
  curEngine,
  policyScope,
  scopeText,
} from '../core/state';

import {
  el,
  esc,
  ic,
  uid,
} from '../core/util';

import {
  applyDisabled,
} from './disabled';

import {
  tagEditor,
} from './tags';

import {
  emptyState,
  errBox,
  panelHtml,
  skeletonHtml,
} from './widgets';

/* ── 指令区渲染 ─────────────────────────────────────────── */

export function newInstruction() {
  const engine = curEngine();
  const base = { id: uid(), enabled: true, engine: engine };
  if (engine === 'structured') {
    const fmt = S.targetFormat === 'yaml' ? 'yaml' : 'json';
    return Object.assign(base, {
      format: fmt, fileScope: { mode: 'fixed', format: fmt },
      kind: 'set', path: '', value: '', valueType: undefined, scope: 'all',
    });
  }
  return Object.assign(base, {
    textOp: 'replace', pattern: '', replacement: '', flags: 'g', fileScope: policyScope(),
  });
}

export function applyPolicyToActive() {
  let ins = S.instructions.find(function (i) { return i.id === S.activeInstructionId && i.engine === 'text'; });
  if (!ins) ins = S.instructions.find(function (i) { return i.engine === 'text'; });
  if (!ins) return;
  S.activeInstructionId = ins.id;
  ins.fileScope = policyScope();
  sendScope(ins);
}

function insScopeEditHtml(ins) {
  const fs = ins.fileScope || { mode: 'all' };
  const mode = fs.mode === 'custom' ? 'custom' : 'all';
  const inc = Array.isArray(fs.include) ? fs.include : [];
  const exc = Array.isArray(fs.exclude) ? fs.exclude : [];
  return '<div class="ins-scope-edit">' +
    '<div class="policy-radios">' +
    '<label class="radio"><input type="radio" name="ins-scope-' + esc(ins.id) + '" data-action="ins-scope-mode" data-id="' + esc(ins.id) + '" data-mode="all" ' + (mode === 'all' ? 'checked' : '') + '> 全部类型（不过滤）</label>' +
    '<label class="radio"><input type="radio" name="ins-scope-' + esc(ins.id) + '" data-action="ins-scope-mode" data-id="' + esc(ins.id) + '" data-mode="custom" ' + (mode === 'custom' ? 'checked' : '') + '> 自定义</label>' +
    '</div>' +
    (mode === 'custom'
      ? '<div class="tag-line"><span class="tag-label">包含</span>' + tagEditor('ins:' + ins.id + ':include', inc, 'py / .env / Dockerfile / *.tf*，回车添加') + '</div>' +
        '<div class="tag-line"><span class="tag-label">排除</span>' + tagEditor('ins:' + ins.id + ':exclude', exc, '*.min.js / *.lock，回车添加') + '</div>'
      : '<div class="sec-note">当前作用于全部文件类型，二进制/非 UTF-8 会自动跳过。</div>') +
    '</div>';
}

/** 0.2.6：指令的高级区——值来源（字面量/表达式）+ 条件（when）。*/

function insAdvancedHtml(ins) {
  const isExpr = !!ins.valueExpr;
  const whens = Array.isArray(ins.when) ? ins.when : [];
  const ops = [['eq', '等于'], ['ne', '不等于'], ['gt', '大于'], ['gte', '大于等于'],
    ['lt', '小于'], ['lte', '小于等于'], ['contains', '包含'], ['exists', '存在'], ['notExists', '不存在']];
  const vts = ['string', 'number', 'boolean', 'null', 'object', 'array'];
  let condHtml = '';
  if (!whens.length) {
    condHtml = '<div class="when-empty">无条件（始终应用）。可添加条件，仅当满足时才应用该指令。</div>';
  } else {
    condHtml = whens.map(function (w, idx) {
      const op = w.op || 'eq';
      const noVal = op === 'exists' || op === 'notExists';
      return '<div class="when-row" data-when-idx="' + idx + '">' +
        '<input class="when-path" type="text" data-when-field="path" data-id="' + esc(ins.id) + '" data-idx="' + idx + '" value="' + esc(w.path || '') + '" placeholder="$.a.b" aria-label="条件路径" spellcheck="false">' +
        '<select class="when-op" data-when-field="op" data-id="' + esc(ins.id) + '" data-idx="' + idx + '" aria-label="条件操作符">' +
        ops.map(function (o) { return '<option value="' + o[0] + '"' + (op === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
        (noVal ? '' :
          '<input class="when-value" type="text" data-when-field="value" data-id="' + esc(ins.id) + '" data-idx="' + idx + '" value="' + esc(w.value || '') + '" placeholder="比较值" aria-label="条件比较值" spellcheck="false">' +
          '<select class="when-vt" data-when-field="valueType" data-id="' + esc(ins.id) + '" data-idx="' + idx + '" aria-label="比较值类型">' +
          vts.map(function (t) { return '<option value="' + t + '"' + ((w.valueType || 'string') === t ? ' selected' : '') + '>' + t + '</option>'; }).join('') + '</select>') +
        '<button type="button" class="icon-btn when-del" data-action="del-when" data-id="' + esc(ins.id) + '" data-idx="' + idx + '" aria-label="删除该条件" title="删除条件">' + ic('close') + '</button>' +
        '</div>';
    }).join('');
  }
  return '<div class="ins-advanced" data-advanced-of="' + esc(ins.id) + '">' +
    '<div class="adv-block">' +
      '<div class="adv-label">值来源</div>' +
      '<div class="seg" role="group" aria-label="值来源">' +
        '<button type="button" class="seg-btn" data-action="ins-valmode" data-id="' + esc(ins.id) + '" data-mode="literal" aria-pressed="' + (!isExpr) + '">字面量</button>' +
        '<button type="button" class="seg-btn" data-action="ins-valmode" data-id="' + esc(ins.id) + '" data-mode="expr" aria-pressed="' + (isExpr) + '">表达式</button>' +
      '</div>' +
      (isExpr
        ? '<div class="adv-hint">' + ic('info') + ' 读取的是扫描时的原值。支持 ${$.a.b} 取值、+ - * /、concat(...)。例：${$.price} * ${$.qty}</div>'
        : '') +
    '</div>' +
    '<div class="adv-block">' +
      '<div class="adv-label">执行条件 <button type="button" class="btn btn-sec btn-sm" data-action="add-when" data-id="' + esc(ins.id) + '">' + ic('add') + ' 添加条件</button></div>' +
      condHtml +
    '</div>' +
    '</div>';
}

/**
 * 0.2.9：文本模式专属面板（对齐原型 panel-text）。
 *
 * 原型把「字面量 / sed（高级）」作为文本模式的二级形态，各自有专属编辑区：
 *   字面量 → 查找 / 替换为 + 三个开关（区分大小写 / 全字 / 仅首次）
 *   sed    → sed 表达式代码区 + 每行独立执行提示
 *
 * 本工程文本引擎底层是 JS RegExp（textOp=replace / deleteLine + pattern/flags），
 * 因此字面量子模式把「查找串」转义成正则后填进同一条指令，不新增后端能力。
 */
function literalPanelHtml(ins) {
  const lit = ins.literal === true;
  const caseSensitive = ins.litCaseSensitive !== false;   // 默认区分大小写
  const wholeWord = ins.litWholeWord === true;
  const firstOnly = ins.litFirstOnly === true;
  return '<div class="text-literal">' +
    '<div class="text-fields">' +
      '<span class="label">查找</span>' +
      '<input class="input mono" data-ins-field="literalFind" value="' + esc(ins.litFind || '') + '" placeholder="timeout: 30" spellcheck="false" aria-label="查找（字面量）">' +
      '<span class="label">替换为</span>' +
      '<input class="input mono" data-ins-field="literalReplace" value="' + esc(ins.litReplace || '') + '" placeholder="timeout: 45" spellcheck="false" aria-label="替换为">' +
    '</div>' +
    '<div class="opt-row">' +
      '<div class="opt"><button type="button" class="switch' + (caseSensitive ? ' on' : '') + '" data-action="toggle-lit-case" data-id="' + esc(ins.id) + '" aria-pressed="' + caseSensitive + '" aria-label="区分大小写"></button><span>区分大小写</span></div>' +
      '<div class="opt"><button type="button" class="switch' + (wholeWord ? ' on' : '') + '" data-action="toggle-lit-word" data-id="' + esc(ins.id) + '" aria-pressed="' + wholeWord + '" aria-label="全字匹配"></button><span>全字匹配</span></div>' +
      '<div class="opt"><button type="button" class="switch' + (firstOnly ? ' on' : '') + '" data-action="toggle-lit-first" data-id="' + esc(ins.id) + '" aria-pressed="' + firstOnly + '" aria-label="仅替换每行首次出现"></button><span>仅替换每行首次出现</span></div>' +
      '<div class="opt"><button type="button" class="btn btn-sm btn-sec" data-action="ins-submode" data-mode="sed">需要正则？切到 sed</button></div>' +
    '</div>' +
    '<div class="warn-bar">' + ic('info') +
      ' 字面量替换不做转义、也不会匹配正则元字符；需要正则或分组替换时切到 <code>sed（高级）</code>。</div>' +
    '</div>';
}

function renderInsRow(ins) {
  const structured = ins.engine === 'structured';
  const off = !ins.enabled;
  const opField = structured ? 'kind' : 'textOp';
  const opVal = ins[opField] || (structured ? 'set' : 'replace');
  const ops = structured
    ? [['set', '设置值'], ['delete', '删除'], ['insert', '新增']]
    : [['replace', '替换'], ['deleteLine', '删除行']];
  const hasValue = !(opVal === 'delete' || opVal === 'deleteLine');
  const fs = ins.fileScope || { mode: 'all' };

  let scopeCtrl;
  if (structured) {
    const fmt = ins.format || (fs.mode === 'fixed' ? fs.format : 'json');
    scopeCtrl = '<div class="seg" role="group" aria-label="目标格式（决定该指令固定扩展名）">' +
      '<button type="button" class="seg-btn" data-action="ins-format" data-id="' + esc(ins.id) + '" data-format="json" aria-pressed="' + (fmt === 'json') + '" title="固定为 *.json, *.jsonc">JSON</button>' +
      '<button type="button" class="seg-btn" data-action="ins-format" data-id="' + esc(ins.id) + '" data-format="yaml" aria-pressed="' + (fmt === 'yaml') + '" title="固定为 *.yaml, *.yml">YAML</button>' +
      '</div>';
  } else {
    scopeCtrl = '<button type="button" class="ins-scope-btn" data-action="toggle-ins-scope" data-id="' + esc(ins.id) + '" aria-expanded="' + (S.scopeEditId === ins.id) + '" title="编辑该指令适用扩展名（fileScope）">' +
      ic('globe') + ' ' + esc(scopeText(fs)) + ' ' + ic(S.scopeEditId === ins.id ? 'chevron-down' : 'chevron-right') + '</button>';
  }

  const exprMode = structured && ins.valueExpr !== undefined && ins.valueExpr !== null;
  const valInput = hasValue
    ? (exprMode
      ? '<input class="ins-text ins-value is-expr" type="text" data-ins-field="valueExpr" value="' + esc(ins.valueExpr || '') + '" placeholder="${$.a} + ${$.b} / concat($.x, \'-\', $.y)" aria-label="派生值表达式" spellcheck="false">'
      : '<input class="ins-text ins-value" type="text" data-ins-field="' + (structured ? 'value' : 'replacement') + '" value="' + esc(ins[structured ? 'value' : 'replacement'] || '') + '" placeholder="' + (structured ? '新值' : '替换为（$1..$9）') + '" aria-label="' + (structured ? '新值' : '替换为') + '">')
    : '';
  const typeOrFlags = structured
    ? '<select class="ins-type" data-ins-field="valueType" aria-label="值类型"' + (opVal === 'delete' ? ' disabled' : '') + '>' +
      '<option value=""' + (!ins.valueType ? ' selected' : '') + '>沿用旧值</option>' +
      ['string', 'number', 'boolean', 'null', 'object', 'array'].map(function (t) {
        return '<option value="' + t + '"' + (ins.valueType === t ? ' selected' : '') + '>' + t + '</option>';
      }).join('') + '</select>'
    : '<input class="ins-flags" type="text" data-ins-field="flags" value="' + esc(ins.flags || '') + '" placeholder="g" aria-label="正则标志 g/i/m" title="仅接受 g / i / m 组合；无 g 时仅替换首个命中">';

  const meta1 = (structured ? ic('bracket-dot') + ' 结构化' : ic('regex') + ' 文本 sed');
  const meta2 = ic(fs.mode === 'fixed' ? 'lock' : 'globe') + ' ' + esc(scopeText(fs));
  const meta3 = structured ? '路径：$.a.b[0].c / $.items[*].name'
    : (opVal === 'deleteLine' ? '删除匹配整行（含换行符）' : 'JS 正则 · $1..$9 反向引用');

  return '<div class="ins-row' + (off ? ' is-off' : '') + '" data-id="' + esc(ins.id) + '" data-ins-row="1">' +
    '<div class="ins-main">' +
    '<label class="ins-enable" title="启用/禁用该指令（不删除）"><input type="checkbox" data-ins-field="enabled" ' + (ins.enabled ? 'checked' : '') + ' aria-label="启用该指令"></label>' +
    '<select class="ins-op" data-ins-field="' + opField + '" aria-label="操作类型">' +
    ops.map(function (o) { return '<option value="' + o[0] + '"' + (opVal === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') +
    '</select>' +
    (!structured ? '<button type="button" class="btn btn-sec btn-sm ins-literal-btn" data-action="toggle-literal" data-id="' + esc(ins.id) + '" aria-pressed="' + (!!ins.literal) + '" title="字面量模式：查找串自动转义为正则，不做转义/元字符匹配">' + (ins.literal ? '字面量✓' : '字面量') + '</button>' : '') +
    scopeCtrl +
    '<input class="ins-text ins-path" type="text" data-ins-field="' + (structured ? 'path' : 'pattern') + '" value="' + esc(ins[structured ? 'path' : 'pattern'] || '') + '" placeholder="' + (structured ? '路径 $.a.b[0].c' : (ins.literal ? '查找（字面量，自动转义）' : '模式（JS 正则源文本）')) + '" aria-label="' + (structured ? '结构化路径' : (ins.literal ? '查找字面量' : '匹配模式')) + '">' +
    valInput + typeOrFlags +
    (structured && hasValue ? '<select class="ins-strict" data-ins-field="strict" aria-label="变更策略" title="宽松：目标状态不符时跳过；严格：目标状态不符时报错并记录">' +
      '<option value=""' + (!ins.strict ? ' selected' : '') + '>宽松</option>' +
      '<option value="1"' + (ins.strict ? ' selected' : '') + '>严格</option>' +
      '</select>' : '') +
    (structured ? '<button type="button" class="icon-btn ins-adv" data-action="toggle-ins-adv" data-id="' + esc(ins.id) + '" aria-expanded="' + (S.exprEditId === ins.id) + '" aria-label="表达式与条件（高级）" title="派生值表达式 / 条件判断">' + ic('symbol-function') + (ins.valueExpr || (ins.when && ins.when.length) ? ' *' : '') + '</button>' : '') +
    '<button type="button" class="icon-btn ins-del" data-action="del-ins" data-id="' + esc(ins.id) + '" aria-label="删除该指令" title="删除指令">' + ic('trash') + '</button>' +
    '</div>' +
    '<div class="ins-meta"><span>' + meta1 + '</span><span>' + meta2 + '</span><span>' + meta3 + '</span></div>' +
    (structured && S.exprEditId === ins.id ? insAdvancedHtml(ins) : '') +
    ((S.scopeEditId === ins.id && !structured) ? insScopeEditHtml(ins) : '') +
    '</div>';
}

function renderInsStatsHtml() {
  const eng = curEngine();
  const title = eng === 'structured' ? '旧值分布统计（防误伤）' : '命中样本预览（前 3 个片段及上下文）';
  const ico = eng === 'structured' ? 'graph' : 'search';
  const diffs = S.diffs.slice(0, 200); // 大工作区只统计前 200 个文件，避免渲染卡顿
  const removes = [];
  diffs.forEach(function (d) {
    (d.lines || []).forEach(function (l) { if (l.kind === 'remove') removes.push(l.text); });
  });
  if (eng === 'structured') {
    const freq = Object.create(null);
    removes.forEach(function (t) { const k = (t.trim().slice(0, 80) || '(空)'); freq[k] = (freq[k] || 0) + 1; });
    const entries = Object.keys(freq).map(function (k) { return [k, freq[k]]; }).sort(function (a, b) { return b[1] - a[1]; }).slice(0, 6);
    const max = entries.length ? entries[0][1] : 1;
    const rows = entries.length
      ? entries.map(function (e) {
        return '<div class="dist-row"><span class="dist-val" title="' + esc(e[0]) + '">' + esc(e[0]) + '</span>' +
          '<span class="dist-bar"><i style="width:' + Math.round(e[1] / max * 100) + '%"></i></span>' +
          '<span class="dist-n">' + e[1] + '</span></div>';
      }).join('')
      : '<div class="dist-row"><span class="dist-val">预览 Diff 后显示旧值分布</span></div>';
    return panelHtml(ico, title, rows);
  }
  const samples = [];
  for (const d of S.diffs.slice(0, 200)) {
    const lines = d.lines || [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].kind === 'remove') {
        samples.push({
          path: d.path, ctx: (lines[i - 1] && lines[i - 1].kind === 'context') ? lines[i - 1].text : '',
          old: lines[i].text, nw: (lines[i + 1] && lines[i + 1].kind === 'add') ? lines[i + 1].text : '',
        });
        if (samples.length >= 3) break;
      }
    }
    if (samples.length >= 3) break;
  }
  const rows = samples.length
    ? samples.map(function (s) {
      return '<div class="sample-item"><span class="s-ctx">' + esc(s.path) + ' ' + esc(s.ctx) + '</span>' +
        '<span class="s-old">− ' + esc(s.old) + '</span><span class="s-new">+ ' + esc(s.nw) + '</span></div>';
    }).join('')
    : '<div class="sample-item"><span class="s-ctx">预览 Diff 后显示前 3 个命中片段及上下文一行</span></div>';
  return panelHtml(ico, title, rows);
}

export function renderInsStats() { const n = el('ins-stats'); if (n) n.innerHTML = renderInsStatsHtml(); }

/* ── 0.2.8 VIEW（纯渲染，无业务逻辑）：表达式语法高亮 ──────
 * 输入：脚本文本；输出：带高亮 span 的 HTML。仅识别 yq 最小子集的 token，
 * 高亮只作用于「影子层」，真实输入仍在 textarea（透明文字），不改任何消息。
 */

export function yqHighlight(text) {
  const lines = String(text || '').split('\n');
  return lines.map(function (ln) {
    if (!ln) return '<span class="cl"></span>';
    // 注释
    if (/^\s*#/.test(ln)) return '<span class="cc">' + esc(ln) + '</span>';
    // token：路径（.a.b）、函数 del、比较、数字、操作符、标点
    let out = '';
    const re = /(\.[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*)|(\bdel\b)|(-?\b\d+(?:\.\d+)?\b)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(==|!=|>=|<=|[=+*/|>])|([().,\[\]])/g;
    let last = 0, m;
    while ((m = re.exec(ln)) !== null) {
      if (m.index > last) out += '<span class="cx">' + esc(ln.slice(last, m.index)) + '</span>';
      const cls = m[1] ? 'cv' : m[2] ? 'cf' : m[3] ? 'cn' : m[4] ? 'cs' : m[5] ? 'co' : 'cp';
      out += '<span class="' + cls + '">' + esc(m[0]) + '</span>';
      last = m.index + m[0].length;
    }
    if (last < ln.length) out += '<span class="cx">' + esc(ln.slice(last)) + '</span>';
    return out;
  }).join('\n');
}

/** 0.2.8：yq 表达式编辑器（行号 gutter + 高亮影子 + 透明 textarea），贴近原型 big-code。 */

function yqEditorHtml(script) {
  const ln = String(script || '').split('\n');
  const nums = ln.map(function (_, i) { return '<div>' + (i + 1) + '</div>'; }).join('');
  const taH = Math.max(3, ln.length) * 1.55 + 'em';
  return '<div class="expr-area">' +
    '<div class="field-label">修改表达式</div>' +
    '<div class="big-code">' +
      '<div class="gutter" aria-hidden="true">' + nums + '</div>' +
      '<div class="code-wrap">' +
        '<pre class="code-hl" id="yq-hl" aria-hidden="true">' + yqHighlight(script) + '</pre>' +
        '<textarea class="yq-textarea" id="yq-input" data-ins-field="yqScript" spellcheck="false" style="height:' + taH + '" aria-label="修改表达式">' + esc(script || '') + '</textarea>' +
      '</div>' +
    '</div>' +
    '<div class="hint-line">每个文件独立处理<span class="dot">·</span>YAML 输出为 YAML，JSON 输出为 JSON<span class="dot">·</span>只注入表达式，不注入 Shell 命令</div>' +
    '</div>';
}

/** 0.2.8 VIEW：兼容性与结果约束信息块（文案对齐我们自己的字节写入+快照回退语义）。 */

function constraintsHtml() {
  return '<div class="constraints">' +
    '<h4>兼容性与结果约束</h4>' +
    '<ul>' +
      '<li><b>语法方言固定为 yq v4 子集</b>（实验性）。复杂语法（select / if / env / 递归）一期不支持，会在预览中标注跳过原因。</li>' +
      '<li><b>逐文件处理并保留键序、注释与缩进</b>；表达式读取扫描时的原值。无法保证语义级保留的情况（如锚点、标签、折叠标量）会在预览中说明并显示逐行差异。</li>' +
      '<li><b>写入前校验文件哈希</b>，误改可用「一键回退」按原文快照整体还原；不做逐处撤销。</li>' +
    '</ul>' +
    '<div class="note">差异语义由扩展定义，不等同于 JSON Patch 的 <span class="mono">add</span>：父路径缺失或类型不符时默认跳过（严格策略下报错）。写入采用字节落盘，不打开编辑器标签。</div>' +
    '</div>';
}

export function renderInstructions() {
  const eng = curEngine();
  el('tab-structured').setAttribute('aria-selected', String(eng === 'structured'));
  el('tab-text').setAttribute('aria-selected', String(eng === 'text'));
  const body = el('ins-body');
  if (!S.hasInit) { body.innerHTML = skeletonHtml(3); return; }
  const list = S.instructions.filter(function (i) { return i.engine === eng; });
  const total = S.instructions.length;
  const mixed = S.instructions.some(function (i) { return i.engine === 'structured'; }) &&
    S.instructions.some(function (i) { return i.engine === 'text'; });
  const subSeg = eng === 'structured'
    ? '<div class="seg" role="group" aria-label="结构化二级模式">' +
      '<button type="button" class="seg-btn" data-action="ins-submode" data-mode="form" aria-pressed="' + (S.insSubMode === 'form') + '">表单</button>' +
      '<button type="button" class="seg-btn" data-action="ins-submode" data-mode="expr" aria-pressed="' + (S.insSubMode === 'expr') + '">表达式</button>' +
      '</div>'
    : '<div class="seg" role="group" aria-label="文本二级模式">' +
      '<button type="button" class="seg-btn" data-action="text-submode" data-mode="literal" aria-pressed="' + (S.textSubMode !== 'sed') + '">字面量</button>' +
      '<button type="button" class="seg-btn" data-action="text-submode" data-mode="sed" aria-pressed="' + (S.textSubMode === 'sed') + '">sed（高级）</button>' +
      '</div>';
  // 0.2.8 UI对齐：mode-bar（二级 seg + 语言/适用范围标签 + 载入示例）
  const langLabel = eng === 'structured'
    ? 'yq v4 · Mike Farah · YAML + JSON'
    : '已选 ' + (Array.isArray(S.flat) ? S.flat.filter(function (f) { return f.checked; }).length : 0) + ' 个文件（含 .yml / .json）';
  let html = '<div class="mode-bar">' +
    subSeg +
    '<span class="label">' + (eng === 'structured' ? '语言' : '适用范围') + '</span>' +
    '<span class="lang-select"><span>' + esc(langLabel) + '</span>' + ic('chevron-down') + '</span>' +
    '<span class="spacer"></span>' +
    '<button type="button" class="btn btn-primary btn-sm" data-action="add-ins">' + ic('add') + ' 添加' + (eng === 'structured' ? (S.insSubMode === 'expr' ? '指令' : '操作') : '指令') + '</button>' +
    '<button type="button" class="btn btn-sm" data-action="load-example">' + ic('symbol-function') + ' 载入示例</button>' +
    '</div>';
  if (eng === 'text' && S.textSubMode !== 'sed') {
    // 0.2.9：字面量子模式 → 专属面板（查找/替换为 + 三个开关）
    const litIns = S.instructions.find(function (i) { return i.engine === 'text' && i.literal; });
    if (litIns) {
      html += literalPanelHtml(litIns);
    } else {
      html += '<div class="text-literal">' +
        '<div class="text-fields">' +
          '<span class="label">查找</span>' +
          '<input class="input mono" data-ins-field="literalFind" value="" placeholder="timeout: 30" spellcheck="false" aria-label="查找（字面量）">' +
          '<span class="label">替换为</span>' +
          '<input class="input mono" data-ins-field="literalReplace" value="" placeholder="timeout: 45" spellcheck="false" aria-label="替换为">' +
        '</div>' +
        '<div class="opt-row">' +
          '<div class="opt"><button type="button" class="switch on" data-action="toggle-lit-case" aria-pressed="true" aria-label="区分大小写"></button><span>区分大小写</span></div>' +
          '<div class="opt"><button type="button" class="switch" data-action="toggle-lit-word" aria-pressed="false" aria-label="全字匹配"></button><span>全字匹配</span></div>' +
          '<div class="opt"><button type="button" class="switch" data-action="toggle-lit-first" aria-pressed="false" aria-label="仅替换每行首次出现"></button><span>仅替换每行首次出现</span></div>' +
          '<div class="opt"><button type="button" class="btn btn-sm btn-sec" data-action="text-submode" data-mode="sed">需要正则？切到 sed</button></div>' +
        '</div>' +
        '<div class="warn-bar">' + ic('info') +
          ' 字面量替换不做转义、也不会匹配正则元字符；需要正则或分组替换时切到 <code>sed（高级）</code>。</div>' +
        '</div>';
    }
  } else if (eng === 'text' && S.textSubMode === 'sed') {
    // 0.2.9：sed 子模式 → 表达式代码区（每行一条 JS 正则替换）
    const sedIns = S.instructions.find(function (i) { return i.engine === 'text' && !i.literal; });
    html += '<div class="expr-area">' +
      '<div class="field-label">sed 表达式（每行一条）</div>' +
      '<div class="big-code">' +
        '<div class="gutter" aria-hidden="true">' +
          (sedIns && sedIns.pattern ? String(sedIns.pattern).split('\n').map(function (_, i) { return '<div>' + (i + 1) + '</div>'; }).join('') : '<div>1</div>') +
        '</div>' +
        '<div class="code-wrap">' +
          '<pre class="code-hl" id="sed-hl" aria-hidden="true">' + esc(sedIns ? sedIns.pattern : '') + '</pre>' +
          '<textarea class="yq-textarea" id="sed-input" data-ins-field="sedPattern" spellcheck="false" style="height:' + ((sedIns && sedIns.pattern ? Math.max(3, String(sedIns.pattern).split('\n').length) : 3) * 1.55) + 'em" aria-label="sed 表达式">' + esc(sedIns ? sedIns.pattern : '') + '</textarea>' +
        '</div>' +
      '</div>' +
      '<div class="hint-line">每行独立执行<span class="dot">·</span>不支持跨行匹配<span class="dot">·</span>仅注入表达式，不注入 Shell 命令</div>' +
      '</div>';
  } else if (eng === 'structured' && S.insSubMode === 'expr') {
    // 0.2.8：原型 big-code 编辑器（行号 + 高亮影子 + 透明 textarea）
    const yqIns = S.instructions.find(function (i) { return i.yqScript !== undefined; });
    html += yqEditorHtml(yqIns ? yqIns.yqScript : '');
    // 表达式模式警示条（对齐原型：= 是创建或覆盖）
    html += '<div class="warn-bar">' + ic('warning') +
      ' 注意：<code>=</code> 是「创建或覆盖」，不是「仅新增」；需要严格区分新增和修改时，使用表单模式。</div>';
    html += constraintsHtml();
  } else if (!list.length) {
    html += emptyState('edit', '暂无指令，点「添加」配置批量修改。', '添加第一条指令', 'add-ins');
  } else {
    html += '<div class="ins-list">' + list.map(renderInsRow).join('') + '</div>';
  }
  if (S.errors.length) html += errBox(S.errors[S.errors.length - 1].message);
  // 0.2.7 P1 F5：模式级警示条（位置固定在编辑区下方）
  const hasInsert = list.some(function (i) { return (i.kind || '') === 'insert'; });
  if (eng === 'structured' && S.insSubMode !== 'expr') {
    html += '<div class="warn-bar' + (hasInsert ? ' danger' : '') + '">' + ic('warning') +
      ' 注意：结构化「新增」对已存在的键会覆盖（当修改处理）；需要严格区分新增/修改时，把该指令的「变更策略」设为严格。</div>';
  } else if (eng === 'text' && S.textSubMode === 'sed') {
    html += '<div class="warn-bar danger">' + ic('warning') +
      ' 文本模式直接改写原始文本，不解析 YAML 结构：可能破坏缩进、注释与引号风格。应用前请确认「结果预览」的逐行差异。</div>';
  }
  // 表达式模式下无旧值分布统计，不渲染空标题（贴近原型连续面板）
  if (!(eng === 'structured' && S.insSubMode === 'expr')) {
    html += '<div class="ins-stats" id="ins-stats">' + renderInsStatsHtml() + '</div>';
  }
  body.innerHTML = html;
  applyDisabled();
}
