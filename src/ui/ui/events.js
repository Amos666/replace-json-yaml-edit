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
  el,
  uid,
} from '../core/util';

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
  findTagInput,
} from '../views/tags';

import {
  announce,
  toast,
} from '../views/widgets';

/** Shift 范围勾选的锚点（当前视图内的路径）。 */

let lastTriPath = null;


/**
 * 0.2.9：字面量模式 → 引擎指令的翻译。
 *
 * 引擎底层是 JS RegExp（pattern + flags），因此这里把「查找串」转义成正则，
 * 并按三个开关推导 flags：
 *   区分大小写（默认开）→ 无 i；全字匹配 → 加 \b 包裹；仅首次 → 无 g
 * 翻译后仍是普通 text 指令，宿主与 core 完全不感知「字面量」这一层。
 */
function findLiteralIns() {
  return S.instructions.find(function (i) { return i.engine === 'text' && i.literal; });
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
}

export function onClick(e) {
  // 远程桌面 / VNC 常不派发 dblclick；用第二次 click 的 detail===2 兜底触发预览。
  if (e.detail === 2) {
    const prow = previewTargetFrom(e);
    if (prow) {
      e.preventDefault();
      if (switchDiffFromResultTree(prow)) return;
      openPreviewFor(prow); return;
    }
  }
  // 0.2.2：结果树行「单击」也立即切换右侧 Diff（远程桌面常不派发 dblclick，单击兜底更可靠）。
  const srow = e.target.closest ? e.target.closest('.result-tree .tree-row.is-file.is-readonly') : null;
  if (srow && !(e.target.closest('[data-action]'))) {
    switchDiffFromResultTree(srow);
    return;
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
    case 'preview-close': hidePreview(); break;
    case 'preview-open-editor': if (S.previewUri) post({ type: 'openFile', uri: S.previewUri }); break;
    case 'pv-view': {
      S.pvView = t.getAttribute('data-view') === 'structure' ? 'structure' : 'text';
      renderPreviewBody({ text: S.pvText || '', error: undefined });
      break;
    }
    case 'copy-node-path': {
      const path = t.getAttribute('data-path') || '';
      if (!path) break;
      (function () {
        const done = function () { toast('已复制 ' + path); };
        const fallback = function () { post({ type: 'copyToClipboard', text: path }); done(); };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(path).then(done, fallback);
          } else fallback();
        } catch (_e) { fallback(); }
      })();
      break;
    }

    case 'import': post({ type: 'importExpressionSet' }); break;
    case 'export': post({ type: 'exportExpressionSet', data: buildExpressionSet() }); toast('已发出导出请求'); break;
    case 'history': post({ type: 'showReport' }); break;
    case 'help': post({ type: 'help' }); break;
    case 'undo-last': {
      if (!S.canUndo) { toast('暂无可回退的批量修改'); break; }
      post({ type: 'undoLast' });
      toast('正在回退上次批量修改…');
      break;
    }

    case 'engine-tab': {
      const eng = t.getAttribute('data-engine');
      // 0.2.7 P1 F2：模式互斥 —— 切到另一引擎时，若原引擎有指令，确认后清空（避免两套语义叠加）。
      const other = (eng === 'text') ? 'structured' : 'text';
      const otherList = S.instructions.filter(function (i) {
        return other === 'text' ? i.engine === 'text' : (i.engine === 'structured' && !i.valueExpr && !(i.when && i.when.length));
      });
      if (otherList.length) {
        showConfirm('切换修改模式',
          '<p>当前还有 <strong>' + otherList.length + '</strong> 条' + (other === 'text' ? '文本' : '结构化') +
          '指令。两种模式语义不同，切换后将清空它们，避免重复修改。</p><p class="sec-note">确认后不可撤销，请确认已保存需要的指令。</p>',
          function () {
            S.instructions = S.instructions.filter(function (i) {
              return other === 'text' ? i.engine !== 'text' : !(i.engine === 'structured' && !i.valueExpr && !(i.when && i.when.length));
            });
            commitInstructions(true);
            S.targetFormat = eng === 'text' ? 'sed' : (S.targetFormat === 'sed' ? 'json' : S.targetFormat);
            persist();
            bumpFlatVersion();  // 目标格式变了 → 可选后缀变了 → 勾选集缓存失效（U8 计数同源）
            renderInstructions(); renderScopePreserve(); renderWizard(); renderBottomBar(); renderOverview();
            toast('已清空 ' + otherList.length + ' 条另一模式指令');
          });
        break;
      }
      S.targetFormat = eng === 'text' ? 'sed' : (S.targetFormat === 'sed' ? 'json' : S.targetFormat);
      persist();
      bumpFlatVersion();  // 目标格式变了 → 可选后缀变了 → 勾选集缓存失效（U8 计数同源）
      renderInstructions(); renderScopePreserve(); renderBottomBar(); renderOverview(); break;
    }
    case 'target-format':
      S.targetFormat = t.getAttribute('data-format'); persist();
      bumpFlatVersion(); // 白名单变化：勾选集 / 目录三态缓存失效
      renderInstructions(); renderScopePreserve(); break;
    case 'add-ins': {
      const ins = newInstruction(); S.instructions.push(ins); S.activeInstructionId = ins.id;
      commitInstructions(true); renderInstructions(); renderWizard(); announce('已添加指令'); break;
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
      S.insSubMode = t.getAttribute('data-mode') === 'expr' ? 'expr' : 'form';
      persist(); renderInstructions(); break;
    }
    case 'text-submode': {
      // 0.2.9：文本二级模式（字面量 / sed）
      S.textSubMode = t.getAttribute('data-mode') === 'sed' ? 'sed' : 'literal';
      persist(); renderInstructions(); break;
    }
    case 'toggle-lit-case':
    case 'toggle-lit-word':
    case 'toggle-lit-first': {
      // 0.2.9：字面量面板的三个开关 → 重新计算该指令的正则与 flags
      const lit = findLiteralIns();
      if (!lit) break;
      if (t.getAttribute('data-action') === 'toggle-lit-case') lit.litCaseSensitive = !(lit.litCaseSensitive !== false);
      else if (t.getAttribute('data-action') === 'toggle-lit-word') lit.litWholeWord = !(lit.litWholeWord === true);
      else lit.litFirstOnly = !(lit.litFirstOnly === true);
      applyLiteralToInstruction(lit);
      commitInstructions(true); renderInstructions(); break;
    }
    case 'load-example': {
      // 0.2.8：载入示例脚本（原型「载入示例…」），仅当当前无脚本或用户确认时覆盖
      const eng = curEngine();
      const sample = eng === 'text'
        ? '# sed 表达式（每行一条）\ns/^(\\s*timeout:\\s*).*/\\1timeout: 45/'
        : '# 修改表达式（yq v4 子集）\n.service.timeout = 45\n.service.retries = 3\ndel(.service.legacyMode)';
      const apply = function () {
        if (eng === 'text') {
          // 文本模式：填入第一条文本指令的 pattern（若不存在则新增）
          let ti = S.instructions.find(function (i) { return i.engine === 'text'; });
          if (!ti) { ti = newInstruction('text'); S.instructions.push(ti); }
          ti.kind = 'replace'; ti.pattern = sample.split('\n').filter(function (l) { return l && l.charAt(0) !== '#'; }).join('\n');
        } else {
          let yq = S.instructions.find(function (i) { return i.yqScript !== undefined; });
          if (!yq) { yq = newInstruction('structured'); yq.yqScript = ''; S.instructions.push(yq); }
          yq.yqScript = sample;
          S.insSubMode = 'expr';
        }
        commitInstructions(true); renderInstructions(); toast('已载入示例，可按需修改');
      };
      const hasContent = eng === 'text'
        ? S.instructions.some(function (i) { return i.engine === 'text' && i.pattern; })
        : S.instructions.some(function (i) { return i.yqScript && i.yqScript.trim(); });
      if (hasContent) showConfirm('载入示例', '<p>载入示例会覆盖当前表达式 / 替换内容，确定继续？</p>', apply);
      else apply();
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
    case 'ins-format': {
      const id = t.getAttribute('data-id'), fmt = t.getAttribute('data-format');
      const ins = S.instructions.find(function (i) { return i.id === id; }); if (!ins) return;
      ins.format = fmt; ins.fileScope = { mode: 'fixed', format: fmt };
      sendScope(ins); commitInstructions(true); renderInstructions(); break;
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
      toast('已逐级聚焦到「' + dir + '」，点面包屑可回退'); break;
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
        showConfirm('仅保留命中集',
          '<p>将把选择集收敛为当前筛选视图 <strong>' + hits.length + '</strong> 个文件，命中集之外的已勾选项会被取消。此操作可能大批量取消勾选。</p>',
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
        toast('此后缀不可勾选：当前目标格式只支持 ' + (whitelistText() || '全部类型'));
        break;
      }
      const next = t.getAttribute('aria-checked') !== 'true';
      if (kind === 'dir') {
        // 所见即所得：目录级联只作用于当前筛选视图内的后代
        const visibleUris = visibleFlat().filter(function (f) { return !isLocked(f) && f.path.indexOf(path + '/') === 0; }).map(function (f) { return f.uri; }).filter(Boolean);
        post({ type: 'selectFolder', path: path, checked: next, visibleUris: visibleUris });
        toast((next ? '已勾选' : '已取消') + '「' + path + '」下可见的 ' + visibleUris.length + ' 个文件（筛选外不受影响）');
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
        toast('范围' + (next ? '勾选' : '取消') + ' ' + targets.length + ' 个文件（Shift 连续选择）');
        lastTriPath = path;
      } else {
        const f = rt.flatByPath[path]; if (f && f.uri) post({ type: 'select', uri: f.uri, checked: next });
        lastTriPath = path;
      }
      S.customSelection = true; S.globMode = 'summary'; persist();
      break;
    }
    case 'result-toggle-dir': {
      const rp = t.getAttribute('data-rpath');
      S.resultExpanded[rp] = t.getAttribute('aria-expanded') !== 'true';
      renderResults(); break;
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

    case 'scan': flushPending(); post({ type: 'scan' }); toast('已发出重新扫描请求'); break;
    case 'cancel-scan': post({ type: 'cancelScan' }); break;
    case 'preview-all': flushPending(); post({ type: 'previewAll' }); break;
    case 'apply': requestApply(); break;
    case 'diff-mode': S.diffTextMode = t.getAttribute('data-view') === 'text' ? true : (t.getAttribute('data-view') === 'unified' ? false : !S.diffTextMode); renderResults(); break;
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
      let lit = findLiteralIns();
      if (!lit) {
        lit = newInstruction();
        lit.engine = 'text';
        lit.literal = true;
        lit.textOp = 'replace';
        lit.litCaseSensitive = true;
        lit.litWholeWord = false;
        lit.litFirstOnly = false;
        lit.litFind = '';
        lit.litReplace = '';
        S.instructions.push(lit);
      }
      if (field === 'literalFind') lit.litFind = t.value;
      else lit.litReplace = t.value;
      applyLiteralToInstruction(lit);
      commitInstructions();
      return;
    }
    if (field === 'sedPattern') {
      // 0.2.9：sed 子模式 → 文本指令的 pattern（每行一条）
      let sed = S.instructions.find(function (i) { return i.engine === 'text' && !i.literal; });
      if (!sed) {
        sed = newInstruction();
        sed.engine = 'text';
        sed.textOp = 'replace';
        S.instructions.push(sed);
      }
      sed.pattern = t.value;
      sed.replacement = sed.replacement || '';
      const hl = el('sed-hl'); if (hl) hl.textContent = t.value;
      const gut = document.querySelector('.big-code .gutter');
      if (gut) gut.innerHTML = String(t.value || '').split('\n').map(function (_, i) { return '<div>' + (i + 1) + '</div>'; }).join('');
      t.style.height = (Math.max(3, String(t.value || '').split('\n').length) * 1.55) + 'em';
      commitInstructions();
      return;
    }
    if (field === 'yqScript') {
      let yq = S.instructions.find(function (i) { return i.yqScript !== undefined; });
      if (!yq) {
        yq = { id: uid(), enabled: true, engine: 'structured', format: 'yaml',
          fileScope: { mode: 'fixed', format: 'yaml' }, kind: 'set', path: '', yqScript: '' };
        S.instructions.push(yq);
      }
      yq.yqScript = t.value;
      // UI 视图层：同步高亮影子层与行号（纯渲染，不改数据语义）
      const hl = el('yq-hl'); if (hl) hl.innerHTML = yqHighlight(t.value);
      const gut = document.querySelector('.big-code .gutter');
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
    const row = t.closest('[data-ins-row]'); if (!row) return;
    const ins = S.instructions.find(function (i) { return i.id === row.getAttribute('data-id'); }); if (!ins) return;
    const field = t.getAttribute('data-ins-field');
    ins[field] = (field === 'enabled') ? t.checked : (field === 'strict' ? t.value === '1' : t.value);
    commitInstructions(true);
    renderInstructions();
  }
}

export function onFocusIn(e) {
  const row = e.target.closest && e.target.closest('[data-ins-row]');
  if (row) { S.activeInstructionId = row.getAttribute('data-id'); persist(); }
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

/** 0.2.2：第③步结果树行双击 → 切换右侧 Diff 视图；返回 true 表示已处理。 */

function switchDiffFromResultTree(row) {
  if (!row || !row.classList.contains('is-readonly')) return false;
  const uri = row.getAttribute('data-diff-uri');
  if (!uri) return false;
  if (S.activeDiff !== uri) {
    S.activeDiff = uri;
    persist();
    renderResults();
  }
  return true;
}

export function onDblClick(e) {
  const row = previewTargetFrom(e);
  if (!row) return;
  e.preventDefault();
  if (switchDiffFromResultTree(row)) return;
  openPreviewFor(row);
}
