/* core/sedSync.js —— 文本「字面量 ⇄ sed 脚本」双向同步（0.2.21）。
 *
 * 与 structSync.js（表单 ⇄ yq 表达式）同构：
 *  - 单一事实：S.instructions 里的文本指令（pattern/replacement/literal…）；
 *  - 脚本文本存放在唯一的 sed 指令（sedScript 字段）里作为镜像；
 *  - 字面量侧编辑 → syncSedFromInstructions() 重生成脚本镜像（commitInstructions 钩子）；
 *  - sed 侧编辑 → syncFromSedScript() 解析回文本指令；
 *  - 两边都可完整互转时切换静默；有丢失时由切换处弹确认框（见 ui/events.js）。
 *
 * 下发宿主的载荷由 sedPayload() 组装（structSync.currentInstructionsPayload 委托）：
 *  - 字面量权威（默认/脚本可完全解析）：全部文本指令 + 脚本镜像（enabled:false）
 *  - 脚本权威且含无法解析的行（sed 子模式）：只下发 sed 指令（enabled:true），
 *    宿主按 sed 方言展开，无法解析的行记入 parseErrors
 */
import {
  parseSedScript,
  instructionsToSed,
} from '../../core/sedDialect.ts';

import {
  S,
  curEngine,
} from './state';

import {
  uid,
} from './util';

/** 文本指令（不含 sed 脚本镜像指令） */
export function textInstructions() {
  return S.instructions.filter(function (i) { return i.engine === 'text' && i.sedScript === undefined; });
}

/** 唯一的 sed 脚本镜像指令（可能不存在） */
export function sedInstruction() {
  return S.instructions.find(function (i) { return i.engine === 'text' && i.sedScript !== undefined; }) || null;
}

function ensureSedInstruction() {
  let sed = sedInstruction();
  if (!sed) {
    sed = { id: uid(), enabled: false, engine: 'text', fileScope: { mode: 'all' }, sedScript: '' };
    S.instructions.push(sed);
  }
  return sed;
}

export function setSedScript(text) {
  ensureSedInstruction().sedScript = String(text == null ? '' : text);
}

/** 用新文本指令集替换现有文本指令（保留结构化指令与 sed 镜像） */
export function replaceTextInstructions(list) {
  const kept = S.instructions.filter(function (i) { return !(i.engine === 'text' && i.sedScript === undefined); });
  const sed = sedInstruction();
  // 新指令插到镜像指令之前，保持「结构化 → 文本 → 脚本镜像」的稳定顺序
  const at = sed ? kept.indexOf(sed) : kept.length;
  kept.splice(at < 0 ? kept.length : at, 0, ...list);
  S.instructions = kept;
}

/** 字面量 → 脚本镜像（字面量侧每次提交后调用；sed 子模式绝不调用，避免覆盖输入中的脚本）。
 * 空指令且尚无镜像时不创建镜像指令，避免空镜像被引擎切换/计数当成真实指令。 */
export function syncSedFromInstructions() {
  const gen = instructionsToSed(textInstructions());
  if (sedInstruction() || gen.script.trim()) setSedScript(gen.script);
  return gen;
}

/** 脚本 → 文本指令（sed 侧每次输入后调用）。脚本为空白时不动指令。
 * 解析出的指令沿用镜像的文件范围（sed CLI 语义本身不限定扩展名）。 */
export function syncFromSedScript(raw) {
  const text = String(raw == null ? '' : raw);
  setSedScript(text);
  const r = parseSedScript(text);
  const mirror = sedInstruction();
  const scope = mirror && mirror.fileScope ? mirror.fileScope : { mode: 'all' };
  if (text.trim()) {
    replaceTextInstructions(r.instructions.map(function (i) {
      return Object.assign({}, i, { fileScope: scope });
    }));
  }
  return r;
}

/**
 * init 下发的指令 → 前端同步模型（migrateInstructions 的文本分支）：
 *  - 有文本指令 → 字面量权威，脚本镜像按指令重生成（旧格式遗留的 sed 指令降级为镜像）
 *  - 只有脚本（sed 子模式会话恢复）→ 解析回文本指令
 */
export function migrateTextInstructions() {
  const list = textInstructions();
  const sed = sedInstruction();
  const script = sed ? String(sed.sedScript || '') : '';
  if (!list.length && script.trim()) syncFromSedScript(script);
  else if (list.length || script.trim()) syncSedFromInstructions();
}

/** 当前应下发给宿主的文本指令载荷（curEngine() === 'text' 时由 structSync 委托调用） */
export function sedPayload() {
  const sed = sedInstruction();
  const script = sed ? String(sed.sedScript || '') : '';
  const scriptAuthoritative = S.textSubMode === 'sed' && script.trim() !== '' &&
    parseSedScript(script).errors.length > 0;
  return S.instructions.filter(function (i) {
    if (i.engine !== 'text') return true;
    if (i.sedScript !== undefined) return script.trim() !== '';
    return !scriptAuthoritative;
  }).map(function (i) {
    if (i.sedScript !== undefined) return Object.assign({}, i, { enabled: scriptAuthoritative });
    return i;
  });
}

/** 模式条上的同步提示：有丢失信息/解析错误时返回文案，否则空串 */
export function sedSyncNote() {
  if (curEngine() !== 'text') return '';
  if (S.textSubMode === 'sed') {
    const sed = sedInstruction();
    const errs = parseSedScript(String(sed ? sed.sedScript || '' : '')).errors;
    return errs.length ? String(errs.length) : '';
  }
  const lost = instructionsToSed(textInstructions()).lost;
  return lost.length ? lost.join('、') : '';
}
