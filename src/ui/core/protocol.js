/* core/protocol.js —— 与宿主通信的唯一出口。
 * setInstructions / setScope / setFilter / setGlob / previewAll 全从这里发，
 * 保证「UI 只描述意图，宿主是唯一真相」的边界不被绕过。 */
import {
  post,
} from './api';

import {
  composeRaw,
} from './filters';

import {
  S,
  curEngine,
  persist,
} from './state';

import {
  currentInstructionsPayload,
  syncFromForms,
} from './structSync';

import {
  syncSedFromInstructions,
} from './sedSync';

import {
  debounce,
  timers,
} from './util';

/* ── 发消息（严格按 protocol.ts） ───────────────────────── */

export function commitInstructions(immediate) {
  // 0.2.18 反馈：表单侧编辑后即时重生成表达式镜像（表达式子模式由脚本驱动表单，不回写脚本）
  if (curEngine() === 'structured' && S.insSubMode !== 'expr') syncFromForms();
  // 0.2.21：字面量侧编辑后即时重生成 sed 脚本镜像（sed 子模式由脚本驱动指令，不回写脚本）
  if (curEngine() === 'text' && S.textSubMode !== 'sed') syncSedFromInstructions();
  const payload = currentInstructionsPayload();
  const send = function () { post({ type: 'setInstructions', instructions: payload }); };
  if (immediate) { clearTimeout(timers.ins); send(); } else { debounce('ins', 300, send); }
  persist();
}

export function sendScope(ins) { post({ type: 'setScope', instructionId: ins.id, scope: ins.fileScope }); }

export function sendFilter(immediate) {
  const send = function () { post({ type: 'setFilter', raw: composeRaw(), view: S.view }); };
  if (immediate) { clearTimeout(timers.filter); send(); } else { debounce('filter', 150, send); }
  persist();
}

export function sendGlob() {
  debounce('glob', 300, function () {
    post({ type: 'setGlob', include: S.selection.baseInclude.slice(), exclude: S.selection.baseExclude.slice() });
  });
  persist();
}

/**
 * 立即发送所有防抖中的输入（指令 / 筛选 / glob）。
 * 在「扫描 / 换步 / 预览 / 应用」前调用，避免宿主拿上一版指令出结果
 * （反馈 bug5：修改值后不起效，多因 300ms 防抖窗口内直接点了下一步/应用）。
 */

export function flushPending() {
  if (timers.ins) {
    clearTimeout(timers.ins); timers.ins = undefined;
    if (curEngine() === 'structured' && S.insSubMode !== 'expr') syncFromForms();
    if (curEngine() === 'text' && S.textSubMode !== 'sed') syncSedFromInstructions();
    post({ type: 'setInstructions', instructions: currentInstructionsPayload() });
  }
  if (timers.filter) { clearTimeout(timers.filter); timers.filter = undefined; post({ type: 'setFilter', raw: S.filter.raw, view: S.view }); }
  if (timers.glob) { clearTimeout(timers.glob); timers.glob = undefined; post({ type: 'setGlob', include: S.selection.baseInclude.slice(), exclude: S.selection.baseExclude.slice() }); }
}
