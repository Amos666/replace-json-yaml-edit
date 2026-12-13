/**
 * split-panel.mjs —— 【一次性迁移工具】把 0.2.8 的 src/ui/panel.js（2700 行单体 IIFE）
 * 拆成文件级分层的 ES 模块。
 *
 * 说明：0.2.9 已完成该迁移，产物就是当前的 src/ui/{core,views,ui}/*.js + main.js，
 * 原单体文件已删除。本脚本保留下来是为了说明「这次拆分是怎么做出来的、可复现」，
 * 需要重跑时可用 `git show <0.2.8 commit>:src/ui/panel.js` 取回原始输入。
 *
 *
 * 做法：
 *   1. 用 TypeScript 解析器精确取到 IIFE 内每个顶层语句的源码区间（不用正则猜边界）；
 *   2. 按映射表把语句归入模块；
 *   3. 扫描各模块源码，算出它引用了别的模块里的哪些符号 → 自动生成 import / export；
 *   4. 产出 src/ui/{core,views,ui}/*.js 与 src/ui/main.js 入口。
 *
 * 分层：
 *   core/   纯逻辑与状态（api / util / state / protocol / filters）
 *   views/  纯渲染（widgets / disabled / instructions / scope / results / shell）
 *   ui/     交互与宿主消息（actions / events / host）
 *   main.js 唯一装配点
 */
import ts from 'typescript';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src/ui/panel.js');
if (!existsSync(SRC)) {
  throw new Error('原始 src/ui/panel.js 已删除（0.2.9 已完成迁移）。如需重跑：git show <commit>:src/ui/panel.js > src/ui/panel.js');
}

// ── 模块归属表 ────────────────────────────────────────────────
const MODULE_MAP = {
  'core/api.js': ['vscode', 'post'],
  'core/util.js': ['esc', 'el', 'ic', 'uid', 'debounce', 'timers'],
  'core/state.js': [
    'PREFS', 'S',
    'zeroCounts', 'persist', 'bumpFlatVersion', 'rebuildMaps',
    'normalizeFilter', 'normalizeSelection', 'normalizeIns',
    'curEngine', 'policyScope', 'scopeText', 'shortRoot', 'ariaChecked',
  ],
  'core/protocol.js': [
    'commitInstructions', 'sendScope', 'sendFilter', 'sendGlob', 'flushPending',
  ],
  'core/filters.js': [
    'globToRegex', 'tokenMatches', 'parseFilter', 'matchFilter',
    'rowToken', 'rowMatches', 'composeRaw', 'passFilter', 'filterStateKey',
    'filterSummary', 'validateGlob', 'hitPathSet', 'visibleFlat',
    'structuredWhitelist', 'whitelistText', 'isLocked', 'viewSelectState',
    'lockedByPath', 'lockBadgeHtml', 'hitUris', 'selectedUris',
  ],
  'views/widgets.js': [
    'skeletonHtml', 'emptyState', 'panelHtml', 'errBox', 'highlight',
    'toast', 'announce', 'toastTimer',
  ],
  'views/tags.js': ['tagEditor', 'findTagInput'],
  'views/disabled.js': ['markDisabled', 'setSectionDisabled', 'applyDisabled'],
  'views/instructions.js': [
    'newInstruction', 'applyPolicyToActive',
    'insScopeEditHtml', 'insAdvancedHtml', 'renderInsRow',
    'renderInsStatsHtml', 'renderInsStats', 'yqHighlight', 'yqEditorHtml',
    'constraintsHtml', 'renderInstructions',
  ],
  'views/scope.js': [
    'filterEchoHtml', 'renderFilterEcho', 'crumbHtml', 'condRowHtml',
    'advancedFilterHtml', 'chipsHtml', 'batchbarHtml', 'treeToolbarHtml',
    'globPanelHtml', 'isExpanded', 'buildDirStats', 'countHitsUnder', 'selText',
    'dirCheckState', 'truncatedHtml', 'treeRowHtml', 'renderTreeNode',
    'flatRowHtml', 'renderTree', 'renderFlat', 'treeOrFlatHtml', 'initRoving',
    'setRoving', 'focusRow', 'renderScope', 'preserveFocus', 'renderScopePreserve',
    'MAX_ROWS', 'policyTextHtml',
  ],
  'views/results.js': [
    'opBadges', 'countGroup', 'renderDiffLines', 'diffPaneHtml', 'reportPanelHtml',
    'resultTreeHtml', 'countChangedUnder', 'groupsHtml', 'renderResults',
  ],
  'views/shell.js': [
    'STEPS',
    'renderOverview', 'renderErrorStrip', 'reviewActionsHtml', 'renderReview',
    'renderWizard', 'renderStepFooters', 'gotoStep', 'applyStep',
    'showSettings', 'hideSettings', 'hidePreview', 'renderPreviewBody',
    'onFileContent', 'bottomBarNavHtml', 'bottomBarActionsHtml', 'renderBottomBar',
    'renderAll',
  ],
  'ui/actions.js': [
    'reviewAction', 'toggleReviewCurrent', 'showConfirm', 'hideConfirm',
    'requestApply', 'buildExpressionSet',
    'openDirMenu', 'closeDirMenu',
    'onPolicyChanged', 'onGlobChanged', 'onInsScopeChanged', 'tagList',
  ],
  'ui/events.js': [
    'onClick', 'onInput', 'onChange', 'onFocusIn', 'handleTreeKey', 'onKeyDown',
    'openPreviewFor', 'previewTargetFrom', 'switchDiffFromResultTree', 'onDblClick',
    'lastTriPath', 'lastPreviewPath',
  ],
  'ui/host.js': [
    'onInit', 'onTree', 'onState', 'onPreview', 'onReview', 'onReport',
    'onUndoState', 'onError',
  ],
};

// 跨模块共享的可变变量 → 收敛到 core/state.js 的 rt holder
// （ESM 的 import 绑定只读，导入方无法赋值，故用对象属性承载）
const RT_VARS = [
  'flatByPath', 'flatVersion', 'visCache', 'hitCache', 'selCache',
  'dirStats', 'confirmCallback',
];

const MODULE_OF = new Map();
for (const [mod, names] of Object.entries(MODULE_MAP)) {
  for (const n of names) MODULE_OF.set(n, mod);
}
for (const n of RT_VARS) MODULE_OF.set(n, 'core/state.js');
MODULE_OF.set('rt', 'core/state.js');

const HEADERS = {
  'core/api.js': `/* core/api.js —— 与 VS Code Webview API 的唯一接触点。
 * 只做「取 API + 发消息」；不含视图或业务逻辑。
 * 本文件是 Webview 侧唯一的全局副作用来源（acquireVsCodeApi 只允许调用一次）。 */
`,
  'core/util.js': `/* core/util.js —— 纯工具（HTML 转义、codicon、DOM 取元素、ID 生成、防抖）。
 * 无状态、无业务判断，可被任意层引用。 */
`,
  'core/state.js': `/* core/state.js —— 前端状态与纯计算辅助。
 *
 * S 是「前端自有状态」（输入态 + 视图态），与宿主下发的扫描结果严格分开：
 * 扫描结果（tree/flat/counts/diff/报告）一律由宿主消息写入，本文件不自行推算。
 *
 * rt 是跨模块共享的可变运行时对象。之所以不用 \`export let\`：ESM 的 import
 * 绑定是只读的，导入方无法赋值，因此把需要跨模块改写的变量收敛到一个 holder，
 * 统一以 \`rt.xxx\` 形式读写，保证「谁改的、谁负责」清晰可查。
 */
`,
  'core/protocol.js': `/* core/protocol.js —— 与宿主通信的唯一出口。
 * setInstructions / setScope / setFilter / setGlob / previewAll 全从这里发，
 * 保证「UI 只描述意图，宿主是唯一真相」的边界不被绕过。 */
`,
  'core/filters.js': `/* core/filters.js —— 筛选与可见性判定（纯函数）。
 * 只做「显示用匹配」，不产生扫描结果；命中集优先用宿主下发的 hitRanges，
 * 缺省时才回退到本地匹配器。 */
`,
  'views/widgets.js': `/* views/widgets.js —— 通用 HTML 片段生成（纯视图，无业务判断）。 */
`,
  'views/tags.js': `/* views/tags.js —— 可编辑标签（include/exclude）控件。
 * 纯视图：只产出 HTML 与读取标签数组；「改动后要通知谁」由调用方传入的 commit 决定。 */
`,
  'views/disabled.js': `/* views/disabled.js —— 四态（可用/禁用/进行中/失败）的禁用态渲染。 */
`,
  'views/instructions.js': `/* views/instructions.js —— 指令区（表单 / 表达式）渲染。
 * 纯视图：读 S 产出 HTML；不直接改 S，交互一律经 commitInstructions 回写宿主。 */
`,
  'views/scope.js': `/* views/scope.js —— 文件范围区（筛选器 + 文件树）渲染。纯视图。 */
`,
  'views/results.js': `/* views/results.js —— 结果预览区（结果树 + 逐行 diff）渲染。纯视图。 */
`,
  'views/shell.js': `/* views/shell.js —— 外壳视图（概览、底栏、错误条、审阅卡、预览弹框、步骤条）。纯视图。 */
`,
  'ui/actions.js': `/* ui/actions.js —— 主动动作（审阅流转、确认弹框、toast、目录菜单）。
 * 动作层可触发视图刷新，但不直接写视图状态字段。 */
`,
  'ui/events.js': `/* ui/events.js —— 事件委托（click / input / change / 键盘）。
 * 只把 DOM 事件翻译成「改状态」或「发消息」，不渲染任何界面。 */
`,
  'ui/host.js': `/* ui/host.js —— 宿主消息处理。
 * 唯一的「宿主数据 → 前端状态」入口；收到后只更新状态并触发视图刷新。 */
`,
};

// 手工补充：原 IIFE 的 message 监听器里内联的 focusDiff 分支，拆为具名函数
const MANUAL = {
  'ui/host.js': `
/** 0.2.7 U0：侧栏点文件 → 切换右侧 Diff（纯 UI 导航，不改宿主状态）。 */
export function onFocusDiff(p) {
  const uri = p && p.uri;
  if (!uri) return;
  S.activeDiff = uri;
  persist();
  renderResults();
}
`,
};

const RT_HOLDER = `export const rt = {
  flatByPath: Object.create(null),
  flatVersion: 0,
  visCache: { key: '', value: [] },
  hitCache: { key: '', value: new Set() },
  selCache: { key: '', version: -1, value: [] },
  dirStats: Object.create(null),
  confirmCallback: null,
};
`;

// ── 解析 ──────────────────────────────────────────────────────
const srcText = readFileSync(SRC, 'utf8');
const sf = ts.createSourceFile('panel.js', srcText, ts.ScriptTarget.ES2020, true);

let iife = sf.statements[0].expression.expression;
while (ts.isParenthesizedExpression(iife)) iife = iife.expression;
const body = iife.body;

/**
 * 取语句的源码文本（含前置注释），并去掉 IIFE 内层的两格缩进。
 * 注释与声明本体分开返回：导出关键字只能加在声明本体上，
 * 否则前置注释会挡住 /^function\s+/ 这类锚点。
 */
function stmtText(node) {
  const fullStart = node.getFullStart();
  const declStart = node.getStart();
  const end = node.getEnd();
  const comments = srcText.slice(fullStart, declStart).replace(/^\s*\n/, '');
  const decl = srcText.slice(declStart, end);
  const dedent = (t) => t.split('\n').map((l) => (l.startsWith('  ') ? l.slice(2) : l)).join('\n');
  return { comments: dedent(comments), decl: dedent(decl) };
}

/** 变量语句可能声明多个名字（let a = 1, b = 2）。 */
function declNames(node) {
  if (ts.isFunctionDeclaration(node)) return node.name ? [node.name.text] : [];
  if (ts.isVariableStatement(node)) {
    return node.declarationList.declarations.map((d) => d.name.getText());
  }
  return [];
}

const stmts = [];
body.statements.forEach((node) => {
  const names = declNames(node);
  if (!names.length) return;
  const t = stmtText(node);
  stmts.push({ names, node, comments: t.comments, decl: t.decl });
});

// 顶层非声明语句（事件绑定、post ready 等）单独收集
const tail = body.statements
  .filter((n) => !declNames(n).length)
  .map((n) => ({ node: n, ...stmtText(n) }));

// ── 顶层 try（从 vscode.getState() 恢复持久化偏好）────────────
// 必须放在 core/state.js 的模块顶层执行：它是「启动即恢复」的初始化副作用。
const BOOT = body.statements.find((n) => ts.isTryStatement(n) && n.parent === body);
if (!BOOT) throw new Error('未找到顶层 try（持久化恢复）语句');
let bootText = srcText.slice(BOOT.getStart(), BOOT.getEnd());
bootText = bootText
  .split('\n')
  .map((l) => (l.startsWith('  ') ? l.slice(2) : l))
  .join('\n');
bootText = bootText.replace(
  /^try\s*{/,
  '// 启动即恢复持久化偏好（模块加载副作用，全 Webview 仅此一处）\ntry {',
);

const owner = new Map();
for (const st of stmts) {
  const mod = MODULE_OF.get(st.names[0]);
  if (!mod) throw new Error(`未归类的顶层声明: ${st.names.join(', ')}`);
  for (const n of st.names) {
    if (!MODULE_OF.has(n)) MODULE_OF.set(n, mod);
    owner.set(n, mod);
  }
}

// ── rt 变量改写 ───────────────────────────────────────────────
function rewriteRt(text) {
  let out = text;
  for (const v of RT_VARS) {
    // 负向前查：前面不是标识符字符、也不是 '.'（避免重复改写 rt.xxx）
    out = out.replace(new RegExp(`(?<![\\w.$])${v}\\b`, 'g'), `rt.${v}`);
  }
  return out;
}

// RT_VARS 的原始声明整条丢弃（由 rt holder 承载）
const modules = new Map();
for (const mod of Object.keys(MODULE_MAP)) modules.set(mod, []);
for (const st of stmts) {
  const mod = owner.get(st.names[0]);
  if (st.names.length === 1 && RT_VARS.includes(st.names[0])) continue;
  modules.get(mod).push({
    names: st.names,
    comments: st.comments,
    decl: rewriteRt(st.decl),
  });
}

// ── 自动计算依赖 ──────────────────────────────────────────────
// 用 TypeScript AST 精确收集「真正被引用的标识符」，
// 避免正则把注释 / 字符串 / 属性名误判成依赖。
function referencedIds(code) {
  const f = ts.createSourceFile('m.js', code, ts.ScriptTarget.ES2020, true);
  const ids = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === node) {
        // 属性名不是标识符引用（只访问其宿主表达式）
        ts.forEachChild(parent.expression, visit);
        return;
      }
      if (parent && ts.isPropertyAssignment(parent) && parent.name === node) {
        ts.forEachChild(parent.initializer, visit);
        return;
      }
      ids.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(f, visit);
  return ids;
}

const refsOf = new Map();
for (const mod of modules.keys()) {
  const manual = MANUAL[mod] ? MANUAL[mod] : '';
  refsOf.set(mod, referencedIds(modules.get(mod).map((s) => s.decl).join('\n') + '\n' + manual));
}

const dep = new Map();
for (const mod of modules.keys()) {
  const refs = refsOf.get(mod);
  const others = new Set();
  for (const [name, ownerMod] of owner) {
    if (ownerMod === mod) continue;
    if (refs.has(name)) others.add(ownerMod);
  }
  dep.set(mod, others);
}

// main.js 是入口，它 import 的符号必须被 export。
// main.js 不在 modules 里（单独写出），故把它的引用单列出来计入。
const MAIN_REFS = [
  'post',
  'onInit', 'onTree', 'onState', 'onPreview', 'onReview', 'onReport',
  'onUndoState', 'onError', 'onFocusDiff',
  'onClick', 'onInput', 'onChange', 'onFocusIn', 'onKeyDown', 'onDblClick',
  'onFileContent',
];

const exported = new Map();
for (const mod of modules.keys()) {
  const set = new Set();
  for (const [name, ownerMod] of owner) {
    if (ownerMod !== mod) continue;
    if (MAIN_REFS.includes(name)) { set.add(name); continue; }
    if (name === 'rt') { set.add(name); continue; }
    for (const other of modules.keys()) {
      if (other === mod) continue;
      if (refsOf.get(other).has(name)) { set.add(name); break; }
    }
  }
  exported.set(mod, set);
}

// ── 产出模块 ──────────────────────────────────────────────────
function relPath(fromMod, toMod) {
  let p = relative(dirname(fromMod), toMod).replace(/\\/g, '/');
  if (!p.startsWith('.')) p = './' + p;
  return p.replace(/\.js$/, '');
}

for (const [mod, parts] of modules) {
  const imports = [];
  const myRefs = refsOf.get(mod);
  const myCode = modules.get(mod).map((s) => s.decl).join('\n');
  for (const other of [...dep.get(mod)].sort()) {
    // 只导入本模块真正引用到的符号（避免无谓耦合与未使用导入）
    const syms = [...exported.get(other)]
      .filter((n) => myRefs.has(n))
      .sort();
    // 使用 rt.xxx 的模块需要显式 import holder
    if (other === 'core/state.js' && /\brt\./.test(myCode) && !syms.includes('rt')) {
      syms.push('rt');
      syms.sort();
    }
    if (!syms.length) continue;
    imports.push(`import {\n  ${syms.join(',\n  ')},\n} from '${relPath(mod, other)}';`);
  }

  const out = parts.map(({ names, comments, decl }) => {
    const name = names[0];
    let d = decl;
    if (exported.get(mod).has(name)) {
      if (/^function\s/.test(d)) {
        d = d.replace(/^function\s+/, 'export function ');
      } else {
        d = d.replace(/^(const|let|var)\s+/, 'export $1 ');
      }
    }
    return (comments ? comments + '\n' : '') + d;
  });

  let content = (imports.length ? imports.join('\n\n') + '\n\n' : '') + out.join('\n\n') + '\n';
  if (mod === 'core/state.js') content = RT_HOLDER + '\n' + content + '\n' + bootText + '\n';
  if (MANUAL[mod]) content += MANUAL[mod];

  const p = join(ROOT, 'src/ui', mod);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, (HEADERS[mod] || '') + content);
}

// ── main.js 入口 ──────────────────────────────────────────────
// 消息分发表从「原 IIFE 的 message 监听器」自动提取，
// 确保拆分过程中不丢任何消息类型。
const listener = tail.find((t) => t.decl.includes("addEventListener('message'"));
if (!listener) throw new Error('未找到原 message 监听器');
const caseMap = new Map();
{
  const re = /case '(\w+)':\s*([^;]+;\s*break;)/g;
  let m;
  while ((m = re.exec(listener.decl)) !== null) {
    caseMap.set(m[1], m[2].trim());
  }
}
// focusDiff 的处理体被拆为 onFocusDiff（见 MANUAL）
caseMap.set('focusDiff', 'onFocusDiff(m.payload); break;');
if (!caseMap.has('fileContent')) throw new Error('fileContent 消息处理丢失');

const caseLines = [...caseMap.entries()]
  .map(([type, body]) => `    case '${type}': ${body}`)
  .join('\n');

const mainSrc = `/* main.js —— Webview 入口（唯一装配点）。
 *
 * 分层：
 *   core/    纯逻辑与状态，无 DOM 结构知识
 *   views/   纯渲染，读状态产出 HTML
 *   ui/      交互与宿主消息
 *   main.js  只做装配与启动，不含业务逻辑
 */
import { post } from './core/api.js';
import {
  onInit, onTree, onState, onPreview, onReview, onReport, onUndoState, onError, onFocusDiff,
} from './ui/host.js';
import { onFileContent } from './views/shell.js';
import {
  onClick, onInput, onChange, onFocusIn, onKeyDown, onDblClick,
} from './ui/events.js';

// 宿主 → 前端：所有消息在此登记，ui/host.js 负责翻译成状态更新。
window.addEventListener('message', function (e) {
  const m = e.data; if (!m || !m.type) return;
  switch (m.type) {
${caseLines}
  }
});

document.addEventListener('click', onClick);
document.addEventListener('dblclick', onDblClick);
document.addEventListener('input', onInput);
document.addEventListener('change', onChange);
document.addEventListener('focusin', onFocusIn);
window.addEventListener('keydown', onKeyDown);

// 0.2.7 P0：单页模式（侧栏 TreeView 为唯一文件选择器，Webview 三段同屏）。
// 测试可通过 body[data-step-mode='wizard'] 保留旧三步流程以验证历史行为。
if (document.body.getAttribute('data-step-mode') !== 'wizard') {
  document.body.classList.add('single-page');
}

// 首屏：通知宿主已就绪，等待 init 下发全部初始状态
post({ type: 'ready' });
`;
writeFileSync(join(ROOT, 'src/ui/main.js'), mainSrc);

// ── 报告 ──────────────────────────────────────────────────────
console.log('产出模块:');
for (const mod of [...modules.keys()].sort()) {
  const p = join(ROOT, 'src/ui', mod);
  const lines = readFileSync(p, 'utf8').split('\n').length;
  console.log(`  ${mod.padEnd(24)} ${String(lines).padStart(5)} 行  依赖 ${dep.get(mod).size}  导出 ${exported.get(mod).size}`);
}
console.log('\n依赖图:');
for (const mod of [...modules.keys()].sort()) {
  const d = [...dep.get(mod)].sort();
  if (d.length) console.log(`  ${mod.padEnd(24)} → ${d.join(', ')}`);
}
console.log('\n尾部非声明语句（原 IIFE 末尾）:');
for (const t of tail) {
  console.log('  - ' + (t.decl || t.comments).split('\n')[0].slice(0, 70));
}
