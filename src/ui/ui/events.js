/* ui/events.js —— 事件委托（click / input / change / 键盘）。
 * 只把 DOM 事件翻译成「改状态」或「发消息」，不渲染任何界面。 */
import {
  post,
} from '../core/api';

import {
  hitUris,
  isLocked,
  lockedByPath,
  visibleFlat,
  whitelistText,
} from '../core/filters';

import {
  commitInstructions,
  flushPending,
  sendFilter,
  sendScope,
} from '../core/protocol';

import {
  S,
  bumpFlatVersion,
  curEngine,
  persist,
  rt,
} from '../core/state';

import {
  replaceFormInstructions,
  syncFromForms,
  syncFromScript,
  yqInstruction,
} from '../core/structSync';

import {
  replaceTextInstructions,
  sedInstruction,
  syncFromSedScript,
  syncSedFromInstructions,
  textInstructions,
} from '../core/sedSync';

import {
  el,
  esc,
  uid,
} from '../core/util';

import {
  parseYqSubset,
} from '../../core/yqExpr.ts';

import {
  parseSedScript,
  sedToLiteral,
} from '../../core/sedDialect.ts';

import {
  currentScript,
  deleteTemplate,
  findSameName,
  findTemplate,
  overwriteTemplate,
  renameTemplate,
  saveTemplate,
  userTemplates,
} from '../core/templates';

import {
  t as tr,
} from '../core/i18n';

import {
  buildExpressionSet,
  closeDirMenu,
  hideConfirm,
  openDirMenu,
  requestApply,
  reviewAction,
  showConfirm,
  tagList,
  toggleReviewCurrent,
} from './actions';

import {
  applyPolicyToActive,
  newInstruction,
  renderInstructions,
  sedHighlight,
  yqHighlight,
} from '../views/instructions';

import {
  renderResults,
} from '../views/results';

import {
  focusRow,
  isExpanded,
  preserveFocus,
  renderFilterEcho,
  renderScopePreserve,
  setRoving,
} from '../views/scope';

import {
  gotoStep,
  hidePreview,
  hideSettings,
  renderBottomBar,
  renderErrorStrip,
  renderPreviewBody,
  renderWizard,
  showSettings,
  renderOverview,
} from '../views/shell';

import {
  hideTemplates,
  showTemplates,
} from '../views/templates';

import {
  findTagInput,
} from '../views/tags';

import {
  announce,
  toast,
} from '../views/widgets';

/** Shift 范围勾选的锚点（当前视图内的路径）。 */

let lastTriPath = null;

/** 复制文本到剪贴板：优先 navigator.clipboard，不可用时走宿主 copyToClipboard 通道。 */
export function copyText(text) {
  const done = function () { toast(tr('已复制 {text}', { text: text })); };
  const fallback = function () { post({ type: 'copyToClipboard', text: text }); done(); };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, fallback);
    } else fallback();
  } catch (_e) { fallback(); }
}


/**
 * 0.2.9：字面量模式 → 引擎指令的翻译。
 *
 * 引擎底层是 JS RegExp（pattern + flags），因此这里把「查找串」转义成正则，
 * 并按三个开关推导 flags：
 *   区分大小写（默认开）→ 无 i；全字匹配 → 加 \b 包裹；仅首次 → 无 g
 * 翻译后仍是普通 text 指令，宿主与 core 完全不感知「字面量」这一层。
 *
 * 文本模式一条指令一个面板：面板用 data-id 绑定指令；占位面板（data-id 为空）
 * 在首次输入 / 切开关时创建指令，随后重绘并把焦点还给同一个字段。
 */
function panelIns(row) {
  const id = row ? row.getAttribute('data-id') : '';
  const ins = id ? S.instructions.find(function (i) { return i.id === id; }) : null;
  if (ins) return { ins: ins, created: false };
  const fresh = newInstruction('text');
  S.instructions.push(fresh);
  S.activeInstructionId = fresh.id;
  return { ins: fresh, created: true };
}
function refocusPanel(insId, sel) {
  const node = document.querySelector('[data-ins-row][data-id="' + insId + '"] ' + sel);
  if (node) node.focus();
}
function escapeLiteral(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function applyLiteralToInstruction(ins) {
  const find = ins.litFind || '';
  let pattern = escapeLiteral(find);
  if (ins.litWholeWord && pattern) pattern = '\\b' + pattern + '\\b';
  ins.pattern = pattern;
  ins.replacement = ins.litReplace || '';
  const flags = [];
  if (ins.litCaseSensitive === false) flags.push('i');
  if (ins.litFirstOnly !== true) flags.push('g');
  ins.flags = flags.join('');
  ins.textOp = 'replace';
  // 0.2.21：「仅替换每行首次出现」= 每行首次（与 sed 无 g 同语义）；此前实现误为整文件首次
  ins.perLine = ins.litFirstOnly === true;
}

/**
 * 0.2.18 反馈：结构化「表单 ⇄ 表达式」自由切换 + 双向同步。
 * 两边可完整互转时静默切换；有丢失时先弹确认框（用户确认后才转换）。
 */
function switchStructuredSubmode(toExpr) {
  // 已在目标模式：不做转换（避免用表单重生成脚本，覆盖用户手写格式/注释）
  if (toExpr === (S.insSubMode === 'expr')) return;
  if (toExpr) {
    const gen = syncFromForms(); // 先把当前表单镜像成脚本，lost 即「表达式表达不了的设置」
    const go = function () {
      S.insSubMode = 'expr'; persist();
      commitInstructions(true); renderInstructions();
      if (gen.lost.length) toast(tr('已切换到表达式；{lost} 未在表达式中显示，在表达式侧编辑后丢失', { lost: gen.lost.join('、') }));
    };
    if (gen.lost.length) {
      showConfirm(tr('切换到表达式'),
        '<p>' + tr('当前指令包含表达式不支持的功能（{lost}）。表达式只显示可转换的部分；若继续在表达式侧编辑，这些设置会丢失。', { lost: gen.lost.join('、') }) + '</p>' +
        '<p class="sec-note">' + tr('取消则留在表单模式，全部设置保持不变。') + '</p>',
        go);
    } else go();
    return;
  }
  const yq = yqInstruction();
  const script = yq ? String(yq.yqScript || '') : '';
  if (!script.trim()) { S.insSubMode = 'form'; persist(); renderInstructions(); return; }
  const r = parseYqSubset(script);
  const go = function () {
    // 表单 = 可解析子集；确认后回到表单模式并按表单重生成脚本（无法解析的行同步丢弃）
    replaceFormInstructions(r.instructions);
    S.insSubMode = 'form'; persist();
    commitInstructions(true); renderInstructions();
  };
  if (r.errors.length) {
    showConfirm(tr('切换到表单'),
      '<p>' + tr('表达式有 {n} 行无法转换为表单，切换后这些行会从两边一起丢失：', { n: r.errors.length }) + '</p>' +
      '<p class="sec-note">' + esc(r.errors.join('；')) + '</p>',
      go);
  } else go();
}

/**
 * 0.2.21：文本「字面量 ⇄ sed 脚本」自由切换（与 switchStructuredSubmode 同机制）。
 *  - 字面量 → sed：指令生成脚本镜像（字面量转义后仍是同一正则，语义无损）；仅自定义
 *    文件范围脚本表达不了时确认。
 *  - sed → 字面量：只转换「纯文本查找 + 无 $ 引用替换」的 s 命令；正则模式、/pat/d
 *    删除行等无法转换时弹确认框，确认后只转换其中的替换命令，其余行从两边丢弃。
 */
function switchTextSubmode(toSed) {
  if (toSed === (S.textSubMode === 'sed')) return;
  if (toSed) {
    const gen = syncSedFromInstructions(); // 先把当前指令镜像成脚本，lost 即「脚本表达不了的设置」
    const lost = gen.lost.slice();
    const custom = textInstructions().filter(function (i) { return i.fileScope && i.fileScope.mode === 'custom'; }).length;
    if (custom) lost.push(tr('{n} 条指令的自定义文件范围', { n: custom }));
    const go = function () {
      S.textSubMode = 'sed'; persist();
      commitInstructions(true); renderInstructions();
      const ta = el('sed-input'); if (ta) ta.focus();
    };
    if (lost.length) {
      showConfirm(tr('切换到 sed'),
        '<p>' + tr('当前指令包含 sed 脚本不支持的功能（{lost}）。切换后这些设置丢失，sed 命令作用于全部勾选文件。', { lost: lost.join('、') }) + '</p>' +
        '<p class="sec-note">' + tr('取消则留在字面量模式，全部设置保持不变。') + '</p>',
        go);
    } else go();
    return;
  }
  const sed = sedInstruction();
  const script = sed ? String(sed.sedScript || '') : '';
  if (!script.trim()) { S.textSubMode = 'literal'; persist(); renderInstructions(); return; }
  const r = parseSedScript(script);
  const scope = sed && sed.fileScope ? sed.fileScope : { mode: 'all' };
  const converted = [];
  const lostLines = [];
  r.instructions.forEach(function (ins) {
    const lit = ins.textOp === 'replace' ? sedToLiteral(ins) : null;
    if (lit) {
      const flags = (lit.caseSensitive ? '' : 'i') + (lit.firstOnly ? '' : 'g');
      converted.push({
        id: uid(), enabled: true, engine: 'text', fileScope: scope, textOp: 'replace',
        literal: true, litFind: lit.find, litReplace: lit.replace,
        litCaseSensitive: lit.caseSensitive, litWholeWord: false, litFirstOnly: lit.firstOnly,
        pattern: escapeLiteral(lit.find), replacement: lit.replace, flags: flags,
        perLine: lit.firstOnly,
      });
    } else {
      lostLines.push(ins.textOp === 'replace'
        ? 's/' + (ins.pattern || '') + '/' + (ins.replacement || '') + '/' + (ins.flags || '')
        : '/' + (ins.pattern || '') + '/d');
    }
  });
  const dropped = r.errors.concat(lostLines);
  const go = function () {
    // 字面量 = 可转换子集；确认后回到字面量模式并按指令重生成脚本（无法转换的行同步丢弃）
    replaceTextInstructions(converted);
    S.textSubMode = 'literal'; persist();
    commitInstructions(true); renderInstructions();
  };
  if (!dropped.length) go();
  else {
    showConfirm(tr('切换到字面量'),
      '<p>' + tr('sed 脚本有 {n} 行无法转换为字面量（只转换其中的替换命令），切换后这些行会从两边一起丢弃：', { n: dropped.length }) + '</p>' +
      '<p class="sec-note">' + esc(dropped.join('；')) + '</p>',
      go);
  }
}

/* ── 0.2.24 指令模板：载入 / 保存 / 重命名 ──────────────────── */

/** 载入模板 = 把脚本交给表单 ⇄ 脚本同步（同原「载入示例」语义），有内容时先确认覆盖。 */
function applyTemplateScript(tpl) {
  const eng = curEngine();
  const apply = function () {
    if (eng === 'text') {
      // 文本模板：落到 sed 子模式并解析为文本指令（两边一致）
      S.textSubMode = 'sed'; persist();
      syncFromSedScript(tpl.script);
    } else {
      syncFromScript(tpl.script); // 脚本同步解析回表单指令，两边一致
      S.insSubMode = 'expr';
    }
    commitInstructions(true); renderInstructions(); hideTemplates();
    toast(tr('已载入模板「{name}」', { name: tpl.name }));
  };
  const hasContent = eng === 'text'
    ? S.instructions.some(function (i) {
      return i.engine === 'text' && (i.sedScript !== undefined ? String(i.sedScript || '').trim() !== '' : !!(i.pattern || i.litFind));
    })
    : S.instructions.some(function (i) { return i.yqScript && i.yqScript.trim(); });
  if (hasContent) showConfirm(tr('指令模板'), '<p>' + tr('载入模板会覆盖当前表达式 / 替换内容，确定继续？') + '</p>', apply);
  else apply();
}

/** 保存当前指令为模板：同名（同引擎）时先确认覆盖；名称为空 / 指令为空只提示不保存。 */
function saveTplFromInput() {
  const input = el('tpl-name-input');
  const name = input ? input.value.trim() : '';
  if (!name) { toast(tr('请输入模板名称')); return; }
  const script = currentScript();
  if (!script.trim()) { toast(tr('当前指令为空，没有可保存的内容')); return; }
  const eng = curEngine();
  const existing = findSameName(eng, name);
  const doSave = function () {
    saveTemplate(name, eng, script);
    toast(tr(existing ? '已覆盖模板「{name}」' : '已保存模板「{name}」', { name: name }));
    showTemplates();
  };
  if (existing) {
    showConfirm(tr('覆盖模板'), '<p>' + tr('模板「{name}」已存在，覆盖为当前指令？', { name: name }) + '</p>', doSave);
  } else doSave();
}

/** 行内重命名提交（Enter 或 ✓ 按钮）；Esc 取消由 onKeyDown 处理。 */
function commitTplRename() {
  const input = el('tpl-rename-input');
  const name = input ? input.value : '';
  const res = renameTemplate(S.tplEditId, name);
  if (!res.ok) {
    toast(res.reason === 'dup' ? tr('已有同名模板') : tr('请输入模板名称'));
    return;
  }
  S.tplEditId = '';
  showTemplates();
  toast(tr('已重命名'));
}


export function onClick(e) {
  // 远程桌面 / VNC 常不派发 dblclick；用第二次 click 的 detail===2 兜底触发预览。
  if (e.detail === 2) {
    const prow = previewTargetFrom(e);
    if (prow) {
      e.preventDefault();
      openPreviewFor(prow); return;
    }
  }
  const t = e.target.closest ? e.target.closest('[data-action]') : null;
  if (!t) { closeDirMenu(); return; }
  if (t.getAttribute('aria-disabled') === 'true') { e.preventDefault(); return; }
  const a = t.getAttribute('data-action');
  switch (a) {
    case 'wizard-step': {
      const st = parseInt(t.getAttribute('data-step'), 10);
      gotoStep(st);
      break;
    }
    case 'wizard-next': {
      // 步骤落点 CTA：复用 wizard-step 的换步逻辑（flushPending + 换步 + 按需自动预览）
      const st = parseInt(t.getAttribute('data-step'), 10);
      gotoStep(isNaN(st) ? S.step + 1 : st);
      break;
    }
    case 'pick-directory': post({ type: 'pickDirectory' }); break;
    case 'reset-scope-root': post({ type: 'resetScopeRoot' }); break;
    case 'settings': showSettings(); break;
    case 'settings-close': hideSettings(); break;
    case 'set-locale': {
      // 0.2.18 界面语言切换：宿主持久化偏好并重发 init（整体重渲染），侧栏同步刷新。
      post({ type: 'setLocale', locale: t.getAttribute('data-locale') });
      break;
    }
    case 'preview-close': hidePreview(); break;
    case 'preview-open-editor': if (S.previewUri) post({ type: 'openFile', uri: S.previewUri }); break;
    case 'pv-view': {
      S.pvView = t.getAttribute('data-view') === 'structure' ? 'structure' : 'text';
      renderPreviewBody({ text: S.pvText || '', error: undefined });
      break;
    }
    case 'copy-node-path': {
      const path = t.getAttribute('data-path') || '';
      if (path) copyText(path);
      break;
    }

    case 'import': post({ type: 'importExpressionSet' }); break;
    case 'export': post({ type: 'exportExpressionSet', data: buildExpressionSet() }); toast(tr('已发出导出请求')); break;
    case 'history': post({ type: 'showReport' }); break;
    case 'help': post({ type: 'help' }); break;
    case 'undo-last': {
      if (!S.canUndo) { toast(tr('暂无可回退的批量修改')); break; }
      post({ type: 'undoLast' });
      toast(tr('正在回退上次批量修改…'));
      break;
    }

    case 'engine-tab': {
      const eng = t.getAttribute('data-engine');
      // 0.2.7 P1 F2：模式互斥 —— 切到另一引擎时，若原引擎有指令，确认后清空（避免两套语义叠加）。
      const other = (eng === 'text') ? 'structured' : 'text';
      const otherList = S.instructions.filter(function (i) {
        return other === 'text' ? (i.engine === 'text' && i.sedScript === undefined) : (i.engine === 'structured' && !i.valueExpr && !(i.when && i.when.length));
      });
      if (otherList.length) {
        showConfirm(tr('切换修改模式'),
          '<p>' + tr('当前还有 <strong>{n}</strong> 条{kind}指令。两种模式语义不同，切换后将清空它们，避免重复修改。', { n: otherList.length, kind: other === 'text' ? tr('文本') : tr('结构化') }) +
          '</p><p class="sec-note">' + tr('确认后不可撤销，请确认已保存需要的指令。') + '</p>',
          function () {
            S.instructions = S.instructions.filter(function (i) {
              return other === 'text' ? i.engine !== 'text' : !(i.engine === 'structured' && !i.valueExpr && !(i.when && i.when.length));
            });
            commitInstructions(true);
            S.targetFormat = eng === 'text' ? 'sed' : (S.targetFormat === 'sed' ? 'json' : S.targetFormat);
            persist();
            bumpFlatVersion();  // 目标格式变了 → 可选后缀变了 → 勾选集缓存失效（U8 计数同源）
            renderInstructions(); renderScopePreserve(); renderWizard(); renderBottomBar(); renderOverview();
            toast(tr('已清空 {n} 条另一模式指令', { n: otherList.length }));
          });
          const tmodal = el('tpl-modal');
          if (tmodal && !tmodal.hidden) showTemplates(); // 引擎切换后清单按新引擎重渲染
        break;
      }
      S.targetFormat = eng === 'text' ? 'sed' : (S.targetFormat === 'sed' ? 'json' : S.targetFormat);
      persist();
      bumpFlatVersion();  // 目标格式变了 → 可选后缀变了 → 勾选集缓存失效（U8 计数同源）
      renderInstructions(); renderScopePreserve(); renderBottomBar(); renderOverview();
      const tmodal2 = el('tpl-modal');
      if (tmodal2 && !tmodal2.hidden) showTemplates();
      break;
    }
    case 'target-format':
      S.targetFormat = t.getAttribute('data-format'); persist();
      bumpFlatVersion(); // 白名单变化：勾选集 / 目录三态缓存失效
      renderInstructions(); renderScopePreserve(); break;
    case 'add-ins': {
      if (curEngine() === 'text' && S.textSubMode === 'sed') {
        // 0.2.21：sed 脚本子模式「添加」= 追加一条 s 命令行，光标落在查找段（第一个分隔符后）
        const sed = sedInstruction();
        const cur = sed ? String(sed.sedScript || '') : '';
        const at = cur ? cur.replace(/\s+$/, '').length + 1 : 0; // 新行 's///' 中 's' 的索引
        syncFromSedScript((cur ? cur.replace(/\s+$/, '') + '\n' : '') + 's///');
        commitInstructions(true); renderInstructions();
        const ta = el('sed-input');
        if (ta) { ta.focus(); ta.setSelectionRange(at + 2, at + 2); }
        break;
      }
      const ins = newInstruction(); S.instructions.push(ins); S.activeInstructionId = ins.id;
      commitInstructions(true); renderInstructions(); renderWizard(); announce(tr('已添加指令'));
      refocusPanel(ins.id, '[data-ins-field="literalFind"], [data-ins-field="sedScript"], .ins-path');
      break;
    }
    case 'del-ins': {
      const id = t.getAttribute('data-id');
      S.instructions = S.instructions.filter(function (i) { return i.id !== id; });
      if (S.activeInstructionId === id) S.activeInstructionId = S.instructions.length ? S.instructions[0].id : null;
      if (S.scopeEditId === id) S.scopeEditId = null;
      commitInstructions(true); renderInstructions(); renderWizard(); break;
    }
    case 'toggle-ins-scope': {
      const id = t.getAttribute('data-id');
      S.scopeEditId = S.scopeEditId === id ? null : id; renderInstructions(); break;
    }
    case 'ins-submode': {
      // 0.2.18 反馈：结构化子模式切换 = 双向转换同步（必要时确认丢失项）
      if (curEngine() === 'structured') { switchStructuredSubmode(t.getAttribute('data-mode') === 'expr'); break; }
      S.insSubMode = t.getAttribute('data-mode') === 'expr' ? 'expr' : 'form';
      persist(); renderInstructions(); break;
    }
    case 'text-submode': {
      // 0.2.21：文本子模式切换 = 双向转换同步（必要时确认丢失项）
      switchTextSubmode(t.getAttribute('data-mode') === 'sed');
      break;
    }
    case 'toggle-lit-case':
    case 'toggle-lit-word':
    case 'toggle-lit-first': {
      // 0.2.9：字面量面板的三个开关 → 重新计算该面板指令的正则与 flags
      const row = t.closest('[data-ins-row]'); if (!row) break;
      const got = panelIns(row);
      const lit = got.ins;
      if (a === 'toggle-lit-case') lit.litCaseSensitive = !(lit.litCaseSensitive !== false);
      else if (a === 'toggle-lit-word') lit.litWholeWord = !(lit.litWholeWord === true);
      else lit.litFirstOnly = !(lit.litFirstOnly === true);
      applyLiteralToInstruction(lit);
      commitInstructions(true); renderInstructions();
      refocusPanel(lit.id, '[data-action="' + a + '"]');
      break;
    }
    /* ── 0.2.24 指令模板：载入示例升级为模板库（内置默认示例 + 用户保存的模板） ── */
    case 'show-templates': showTemplates(); break;
    case 'tpl-close': hideTemplates(); break;
    case 'tpl-load': {
      const tpl = findTemplate(t.getAttribute('data-id'));
      if (tpl) applyTemplateScript(tpl);
      break;
    }
    case 'tpl-save': saveTplFromInput(); break;
    case 'tpl-overwrite': {
      // 0.2.24 反馈：模板行上的「覆盖为当前指令」= 后续更新模板的快捷入口
      const tpl = findTemplate(t.getAttribute('data-id'));
      if (!tpl || tpl.builtin) break;
      const script = currentScript();
      if (!script.trim()) { toast(tr('当前指令为空，没有可保存的内容')); break; }
      overwriteTemplate(tpl.id, script);
      toast(tr('已更新模板「{name}」', { name: tpl.name }));
      showTemplates();
      break;
    }
    case 'tpl-rename': {
      S.tplEditId = t.getAttribute('data-id') || '';
      showTemplates();
      break;
    }
    case 'tpl-rename-ok': commitTplRename(); break;
    case 'tpl-delete': {
      const tpl = findTemplate(t.getAttribute('data-id'));
      if (!tpl || tpl.builtin) break;
      showConfirm(tr('删除模板'), '<p>' + tr('删除模板「{name}」？', { name: tpl.name }) + '</p>', function () {
        deleteTemplate(tpl.id);
        S.tplEditId = '';
        showTemplates();
        toast(tr('已删除模板「{name}」', { name: tpl.name }));
      });
      break;
    }
    case 'toggle-literal': {
      const id = t.getAttribute('data-id');
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins) return;
      ins.literal = !ins.literal;
      // 切到字面量：把当前 pattern 当作字面量重新转义；切回 sed：保留原 pattern。
      if (ins.literal) {
        const raw = ins.pattern || '';
        ins.pattern = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      commitInstructions(true); renderInstructions(); break;
    }
    case 'toggle-ins-adv': {
      const id = t.getAttribute('data-id');
      S.exprEditId = S.exprEditId === id ? '' : id; renderInstructions(); break;
    }
    case 'ins-valmode': {
      const id = t.getAttribute('data-id'), mode = t.getAttribute('data-mode');
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins) return;
      if (mode === 'expr') {
        ins.valueExpr = (ins.valueExpr !== undefined && ins.valueExpr !== null) ? ins.valueExpr : (ins.value || '');
      } else {
        ins.value = ins.valueExpr || ins.value || '';
        ins.valueExpr = undefined;
      }
      commitInstructions(true); renderInstructions(); break;
    }
    case 'add-when': {
      const id = t.getAttribute('data-id');
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins) return;
      if (!Array.isArray(ins.when)) ins.when = [];
      ins.when.push({ path: '', op: 'eq', value: '', valueType: 'string' });
      commitInstructions(true); renderInstructions(); break;
    }
    case 'del-when': {
      const id = t.getAttribute('data-id'), idx = parseInt(t.getAttribute('data-idx'), 10);
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins || !Array.isArray(ins.when)) return;
      ins.when.splice(idx, 1);
      if (!ins.when.length) ins.when = undefined;
      commitInstructions(true); renderInstructions(); break;
    }
    case 'ins-scope-mode': {
      const id = t.getAttribute('data-id'), mode = t.getAttribute('data-mode');
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins) return;
      ins.fileScope = mode === 'all' ? { mode: 'all' } : { mode: 'custom', include: [], exclude: [] };
      sendScope(ins); commitInstructions(true); renderInstructions(); break;
    }
    case 'tag-add': {
      const key = t.getAttribute('data-key'); const inp = findTagInput(key);
      const v = inp ? inp.value.trim() : '';
      if (!v) { if (inp) inp.focus(); return; }
      const tl = tagList(key); if (!tl.arr.includes(v)) tl.arr.push(v);
      if (inp) inp.value = '';
      tl.commit(); break;
    }
    case 'tag-del': {
      const key = t.getAttribute('data-key'), idx = parseInt(t.getAttribute('data-index'), 10);
      const tl = tagList(key);
      if (!isNaN(idx) && idx >= 0) tl.arr.splice(idx, 1);
      tl.commit(); break;
    }
    case 'policy-mode': {
      S.extPolicy = t.getAttribute('data-mode'); persist();
      applyPolicyToActive(); commitInstructions(true);
      renderScopePreserve(); renderInstructions(); break;
    }
    case 'toggle-more':
      S.moreOpen = !S.moreOpen; renderScopePreserve(); break;
    case 'filter-advanced':
      S.filter.advanced = !S.filter.advanced; persist(); renderScopePreserve(); break;
    case 'filter-add':
      S.filter.rows.push({ id: uid(), dim: 'path', op: 'include', value: '' });
      S.filter.advanced = true; S.moreOpen = true; sendFilter(true); renderScopePreserve(); persist(); break;
    case 'filter-row-del': {
      const rid = t.getAttribute('data-id');
      S.filter.rows = S.filter.rows.filter(function (r) { return r.id !== rid; });
      sendFilter(true); renderScopePreserve(); persist(); break;
    }
    case 'filter-mode':
      S.filter.mode = t.getAttribute('data-mode') === 'or' ? 'or' : 'and';
      sendFilter(true); renderScopePreserve(); persist(); break;
    case 'filter-crumb': {
      const idx = parseInt(t.getAttribute('data-index'), 10);
      S.filter.dirs = idx < 0 ? [] : S.filter.dirs.slice(0, idx + 1);
      sendFilter(true); renderScopePreserve(); persist(); break;
    }
    case 'filter-crumb-clear':
      S.filter.dirs = []; sendFilter(true); renderScopePreserve(); persist(); break;
    case 'focus-dir': {
      const dir = t.getAttribute('data-path');
      S.moreOpen = true;
      const dirs = S.filter.dirs;
      if (dirs.length && dir.indexOf(dirs[dirs.length - 1] + '/') === 0) dirs.push(dir);
      else S.filter.dirs = [dir];
      sendFilter(true); renderScopePreserve(); persist();
      toast(tr('已逐级聚焦到「{dir}」，点面包屑可回退', { dir: dir })); break;
    }
    case 'chip': S.filter.raw = t.getAttribute('data-value'); sendFilter(true); renderScopePreserve(); persist(); break;
    case 'view': S.view = t.getAttribute('data-view'); S.filter.view = S.view; sendFilter(true); renderScopePreserve(); persist(); break;
    case 'clear-filter':
      post({ type: 'batch', op: 'clearFilter', hits: hitUris() });
      S.filter.raw = ''; S.filter.include = []; S.filter.exclude = [];
      S.filter.rows = []; S.filter.dirs = []; S.filter.mode = 'and'; S.filter.onlySelected = false;
      sendFilter(true); renderScopePreserve(); persist(); break;
    case 'only-hits': S.onlyHits = !S.onlyHits; persist(); renderScopePreserve(); break;
    case 'show-all':
      S.showAll = !S.showAll; persist();
      post({ type: 'batch', op: S.showAll ? 'showAll' : 'onlyApplicable', hits: [] });
      renderScopePreserve(); break;
    case 'collapse-all':
      S.expanded = {};
      S.tree.forEach(function walk(n) { if (n.kind === 'dir') { S.expanded[n.path] = false; (n.children || []).forEach(walk); } });
      persist(); renderScopePreserve(); break;
    case 'expand-all':
      S.tree.forEach(function walk(n) { if (n.kind === 'dir') { S.expanded[n.path] = true; (n.children || []).forEach(walk); } });
      persist(); renderScopePreserve(); break;

    case 'batch': {
      const op = t.getAttribute('data-op'); const hits = hitUris();
      if (op === 'clearAll') {
        S.customSelection = false; S.globMode = 'edit'; persist();
        post({ type: 'batch', op: 'clearAll', hits: [] });
        renderBottomBar(); break;
      }
      if (op === 'keepOnly') {
        showConfirm(tr('仅保留命中集'),
          '<p>' + tr('将把选择集收敛为当前筛选视图 <strong>{n}</strong> 个文件，命中集之外的已勾选项会被取消。此操作可能大批量取消勾选。', { n: hits.length }) + '</p>',
          function () { post({ type: 'batch', op: 'keepOnly', hits: hits }); });
        return;
      }
      if (op === 'onlyApplicable') {
        S.onlyApplicable = !S.onlyApplicable; persist();
        post({ type: 'batch', op: S.onlyApplicable ? 'onlyApplicable' : 'showAll', hits: [] });
        renderScopePreserve(); return;
      }
      S.customSelection = true; S.globMode = 'summary'; persist();
      post({ type: 'batch', op: op, hits: hits });
      renderBottomBar(); break;
    }
    case 'tri': {
      const path = t.getAttribute('data-path'), kind = t.getAttribute('data-kind');
      if (kind === 'file' && lockedByPath(path)) {
        toast(tr('此后缀不可勾选：当前目标格式只支持 {scope}', { scope: whitelistText() || tr('全部类型') }));
        break;
      }
      const next = t.getAttribute('aria-checked') !== 'true';
      if (kind === 'dir') {
        // 所见即所得：目录级联只作用于当前筛选视图内的后代
        const visibleUris = visibleFlat().filter(function (f) { return !isLocked(f) && f.path.indexOf(path + '/') === 0; }).map(function (f) { return f.uri; }).filter(Boolean);
        post({ type: 'selectFolder', path: path, checked: next, visibleUris: visibleUris });
        toast(tr('{act}「{path}」下可见的 {n} 个文件（筛选外不受影响）', { act: next ? tr('已勾选') : tr('已取消'), path: path, n: visibleUris.length }));
        lastTriPath = path;
      } else if (e.shiftKey && lastTriPath) {
        const vis = visibleFlat();
        const a = vis.findIndex(function (f) { return f.path === lastTriPath; });
        const b = vis.findIndex(function (f) { return f.path === path; });
        let targets = (a >= 0 && b >= 0 && a !== b)
          ? vis.slice(Math.min(a, b), Math.max(a, b) + 1)
          : [rt.flatByPath[path]].filter(Boolean);
        targets = targets.filter(function (f) { return !isLocked(f); });
        targets.forEach(function (f) { if (f.uri) post({ type: 'select', uri: f.uri, checked: next }); });
        toast(tr('范围{act} {n} 个文件（Shift 连续选择）', { act: next ? tr('勾选') : tr('取消'), n: targets.length }));
        lastTriPath = path;
      } else {
        const f = rt.flatByPath[path]; if (f && f.uri) post({ type: 'select', uri: f.uri, checked: next });
        lastTriPath = path;
      }
      S.customSelection = true; S.globMode = 'summary'; persist();
      break;
    }
    case 'toggle-dir': {
      const path = t.getAttribute('data-path');
      S.expanded[path] = t.getAttribute('aria-expanded') !== 'true';
      persist(); renderScopePreserve(); focusRow(path); break;
    }
    case 'dir-menu': openDirMenu(t, t.getAttribute('data-path')); break;
    case 'dir-op': {
      const op = t.getAttribute('data-op'), dir = t.getAttribute('data-dir');
      const hits = visibleFlat().filter(function (f) { return !isLocked(f) && f.path.indexOf(dir + '/') === 0; }).map(function (f) { return f.uri; }).filter(Boolean);
      post({ type: 'batch', op: op, hits: hits, dir: dir });
      S.customSelection = true; S.globMode = 'summary'; persist();
      closeDirMenu(); break;
    }
    case 'open-file': {
      let uri = t.getAttribute('data-uri');
      if (!uri) { const p = t.getAttribute('data-path'); const f = rt.flatByPath[p]; uri = f ? f.uri : null; }
      if (uri) post({ type: 'openFile', uri: uri });
      break;
    }
    case 'glob-toggle':
      // 纯 UI 折叠/展开，不触碰 globMode / customSelection，也不发消息
      S.globExpanded = !S.globExpanded; renderScopePreserve(); break;
    case 'glob-show-edit':
      S.globMode = 'edit'; S.customSelection = false; persist();
      post({ type: 'setGlob', include: S.selection.baseInclude.slice(), exclude: S.selection.baseExclude.slice() });
      renderScopePreserve(); break;
    case 'glob-reset':
      post({ type: 'resetToGlob' });
      S.globMode = 'edit'; S.customSelection = false; persist(); renderScopePreserve(); break;

    case 'review-start': post({ type: 'review', action: 'start' }); break;
    case 'review': reviewAction(t.getAttribute('data-ra')); break;

    case 'scan': flushPending(); post({ type: 'scan' }); toast(tr('已发出重新扫描请求')); break;
    case 'cancel-scan': post({ type: 'cancelScan' }); break;
    case 'preview-all': flushPending(); post({ type: 'previewAll' }); break;
    case 'apply': requestApply(); break;
    case 'diff-mode': {
      // 'split'=左右对比（默认）｜'text'=纯文本｜'unified'=旧统一视图（兼容历史测试）
      S.diffTextMode = t.getAttribute('data-view') === 'text';
      renderResults();
      break;
    }
    case 'diff-toggle-failed': S.diffOnlyFailed = !S.diffOnlyFailed; renderResults(); break;
    case 'diff-toggle-ws': S.diffIgnoreWs = !S.diffIgnoreWs; renderResults(); break;
    case 'diff-prev':
    case 'diff-next': {
      const list = S.diffOnlyFailed ? S.diffs.filter(function (d) { return d.failed; }) : S.diffs;
      if (!list.length) break;
      const i = list.findIndex(function (d) { return d.uri === S.activeDiff; });
      const next = t.getAttribute('data-action') === 'diff-next' ? i + 1 : i - 1;
      if (next < 0 || next >= list.length) break;
      S.activeDiff = list[next].uri; persist(); renderResults(); break;
    }
    case 'jump': {
      const g = t.getAttribute('data-group');
      const target = el('group-' + g);
      if (target) {
        target.open = true;
        target.scrollIntoView({ block: 'center' });
        target.style.borderColor = 'var(--c-focus)';
        setTimeout(function () { target.style.borderColor = ''; }, 1200);
      }
      break;
    }
    case 'confirm-cancel': hideConfirm(); break;
    case 'confirm-ok': { const cb = rt.confirmCallback; hideConfirm(); if (cb) cb(); break; }
    case 'retry-scan': flushPending(); post({ type: 'scan' }); break;
    case 'dismiss-error':
      S.errors = []; renderErrorStrip(); renderInstructions(); renderScopePreserve(); renderResults(); break;
    case 'export-report': post({ type: 'exportReport' }); break;
    case 'report-close': S.report = null; S.phase = 'results'; renderResults(); break;
  }
}

export function onInput(e) {
  const t = e.target;
  if (t.id === 'filter-input') {
    S.filter.raw = t.value;
    renderFilterEcho(); renderScopePreserve();
    sendFilter();
    return;
  }
  if (t.matches && t.matches('[data-filter-field="value"]') && t.tagName === 'INPUT') {
    const row = S.filter.rows.find(function (r) { return r.id === t.getAttribute('data-id'); });
    if (row) {
      row.value = t.value;
      renderFilterEcho(); renderScopePreserve();
      sendFilter(); persist();
    }
    return;
  }
  if (t.matches && t.matches('[data-when-field]')) {
    const ins = S.instructions.find(function (i) { return i.id === t.getAttribute('data-id'); }); if (!ins) return;
    const idx = parseInt(t.getAttribute('data-idx'), 10);
    if (!Array.isArray(ins.when) || !ins.when[idx]) return;
    ins.when[idx][t.getAttribute('data-when-field')] = t.value;
    commitInstructions();
    return;
  }
  if (t.matches && t.matches('[data-ins-field]')) {
    const field = t.getAttribute('data-ins-field');
    if (field === 'literalFind' || field === 'literalReplace') {
      // 0.2.9：字面量面板输入 → 翻译为引擎指令（pattern/flags/replacement）
      const row = t.closest('[data-ins-row]'); if (!row) return;
      const got = panelIns(row);
      const lit = got.ins;
      if (field === 'literalFind') lit.litFind = t.value;
      else lit.litReplace = t.value;
      applyLiteralToInstruction(lit);
      commitInstructions();
      if (got.created) { renderInstructions(); refocusPanel(lit.id, '[data-ins-field="' + field + '"]'); }
      return;
    }
    if (field === 'sedScript') {
      // 0.2.21：sed 脚本编辑 → 解析回文本指令（两边实时同步）；失败行留在脚本，
      // 切换回字面量时确认丢弃。UI 视图层同步高亮影子层与行号。
      syncFromSedScript(t.value);
      const area = t.closest('.expr-area');
      const hl = area ? area.querySelector('.code-hl') : null; if (hl) hl.innerHTML = sedHighlight(t.value);
      const gut = area ? area.querySelector('.big-code .gutter') : null;
      const nLines = String(t.value || '').split('\n').length;
      if (gut) gut.innerHTML = String(t.value || '').split('\n').map(function (_, i) { return '<div>' + (i + 1) + '</div>'; }).join('');
      t.style.height = (Math.max(5, nLines) * 1.55) + 'em';
      commitInstructions();
      return;
    }
    if (field === 'yqScript') {
      // 0.2.18 反馈：表达式编辑 → 解析回表单指令（两边实时同步）；失败行留在脚本，
      // 切换回表单时确认丢弃。UI 视图层同步高亮影子层与行号。
      syncFromScript(t.value);
      // UI 视图层：同步高亮影子层与行号（纯渲染，不改数据语义）
      const area = t.closest('.expr-area');
      const hl = area ? area.querySelector('.code-hl') : null; if (hl) hl.innerHTML = yqHighlight(t.value);
      const gut = area ? area.querySelector('.big-code .gutter') : null;
      const nLines = String(t.value || '').split('\n').length;
      if (gut) gut.innerHTML = String(t.value || '').split('\n').map(function (_, i) { return '<div>' + (i + 1) + '</div>'; }).join('');
      t.style.height = (Math.max(3, nLines) * 1.55) + 'em';
      commitInstructions();
      return;
    }
    const row = t.closest('[data-ins-row]'); if (!row) return;
    const ins = S.instructions.find(function (i) { return i.id === row.getAttribute('data-id'); }); if (!ins) return;
    if (field === 'enabled' || t.type === 'checkbox') return;
    if (field === 'strict') {
      ins.strict = t.value === '1';
    } else if (field === 'pattern' && ins.literal) {
      ins.pattern = t.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else {
      ins[field] = t.value;
    }
    if (field === 'flags') t.classList.toggle('is-invalid', !/^[gim]*$/.test(t.value));
    commitInstructions();
  }
}

export function onChange(e) {
  const t = e.target;
  if (t.id === 'diff-file-select') { S.activeDiff = t.value; persist(); preserveFocus(renderResults); return; }
  if (t.getAttribute && t.getAttribute('data-action') === 'filter-only-selected') {
    S.filter.onlySelected = !!t.checked;
    sendFilter(true); renderScopePreserve(); persist(); return;
  }
  if (t.matches && t.matches('[data-filter-field]')) {
    const row = S.filter.rows.find(function (r) { return r.id === t.getAttribute('data-id'); });
    if (!row) return;
    const field = t.getAttribute('data-filter-field');
    if (field === 'dim') {
      row.dim = t.value === 'ext' || t.value === 'state' ? t.value : 'path';
      if (row.dim === 'state' && ['selected', 'hits', 'applicable'].indexOf(row.value) < 0) row.value = 'selected';
    } else if (field === 'op') row.op = t.value === 'exclude' ? 'exclude' : 'include';
    else row.value = t.value;
    sendFilter(true); renderScopePreserve(); persist(); return;
  }
  if (t.matches && t.matches('[data-when-field]')) {
    const ins = S.instructions.find(function (i) { return i.id === t.getAttribute('data-id'); }); if (!ins) return;
    const idx = parseInt(t.getAttribute('data-idx'), 10);
    if (!Array.isArray(ins.when) || !ins.when[idx]) return;
    ins.when[idx][t.getAttribute('data-when-field')] = t.value;
    commitInstructions(true);
    return;
  }
  if (t.matches && t.matches('[data-ins-field]')) {
    const field = t.getAttribute('data-ins-field');
    // 面板字段（字面量 / sed / yq）已在 onInput 里翻译并提交，change 不再回写
    if (field === 'literalFind' || field === 'literalReplace' || field === 'sedScript' ||
        field === 'yqScript') return;
    const row = t.closest('[data-ins-row]'); if (!row) return;
    const ins = S.instructions.find(function (i) { return i.id === row.getAttribute('data-id'); }); if (!ins) return;
    ins[field] = (field === 'enabled') ? t.checked : (field === 'strict' ? t.value === '1' : t.value);
    commitInstructions(true);
    renderInstructions();
  }
}

export function onFocusIn(e) {
  const row = e.target.closest && e.target.closest('[data-ins-row]');
  const id = row ? row.getAttribute('data-id') : '';
  if (id) { S.activeInstructionId = id; persist(); }
}

function handleTreeKey(e, row) {
  const tree = el('scope-tree'); if (!tree) return;
  const rows = Array.from(tree.querySelectorAll('[role="treeitem"]'));
  const idx = rows.indexOf(row);
  const lvl = parseInt(row.getAttribute('aria-level'), 10);
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (rows[idx + 1]) { setRoving(rows[idx + 1]); rows[idx + 1].focus(); }
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (rows[idx - 1]) { setRoving(rows[idx - 1]); rows[idx - 1].focus(); }
    return;
  }
  if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Space') {
    e.preventDefault(); const tri = row.querySelector('.tri'); if (tri) tri.click(); return;
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    const kind = row.getAttribute('data-kind'), path = row.getAttribute('data-path');
    if (kind === 'dir') {
      if (!isExpanded(path, lvl - 1)) { S.expanded[path] = true; persist(); renderScopePreserve(); focusRow(path); }
      else if (rows[idx + 1]) { setRoving(rows[idx + 1]); rows[idx + 1].focus(); }
    }
    return;
  }
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    const kind = row.getAttribute('data-kind'), path = row.getAttribute('data-path');
    if (kind === 'dir' && isExpanded(path, lvl - 1)) { S.expanded[path] = false; persist(); renderScopePreserve(); focusRow(path); }
    else {
      for (let j = idx - 1; j >= 0; j--) {
        if (parseInt(rows[j].getAttribute('aria-level'), 10) < lvl) { setRoving(rows[j]); rows[j].focus(); break; }
      }
    }
  }
}

export function onKeyDown(e) {
  const pv = el('preview-modal');
  if (pv && !pv.hidden) {
    if (e.key === 'Escape') { e.preventDefault(); hidePreview(); }
    return;
  }
  if (!el('confirm-modal').hidden) {
    if (e.key === 'Escape') { e.preventDefault(); hideConfirm(); }
    return;
  }
  // 0.2.24 模板弹框：重命名输入框 Enter=保存 Esc=取消；名称输入框 Enter=保存模板
  if (e.target && e.target.matches && e.target.matches('#tpl-rename-input')) {
    if (e.key === 'Enter') { e.preventDefault(); commitTplRename(); }
    else if (e.key === 'Escape') { e.preventDefault(); S.tplEditId = ''; showTemplates(); }
    return;
  }
  if (e.key === 'Enter' && e.target && e.target.matches && e.target.matches('#tpl-name-input')) {
    e.preventDefault(); saveTplFromInput(); return;
  }
  if (S.review.active) {
    if (e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); reviewAction('selectNext'); return; }
    if (e.key === 'ArrowLeft') { e.preventDefault(); reviewAction('prev'); return; }
    if (e.key === ' ' || e.key === 'Spacebar' || e.key === 'Space') { e.preventDefault(); toggleReviewCurrent(); return; }
    if (e.key === 'Escape') { e.preventDefault(); reviewAction('end'); return; }
  }
  if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
    e.preventDefault(); const i = el('filter-input'); if (i) { i.focus(); i.select(); } return;
  }
  if (e.ctrlKey && e.key === 'Enter') { e.preventDefault(); requestApply(); return; }
  if (e.key === 'Escape') { closeDirMenu(); return; }
  if (e.key === 'Enter' && e.target.matches && e.target.matches('input[data-tagkey]')) {
    e.preventDefault();
    const key = e.target.getAttribute('data-tagkey');
    const btns = document.querySelectorAll('[data-action="tag-add"]');
    for (const b of btns) { if (b.getAttribute('data-key') === key) { b.click(); break; } }
    return;
  }
  const ae = document.activeElement;
  if (ae && ae.matches && ae.matches('[role="treeitem"]')) { handleTreeKey(e, ae); return; }
  if (e.key === 'Enter' && !(ae && ae.matches && ae.matches('input,select,textarea,button,[role="tab"],[role="checkbox"],summary,a'))) {
    e.preventDefault(); post({ type: 'previewAll' });
  }
}

/** 文件行双击 → 只读预览源文件（不改动文件、不影响单击勾选）。 */

let lastPreviewPath = '', lastPreviewAt = 0;

function openPreviewFor(row) {
  const path = row.getAttribute('data-path'); if (!path) return;
  const now = Date.now();
  // dblclick 与 click(detail===2) 兜底可能各触发一次，400ms 内同文件只发一次。
  if (path === lastPreviewPath && now - lastPreviewAt < 400) return;
  lastPreviewPath = path; lastPreviewAt = now;
  const f = rt.flatByPath[path];
  const uri = (f && f.uri) ? f.uri : path;
  post({ type: 'previewFile', uri: uri, path: path });
}

function previewTargetFrom(e) {
  if (!e.target.closest) return null;
  if (e.target.closest('[data-action]')) return null;      // 勾选框/按钮双击不触发
  return e.target.closest('.tree-row.is-file');
}

export function onDblClick(e) {
  // 结构化命中的 diff 行 / 结构预览节点行双击 → 复制节点 key 路径（如 $.a.b）。
  // 行内的复制按钮（data-action）交给 onClick 处理，避免双击触发两次复制。
  if (e.target.closest && !e.target.closest('[data-action]')) {
    const line = e.target.closest('.diff-line.has-path, .pv-line.has-path, .pv-node-row');
    if (line) {
      const p = line.getAttribute('data-path') || line.getAttribute('data-node-path') || '';
      if (p) { e.preventDefault(); copyText(p); }
      return;
    }
  }
  const row = previewTargetFrom(e);
  if (!row) return;
  e.preventDefault();
  openPreviewFor(row);
}
