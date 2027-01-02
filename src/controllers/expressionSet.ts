/**
 * 附录 A：表达式集 `.structedit.json` v3 读写；v1/v2 兼容补齐并升级为 v3 写出。
 * 导入/导出走 workspace.showOpenDialog / showSaveDialog + workspace.fs（零外部依赖）。
 */

import * as vscode from 'vscode';
import { validateInstruction } from '../core/index.ts';
import type {
  Engine, FileScope, Instruction, StructOp, TextOp, ValueType,
} from '../core/types.ts';
import { ht } from '../shared/i18n.ts';
import { EXPRESSION_SET_VERSION } from './types.ts';
import type { ExpressionSetV3 } from './types.ts';

let idSeq = 0;
function genId(): string {
  idSeq += 1;
  return `i${Date.now().toString(36)}${idSeq.toString(36)}`;
}

function asString(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}

function asStringArray(v: unknown, fallback: string[] = []): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : fallback;
}

const VALUE_TYPES = ['string', 'number', 'boolean', 'null', 'object', 'array'];

export interface NormalizedSet {
  set: ExpressionSetV3;
  upgraded: boolean;
  warnings: string[];
}

/**
 * 归一化任意输入为规范 v3：
 * - version !== 3 或指令缺 fileScope → 兼容补齐并 upgraded=true（读入后一律升级写出）；
 * - 结构化：fileScope 固定为 structured（不区分 JSON/YAML，解析器按文件扩展名选择）；
 * - 文本：缺 fileScope 默认 all；不支持 fixed/structured（自动纠正为 all）；
 * - 校验 custom.include/exclude 为字符串数组、treeFilter.raw 为字符串。
 */
export function normalizeExpressionSet(raw: unknown): NormalizedSet {
  const warnings: string[] = [];
  if (!raw || typeof raw !== 'object') {
    throw new Error(ht('表达式集不是合法的 JSON 对象。'));
  }
  const o = raw as Record<string, unknown>;
  const version = typeof o.version === 'number' ? o.version : 2;
  const rawInstructions = Array.isArray(o.instructions) ? o.instructions : [];
  let upgraded = version !== EXPRESSION_SET_VERSION;

  const instructions: Instruction[] = [];
  for (const ri of rawInstructions) {
    if (!ri || typeof ri !== 'object') continue;
    const r = { ...(ri as Record<string, unknown>) };
    const engine: Engine = r.engine === 'text' ? 'text' : 'structured';
    const id = asString(r.id) || genId();
    const enabled = r.enabled !== false;

    let fileScope: FileScope;
    const rs = r.fileScope && typeof r.fileScope === 'object'
      ? (r.fileScope as Record<string, unknown>) : null;
    if (engine === 'structured') {
      // 结构化指令不区分 JSON/YAML：解析器按文件扩展名选择
      fileScope = { mode: 'structured' };
    } else if (rs) {
      const mode = asString(rs.mode);
      if (mode === 'custom') {
        if (rs.include !== undefined && !Array.isArray(rs.include)) {
          warnings.push(ht('指令 {id}：custom.include 应为字符串数组。', { id }));
        }
        if (rs.exclude !== undefined && !Array.isArray(rs.exclude)) {
          warnings.push(ht('指令 {id}：custom.exclude 应为字符串数组。', { id }));
        }
        fileScope = {
          mode: 'custom',
          include: asStringArray(rs.include),
          exclude: asStringArray(rs.exclude),
        };
      } else {
        if (mode !== 'all') {
          warnings.push(ht('指令 {id}：文本指令不支持 {mode} 扩展名策略，已改为 all。', { id, mode: mode || ht('未知') }));
        }
        fileScope = { mode: 'all' };
      }
    } else {
      // v1/v2 兼容：无 fileScope
      upgraded = true;
      fileScope = { mode: 'all' };
    }

    let ins: Instruction;
    if (engine === 'structured') {
      const kind: StructOp = r.kind === 'delete' ? 'delete' : r.kind === 'insert' ? 'insert' : 'set';
      const vt = r.valueType;
      const valueType: ValueType | undefined =
        typeof vt === 'string' && VALUE_TYPES.includes(vt) ? (vt as ValueType) : undefined;
      ins = {
        id, enabled, engine, fileScope,
        kind,
        path: asString(r.path),
        value: asString(r.value),
        ...(valueType ? { valueType } : {}),
        scope: r.scope === 'first' ? 'first' : 'all',
        createPath: r.createPath === true,
      };
    } else {
      const textOp: TextOp = r.textOp === 'deleteLine' ? 'deleteLine' : 'replace';
      const lineRange = (r.lineRange && typeof r.lineRange === 'object')
        ? (r.lineRange as { from?: number; to?: number })
        : undefined;
      ins = {
        id, enabled, engine, fileScope,
        textOp,
        pattern: asString(r.pattern),
        replacement: asString(r.replacement),
        flags: asString(r.flags, 'g'),
        ...(lineRange ? { lineRange } : {}),
      };
    }
    const err = validateInstruction(ins);
    if (err) warnings.push(ht('指令 {id}：{err}', { id, err }));
    instructions.push(ins);
  }

  const sel = o.selection && typeof o.selection === 'object'
    ? (o.selection as Record<string, unknown>) : {};
  const overrides = sel.overrides && typeof sel.overrides === 'object'
    ? (sel.overrides as Record<string, unknown>) : {};
  if (sel.treeFilter !== undefined && typeof sel.treeFilter !== 'string') {
    warnings.push(ht('selection.treeFilter 应为字符串，已按空串处理。'));
  }
  if (sel.include !== undefined && !Array.isArray(sel.include)) {
    warnings.push(ht('selection.include 应为字符串数组。'));
  }
  if (sel.exclude !== undefined && !Array.isArray(sel.exclude)) {
    warnings.push(ht('selection.exclude 应为字符串数组。'));
  }
  // 0.2.30：扫描根目录（可选）。非字符串或为空 → 视为未保存，导入时保留当前根目录。
  const scopeRoot = asString(o.scopeRoot).trim();

  const set: ExpressionSetV3 = {
    version: EXPRESSION_SET_VERSION,
    name: asString(o.name, 'Batch Replace 会话'),
    selection: {
      include: asStringArray(sel.include),
      exclude: asStringArray(sel.exclude),
      treeFilter: asString(sel.treeFilter),
      overrides: {
        add: asStringArray(overrides.add),
        remove: asStringArray(overrides.remove),
      },
    },
    instructions,
    ...(scopeRoot ? { scopeRoot } : {}),
  };
  return { set, upgraded, warnings };
}

export function readExpressionSet(text: string): NormalizedSet {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (e) {
    throw new Error(`表达式集 JSON 解析失败：${(e as Error).message}`);
  }
  return normalizeExpressionSet(raw);
}

export function writeExpressionSet(set: ExpressionSetV3): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(set, null, 2)}\n`);
}

/** 导入：读文件 → 归一化 → 若为旧版则升级为 v3 写回原文件（附录 A）。 */
export async function importExpressionSet(): Promise<NormalizedSet | undefined> {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: { [ht('表达式集')]: ['json'] },
    openLabel: ht('导入表达式集'),
  });
  const uri = picked?.[0];
  if (!uri) return undefined;
  const bytes = await vscode.workspace.fs.readFile(uri);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const result = readExpressionSet(text);
  if (result.upgraded) {
    await vscode.workspace.fs.writeFile(uri, writeExpressionSet(result.set));
    result.warnings.push(ht('已把旧版表达式集升级为 v3 并写回原文件。'));
  }
  return result;
}

/** 导出：校验/归一化 data（前端 buildExpressionSet 产物）→ showSaveDialog → 写文件。 */
export async function exportExpressionSet(data: unknown): Promise<NormalizedSet | undefined> {
  const normalized = normalizeExpressionSet(data);
  const folder = vscode.workspace.workspaceFolders?.[0];
  // 0.2.7 P3 F15：默认保存到 .batchedit/（与 minimax 目录约定一致）
  const setDir = folder ? vscode.Uri.joinPath(folder.uri, '.batchedit') : undefined;
  if (setDir) { try { await vscode.workspace.fs.createDirectory(setDir); } catch { /* 已存在 */ } }
  const target = await vscode.window.showSaveDialog({
    defaultUri: setDir
      ? vscode.Uri.joinPath(setDir, 'expressions.json')
      : undefined,
    filters: { [ht('表达式集')]: ['json'] },
    saveLabel: ht('导出表达式集到 .batchedit/'),
  });
  if (!target) return undefined;
  await vscode.workspace.fs.writeFile(target, writeExpressionSet(normalized.set));
  return normalized;
}
