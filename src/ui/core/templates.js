/* core/templates.js —— 指令模板（0.2.24）：把「载入示例」升级为可管理的模板库。
 *
 * 数据：S.templates = 用户保存的模板清单，宿主 globalState 持久化、init 下发，
 * 编辑后经 setTemplates 整表回写（saveTemplates）。
 * 内置「默认示例」= 原「载入示例」（YQ_SAMPLE / SED_SAMPLE），webview 自带、
 * 不进持久化清单，不可重命名/删除。
 * 模板只存脚本文本（structured = yq v4 子集 / text = sed），载入走表单 ⇄ 脚本既有同步，
 * 与引擎/子模式解耦：任意子模式下保存的模板都能在任意子模式载入。
 */
import { S, curEngine } from './state';

import { post } from './api';

import { uid } from './util';

import { yqInstruction } from './structSync';

import { sedInstruction } from './sedSync';

import { YQ_SAMPLE } from '../../shared/sampleYq.ts';

import { SED_SAMPLE } from '../../shared/sampleSed.ts';

export const BUILTIN_TEMPLATES = [
  { id: 'builtin:yq', name: '默认示例', engine: 'structured', script: YQ_SAMPLE, builtin: true },
  { id: 'builtin:sed', name: '默认示例', engine: 'text', script: SED_SAMPLE, builtin: true },
];

export const TEMPLATES_MAX = 100;

function isValidTpl(tp) {
  return !!tp && typeof tp === 'object' && typeof tp.id === 'string' && tp.id.length > 0 &&
    typeof tp.name === 'string' && tp.name.trim().length > 0 &&
    (tp.engine === 'structured' || tp.engine === 'text') && typeof tp.script === 'string';
}

/** 用户模板（内置示例不在此列） */
export function userTemplates() {
  return S.templates.filter(isValidTpl);
}

/** 当前引擎的模板清单：内置默认示例在前，用户模板按保存顺序排在后 */
export function templatesFor(engine) {
  const builtin = BUILTIN_TEMPLATES.filter(function (b) { return b.engine === engine; });
  return builtin.concat(userTemplates().filter(function (tp) { return tp.engine === engine; }));
}

/** 按 id 找模板（含内置示例；找不到返回 null） */
export function findTemplate(id) {
  const builtin = BUILTIN_TEMPLATES.find(function (b) { return b.id === id; });
  if (builtin) return builtin;
  return userTemplates().find(function (tp) { return tp.id === id; }) || null;
}

/** 与「同引擎同名」重合的既有用户模板（保存覆盖判断用） */
export function findSameName(engine, name) {
  return userTemplates().find(function (tp) { return tp.engine === engine && tp.name === name; }) || null;
}

/** 当前引擎指令对应的脚本文本（表单 ⇄ 脚本镜像由 commitInstructions 持续同步，这里只读） */
export function currentScript() {
  const eng = curEngine();
  const mirror = eng === 'text' ? sedInstruction() : yqInstruction();
  if (!mirror) return '';
  return String(mirror.sedScript !== undefined ? mirror.sedScript : (mirror.yqScript || ''));
}

/** 归一化整表写回：更新本地状态并回发宿主持久化。 */
export function setTemplates(list) {
  S.templates = (Array.isArray(list) ? list : []).filter(isValidTpl).slice(0, TEMPLATES_MAX);
  post({
    type: 'saveTemplates',
    templates: S.templates.map(function (tp) {
      return { id: tp.id, name: tp.name, engine: tp.engine, script: tp.script, ts: tp.ts || 0 };
    }),
  });
}

export function saveTemplate(name, engine, script) {
  const list = userTemplates();
  const existing = findSameName(engine, name);
  if (existing) { existing.script = String(script); existing.ts = Date.now(); }
  else list.push({ id: uid(), name: String(name), engine: engine, script: String(script), ts: Date.now() });
  setTemplates(list);
  return existing;
}

export function renameTemplate(id, name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return { ok: false, reason: 'empty' };
  const list = userTemplates();
  const tp = list.find(function (x) { return x.id === id; });
  if (!tp) return { ok: false, reason: 'missing' };
  if (list.some(function (x) { return x.id !== id && x.engine === tp.engine && x.name === trimmed; })) {
    return { ok: false, reason: 'dup' };
  }
  tp.name = trimmed;
  tp.ts = Date.now();
  setTemplates(list);
  return { ok: true };
}

/** 用当前指令脚本覆盖指定模板（保留名称与顺序；模板后续更新用）。 */
export function overwriteTemplate(id, script) {
  const list = userTemplates();
  const tp = list.find(function (x) { return x.id === id; });
  if (!tp) return false;
  tp.script = String(script);
  tp.ts = Date.now();
  setTemplates(list);
  return true;
}

export function deleteTemplate(id) {
  setTemplates(userTemplates().filter(function (x) { return x.id !== id; }));
}
