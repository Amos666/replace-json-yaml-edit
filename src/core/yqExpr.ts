/**
 * 0.2.7 P3 F13：yq v4 表达式最小子集 → Instruction 列表（纯函数，无 vscode）。
 *
 * 只做"能落成现有 set/delete 指令"的子集，避免引入完整 yq 求值器：
 *   .a.b = value       → set（value 可为字面量或 ${$.x} 插值，走 0.2.6 valueExpr）
 *   del(.a.b)         → delete
 *   .a.b += value     → set（把目标原值 + value 作为新表达式，简化追加语义）
 *
 * 不支持（一期）：|=、select、if/then、env()、递归下降、多文档。
 * 解析失败的行记入 errors，不产出指令（不写坏文件）。
 */

import type { Instruction } from './types.ts';

export interface YqParseResult {
  instructions: Instruction[];
  errors: string[];
}

function makeId(): string {
  return `yq${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function fmt(): 'json' | 'yaml' {
  return 'yaml'; // 表达式模式默认 YAML（可在 UI 切换；此处保持简单）
}

/**
 * 解析 yq 子集文本（每行一条语句，# 注释、空行忽略）。
 */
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
        id: makeId(), enabled: true, engine: 'structured', format: fmt(),
        fileScope: { mode: 'fixed', format: fmt() }, kind: 'delete', path,
      });
      return;
    }
    // .a.b = value  /  .a.b += value
    const assign = /^(\$?\.?[^\s=+]+)\s*(\+=|=)\s*(.+)$/.exec(noPipe);
    if (assign) {
      const path = assign[1].startsWith('.') || assign[1].startsWith('$') ? assign[1] : `$.${assign[1]}`;
      const op = assign[2];
      const rhs = assign[3].trim().replace(/^['"]|['"]$/g, '');
      if (op === '+=') {
        // 追加/相加：用 0.2.6 valueExpr 表达 "原值 + rhs"
        instructions.push({
          id: makeId(), enabled: true, engine: 'structured', format: fmt(),
          fileScope: { mode: 'fixed', format: fmt() }, kind: 'set', path,
          valueExpr: `${path} + ${rhs}`,
        });
      } else {
        // 纯字面量：写到 value；含 ${...} 或引号的当表达式
        if (/\$\{|\+|-|\*|\/|concat\(/.test(rhs)) {
          instructions.push({
            id: makeId(), enabled: true, engine: 'structured', format: fmt(),
            fileScope: { mode: 'fixed', format: fmt() }, kind: 'set', path, valueExpr: rhs,
          });
        } else {
          instructions.push({
            id: makeId(), enabled: true, engine: 'structured', format: fmt(),
            fileScope: { mode: 'fixed', format: fmt() }, kind: 'set', path, value: rhs,
          });
        }
      }
      return;
    }
    errors.push(`第 ${idx + 1} 行无法解析（一期只支持 .a.b = v / del(.a.b) / .a.b += v）：${line}`);
  });
  return { instructions, errors };
}
