/**
 * 0.2.7 P3 F13：yq v4 表达式最小子集 → Instruction 列表（纯函数，无 vscode）。
 *
 * 只做"能落成现有 set/delete 指令"的子集，避免引入完整 yq 求值器：
 *   .a.b = value       → set（value 可为字面量或 ${$.x} 插值，走 0.2.6 valueExpr）
 *   del(.a.b)         → delete
 *   .a.b += value     → set（把目标原值 + value 作为新表达式，简化追加语义）
 *
 * 0.2.18 反馈：新增 instructionsToYq 反向生成器，支撑「表单 ⇄ 表达式」双向同步：
 * 表单指令逐条生成等价脚本行；带引号的字面量（JSON 转义）按字符串字面量解析，
 * 保证生成 → 解析往返不丢内容。
 *
 * 不支持（一期）：|=、select、if/then、env()、递归下降、多文档。
 * 解析失败的行记入 errors，不产出指令（不写坏文件）。
 */

import type { Instruction } from './types.ts';

export interface YqParseResult {
  instructions: Instruction[];
  errors: string[];
}

export interface YqGenResult {
  script: string;
  /** 转换会丢失的设置清单（供切换前确认框），如 ['执行条件（2 条）'] */
  lost: string[];
}

function makeId(): string {
  return `yq${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** rhs 含这些记号时按派生值表达式处理（与 0.2.6 valueExpr 语法一致） */
const EXPR_TOKEN_RE = /\$\{|\+|-|\*|\/|concat\(/;

/**
 * 引号字面量：完整 "..."（JSON 转义）或 '...'（原文）。
 * 返回 undefined 表示不是完整的引号字面量。
 */
export function quotedLiteral(raw: string): string | undefined {
  const s = raw.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      const v = JSON.parse(s) as unknown;
      return typeof v === 'string' ? v : undefined;
    } catch {
      return undefined;
    }
  }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1);
  return undefined;
}

/** 生成脚本时可裸写的值：无引号、无空格、无表达式记号，解析端不会误判 */
function plainToken(s: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9_.:@]*$/.test(s);
}

/** 解析 yq 子集文本（每行一条语句，# 注释、空行忽略）。 */
export function parseYqSubset(src: string): YqParseResult {
  const instructions: Instruction[] = [];
  const errors: string[] = [];
  src.split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line[0] === '#') return;
    const noPipe = line.replace(/\s*\|\s*$/, '');
    // del(.a.b)
    const del = /^del\(\s*(\$?\.?[^\s)]+)\s*\)$/.exec(noPipe);
    if (del) {
      const path = del[1].startsWith('.') || del[1].startsWith('$') ? del[1] : `$.${del[1]}`;
      instructions.push({
        id: makeId(), enabled: true, engine: 'structured',
        fileScope: { mode: 'structured' }, kind: 'delete', path,
      });
      return;
    }
    // .a.b = value  /  .a.b += value
    const assign = /^(\$?\.?[^\s=+]+)\s*(\+=|=)\s*(.+)$/.exec(noPipe);
    if (assign) {
      const path = assign[1].startsWith('.') || assign[1].startsWith('$') ? assign[1] : `$.${assign[1]}`;
      const op = assign[2];
      const rawRhs = assign[3].trim();
      const quoted = quotedLiteral(rawRhs);
      if (op === '+=') {
        // 追加/相加：用 0.2.6 valueExpr 表达 "原值 + rhs"；路径必须包进 ${} 才能被求值器识别
        const rhs = quoted !== undefined ? JSON.stringify(quoted) : rawRhs;
        const ref = path.startsWith('$') ? path : `$${path}`;
        instructions.push({
          id: makeId(), enabled: true, engine: 'structured',
          fileScope: { mode: 'structured' }, kind: 'set', path,
          valueExpr: `\${${ref}} + ${rhs}`,
        });
      } else if (quoted !== undefined) {
        // 完整引号字面量：一定是字符串（不因内容含 + - / 等被误判成表达式）
        instructions.push({
          id: makeId(), enabled: true, engine: 'structured',
          fileScope: { mode: 'structured' }, kind: 'set', path,
          value: quoted, valueType: 'string',
        });
      } else if (EXPR_TOKEN_RE.test(rawRhs)) {
        instructions.push({
          id: makeId(), enabled: true, engine: 'structured',
          fileScope: { mode: 'structured' }, kind: 'set', path, valueExpr: rawRhs,
        });
      } else {
        instructions.push({
          id: makeId(), enabled: true, engine: 'structured',
          fileScope: { mode: 'structured' }, kind: 'set', path, value: rawRhs,
        });
      }
      return;
    }
    errors.push(`第 ${idx + 1} 行无法解析（一期只支持 .a.b = v / del(.a.b) / .a.b += v）：${line}`);
  });
  return { instructions, errors };
}

/**
 * 0.2.18 反馈：结构化表单指令 → yq 子集脚本（instructionsToYq）。
 * 每条可转换指令一行；表达式无法表达的特征（执行条件/严格策略/显式值类型等）
 * 不写入脚本，并记入 lost 供切换前确认。停用指令保留为注释行。
 */
export function instructionsToYq(instructions: Instruction[]): YqGenResult {
  const lines: string[] = [];
  const lost: string[] = [];
  let nDisabled = 0;
  let nWhen = 0;
  let nStrict = 0;
  let nType = 0;
  let nInsert = 0;
  let nComplex = 0;
  let nBadPath = 0;
  for (const ins of instructions) {
    if (ins.engine !== 'structured' || ins.yqScript !== undefined) continue;
    const path = String(ins.path ?? '').trim();
    if (!path || /\s/.test(path)) { nBadPath += 1; continue; }
    const prefix = ins.enabled ? '' : '# (停用) ';
    if (!ins.enabled) nDisabled += 1;
    if (ins.when?.length) nWhen += 1;
    if (ins.strict) nStrict += 1;
    if (ins.kind === 'delete') {
      lines.push(`${prefix}del(${path})`);
      continue;
    }
    if (ins.kind === 'insert') nInsert += 1;
    const expr = String(ins.valueExpr ?? '').trim();
    if (expr) {
      if (/[\n\r]/.test(expr)) { nComplex += 1; continue; }
      // 无表达式记号的派生表达式按引号字面量落脚本（求值结果等价、往返确定）
      lines.push(`${prefix}${path} = ${EXPR_TOKEN_RE.test(expr) ? expr : JSON.stringify(expr)}`);
      continue;
    }
    const vt = ins.valueType;
    if (vt === 'object' || vt === 'array') { nType += 1; continue; }
    const raw = String(ins.value ?? '');
    if (vt === 'number' || vt === 'boolean' || vt === 'null') {
      // 裸字面量：解析端不带 valueType（沿用目标旧类型）；显式类型无法在脚本中表达
      if (!plainToken(raw)) { nType += 1; continue; }
      lines.push(`${prefix}${path} = ${raw}`);
      continue;
    }
    if (vt === 'string') {
      // 引号字面量往返后 valueType 保持 string（裸写会丢掉显式 string 类型）
      if (/[\n\r]/.test(raw)) { nComplex += 1; continue; }
      lines.push(`${prefix}${path} = ${JSON.stringify(raw)}`);
      continue;
    }
    // 缺省（沿用旧值）：可安全裸写则裸写（往返保持缺省语义），否则加引号
    if (plainToken(raw)) {
      lines.push(`${prefix}${path} = ${raw}`);
    } else if (!/[\n\r]/.test(raw)) {
      lines.push(`${prefix}${path} = ${JSON.stringify(raw)}`);
    } else {
      nComplex += 1;
    }
  }
  if (nDisabled) lost.push(nDisabled > 1 ? `已停用的指令（${nDisabled} 条，仅注释保留）` : '已停用的指令（仅注释保留）');
  if (nWhen) lost.push(nWhen > 1 ? `执行条件（${nWhen} 条）` : '执行条件');
  if (nStrict) lost.push(nStrict > 1 ? `严格变更策略（${nStrict} 条）` : '严格变更策略');
  if (nType) lost.push(nType > 1 ? `显式值类型/复杂值（${nType} 条）` : '显式值类型/复杂值');
  if (nInsert) lost.push(nInsert > 1 ? `新增指令按「创建或覆盖」语义转换（${nInsert} 条）` : '新增指令按「创建或覆盖」语义转换');
  if (nComplex) lost.push(nComplex > 1 ? `多行内容（${nComplex} 条）` : '多行内容');
  if (nBadPath) lost.push(nBadPath > 1 ? `路径为空或含空格的指令（${nBadPath} 条）` : '路径为空或含空格的指令');
  return { script: `${lines.join('\n')}${lines.length ? '\n' : ''}`, lost };
}
