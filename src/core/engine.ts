import type { FileChangePlan, Instruction, MinimalPatch } from './types.ts';
import { ht } from '../shared/i18n.ts';
import { matchScope, structuredFormatOf } from './extensionPolicy.ts';
import { planJsonc } from './jsoncAdapter.ts';
import { planYaml } from './yamlAdapter.ts';
import { planText } from './textAdapter.ts';
import { detectConflicts, mergePatches } from './merge.ts';
import { resolveInstructions, usesExprFeatures } from './expression.ts';
import { parseYqSubset } from './yqExpr.ts';
import { parseSedScript } from './sedDialect.ts';
import * as jsonc from 'jsonc-parser';
import { parseAllDocuments } from 'yaml';

export interface PlanOptions {
  maxMatches?: number;
  maxBytes?: number;
}


/** 0.2.6：把文档解析成 JS 值，供表达式/条件读取。失败返回 undefined（指令原样走 adapter，由 adapter 报错）。 */
function docValueFor(text: string, format: 'json' | 'yaml'): unknown {
  try {
    if (format === 'json') {
      const v = jsonc.parse(text);
      return v;
    }
    const docs = parseAllDocuments(text) as any[];
    return docs.length && !docs[0].errors.length ? docs[0].toJS() : undefined;
  } catch {
    return undefined;
  }
}

/** §5.4 一个文件 × 已按 fileScope 挑选过的指令 → FileChangePlan */
export function planFile(
  text: string,
  fileName: string,
  instructions: Instruction[],
  opts: PlanOptions = {},
): FileChangePlan {
  // 0.2.7 P3 F13：把 yq 子集脚本指令展开为普通指令（纯 core，UI 只送文本）
  // 0.2.21：sed 脚本镜像同理展开为普通文本指令
  const expanded: Instruction[] = [];
  const yqErrors: string[] = [];
  for (const ins of instructions) {
    if (ins.yqScript && ins.engine === 'structured') {
      const r = parseYqSubset(ins.yqScript);
      expanded.push(...r.instructions);
      yqErrors.push(...r.errors);
    } else if (ins.sedScript && ins.engine === 'text') {
      const r = parseSedScript(ins.sedScript);
      expanded.push(...r.instructions);
      yqErrors.push(...r.errors);
    } else expanded.push(ins);
  }
  // 结构化指令不再声明目标格式：按文件扩展名选解析器，用户勾选哪些结构化文件就改哪些
  const fileFormat = structuredFormatOf(fileName);
  const structIns = expanded.filter(i => i.engine === 'structured');
  const jsonIns = fileFormat === 'json' ? structIns : [];
  const yamlIns = fileFormat === 'yaml' ? structIns : [];
  const textIns = expanded.filter(i => i.engine === 'text');
  const format: FileChangePlan['format'] = textIns.length
    ? 'text'
    : fileFormat ?? 'json';

  const patches: MinimalPatch[] = [];
  const parseErrors: string[] = [...yqErrors];

  // 0.2.6 需求2一期：仅结构化指令支持派生值/条件。先把文档解析成 JS 值，
  // 再解析每条指令的 when / valueExpr；条件不满足或表达式错误 → 跳过该指令并记账。
  // 0.2.19：docValue 同时传给适配器，供相对更新（|= / 通配 op=）按目标求值。
  let effJsonIns = jsonIns;
  let effYamlIns = yamlIns;
  let jsonDocValue: unknown;
  let yamlDocValue: unknown;
  if ((jsonIns.length || yamlIns.length) &&
      expanded.some(i => i.engine === 'structured' && usesExprFeatures(i))) {
    if (jsonIns.length) {
      jsonDocValue = docValueFor(text, 'json');
      const r = resolveInstructions(jsonIns, jsonDocValue);
      effJsonIns = r.instructions;
      parseErrors.push(...r.errors);
    }
    if (yamlIns.length) {
      yamlDocValue = docValueFor(text, 'yaml');
      const r = resolveInstructions(yamlIns, yamlDocValue);
      effYamlIns = r.instructions;
      parseErrors.push(...r.errors);
    }
  }

  // 0.2.1：任何适配器抛异常都降级为该文件跳过，绝不让单文件问题中断整轮扫描
  if (jsonIns.length) {
    try {
      const r = planJsonc(text, effJsonIns, jsonDocValue);
      patches.push(...r.patches);
      if (r.parseErrors) parseErrors.push(...r.parseErrors);
    } catch (e) {
      parseErrors.push(`JSON 指令规划失败：${(e as Error).message}（已跳过）`);
    }
  }
  if (yamlIns.length) {
    try {
      const r = planYaml(text, effYamlIns, yamlDocValue);
      patches.push(...r.patches);
      if (r.parseErrors) parseErrors.push(...r.parseErrors);
    } catch (e) {
      parseErrors.push(ht('YAML 指令规划失败：{msg}（已跳过）', { msg: (e as Error).message }));
    }
  }
  // 文本指令不受结构化解析失败影响，照常执行（§5.4）
  if (textIns.length) {
    try {
      const r = planText(text, textIns, { maxMatches: opts.maxMatches, maxBytes: opts.maxBytes });
      patches.push(...r.patches);
      if (r.skipReason) parseErrors.push(r.skipReason);
      if (r.errors) parseErrors.push(...r.errors);
    } catch (e) {
      parseErrors.push(ht('文本指令规划失败：{msg}（已跳过）', { msg: (e as Error).message }));
    }
  }

  const conflicts = detectConflicts(patches);
  if (conflicts.length) {
    // 同文件冲突 → 整体标红、列出冲突对，不部分应用
    parseErrors.push(ht('补丁区间重叠冲突：{pairs}', { pairs: conflicts.map(([a, b]) => `${a} ↔ ${b}`).join('，') }));
    return { uri: fileName, format, parseErrors, patches: [] };
  }

  return {
    uri: fileName,
    format,
    ...(parseErrors.length ? { parseErrors } : {}),
    patches: mergePatches(patches),
  };
}

export interface SessionFile {
  uri: string;
  name: string;
  text: string;
}

export interface SessionPlan {
  plans: FileChangePlan[];
  skipped: Array<{ uri: string; reason: string }>;
}

/** 完整会话：按 fileScope 挑选（唯一真相）→ 逐文件 plan */
export function planSession(
  files: SessionFile[],
  instructions: Instruction[],
  opts: PlanOptions = {},
): SessionPlan {
  const plans: FileChangePlan[] = [];
  const skipped: Array<{ uri: string; reason: string }> = [];
  for (const file of files) {
    const applicable = instructions.filter(
      i => i.enabled && matchScope({ path: file.uri, name: file.name }, i.fileScope),
    );
    if (!applicable.length) continue;
    const plan = planFile(file.text, file.uri, applicable, opts);
    if (plan.patches.length === 0 && plan.parseErrors?.length) {
      skipped.push({ uri: file.uri, reason: plan.parseErrors.join('；') });
    }
    plans.push(plan);
  }
  return { plans, skipped };
}
