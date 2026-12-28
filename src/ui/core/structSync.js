/* core/structSync.js —— 结构化「表单 ⇄ 表达式」双向同步（0.2.18 反馈）。
 *
 * 单一事实：S.instructions 里的结构化表单指令（path/kind/value…）；
 * 脚本文本存放在唯一的 yq 指令（yqScript 字段）里作为镜像。
 *  - 表单侧编辑 → syncFromForms() 重新生成脚本镜像（commitInstructions 钩子）
 *  - 表达式侧编辑 → syncFromScript() 解析回表单指令
 *  - 两边都可完整互转时切换静默；有丢失时由切换处弹确认框（见 ui/events.js）
 *
 * 下发宿主的载荷由 currentInstructionsPayload() 组装：
 *  - 表单权威（默认/脚本可完全解析）：全部表单 + 脚本镜像（enabled:false，
 *    宿主规划会忽略它，仅用于面板重载后恢复脚本显示）
 *  - 脚本权威且含无法解析的行（表达式子模式）：只下发 yq 指令（enabled:true），
 *    宿主按 yq 子集展开，无法解析的行照常记入 parseErrors
 */
import { parseYqSubset, instructionsToYq } from '../../core/yqExpr.ts';

import { sedPayload } from './sedSync';

import {
  S,
  curEngine,
} from './state';

import {
  uid,
} from './util';

/** 结构化表单指令（不含 yq 脚本镜像指令） */
export function formInstructions() {
  return S.instructions.filter(function (i) { return i.engine === 'structured' && i.yqScript === undefined; });
}

/** 唯一的脚本镜像指令（可能不存在） */
export function yqInstruction() {
  return S.instructions.find(function (i) { return i.engine === 'structured' && i.yqScript !== undefined; }) || null;
}

function ensureYqInstruction() {
  let yq = yqInstruction();
  if (!yq) {
    yq = { id: uid(), enabled: false, engine: 'structured', fileScope: { mode: 'structured' }, yqScript: '' };
    S.instructions.push(yq);
  }
  return yq;
}

export function setYqScript(text) {
  ensureYqInstruction().yqScript = String(text == null ? '' : text);
}

/** 用新表单指令集替换现有表单（保留文本指令与脚本镜像） */
export function replaceFormInstructions(list) {
  const kept = S.instructions.filter(function (i) { return !(i.engine === 'structured' && i.yqScript === undefined); });
  const yq = yqInstruction();
  // 新表单插到镜像指令之前，保持「文本 → 表单 → 脚本镜像」的稳定顺序
  const at = yq ? kept.indexOf(yq) : kept.length;
  kept.splice(at < 0 ? kept.length : at, 0, ...list);
  S.instructions = kept;
}

/** 表单 → 脚本镜像（表单侧每次提交后调用；表达式子模式绝不调用，避免覆盖输入中脚本）。
 * 空表单且尚无镜像时不创建镜像指令，避免空镜像被引擎切换/计数当成真实指令。 */
export function syncFromForms() {
  const gen = instructionsToYq(formInstructions());
  if (yqInstruction() || gen.script.trim()) setYqScript(gen.script);
  return gen;
}

/** 脚本 → 表单（表达式侧每次输入后调用）。脚本为空白时不动表单。 */
export function syncFromScript(raw) {
  const text = String(raw == null ? '' : raw);
  setYqScript(text);
  const r = parseYqSubset(text);
  if (text.trim()) replaceFormInstructions(r.instructions);
  return r;
}

/**
 * init 下发的指令 → 前端同步模型：
 *  - 有表单 → 表单权威，脚本镜像按表单重生成（旧格式遗留的 yq 指令降级为镜像）
 *  - 只有脚本（表达式子模式会话恢复）→ 解析回表单
 */
export function migrateInstructions() {
  const forms = formInstructions();
  const yq = yqInstruction();
  const script = yq ? String(yq.yqScript || '') : '';
  if (!forms.length && script.trim()) syncFromScript(script);
  else if (forms.length || script.trim()) syncFromForms();
}

/** 当前应下发给宿主的指令载荷（见文件头说明；文本引擎委托 sedSync.sedPayload） */
export function currentInstructionsPayload() {
  if (curEngine() === 'text') return sedPayload();
  const yq = yqInstruction();
  const script = yq ? String(yq.yqScript || '') : '';
  const scriptAuthoritative = S.insSubMode === 'expr' && script.trim() !== '' &&
    parseYqSubset(script).errors.length > 0;
  return S.instructions.filter(function (i) {
    if (i.engine !== 'structured') return true;
    if (i.yqScript !== undefined) return script.trim() !== '';
    return !scriptAuthoritative;
  }).map(function (i) {
    if (i.yqScript !== undefined) return Object.assign({}, i, { enabled: scriptAuthoritative });
    return i;
  });
}

/** 模式条上的同步提示：有丢失信息时返回文案，否则空串 */
export function syncNote() {
  if (curEngine() !== 'structured') return '';
  if (S.insSubMode === 'expr') {
    const yq = yqInstruction();
    const errs = parseYqSubset(String(yq ? yq.yqScript || '' : '')).errors;
    return errs.length ? String(errs.length) : '';
  }
  const lost = instructionsToYq(formInstructions()).lost;
  return lost.length ? lost.join('、') : '';
}
