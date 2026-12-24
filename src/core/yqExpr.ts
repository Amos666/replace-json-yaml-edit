/**
 * yq v4 语法对齐的表达式层（纯函数，无 vscode）。
 *
 * 0.2.19 起：语句语法与 yq v4 保持一致（复杂运算符族除外），两边脚本可互相粘贴：
 *   .a.b = value          创建或覆盖（右侧支持路径引用/算术/JSON 对象数组字面量）
 *   .a.b += -= *= /= v    自身原值参与运算（数字运算、字符串拼接）
 *   .a.b |= expr          相对更新（右侧以每个目标节点为上下文，「.」表示当前值）
 *   del(.a.b)             删除（路径支持 [] / [*] splat）
 *   # 注释                整行与行尾注释均可（yq 同）；「# (停用) / # (严格) 语句」注解往返保留停用与严格指令
 * 值字面量：true/false/null/数字裸写按字面量类型写入（yq 语义）；裸词视为字符串；
 * 字符串建议加引号；对象/数组用 {"a": 1} / [1, 2]（JSON 语法，yq 同）。
 * RHS 路径引用（.b = .a、.c = .x + 1）内部翻译为 ${} 插值求值；${} 与 concat( 仍兼容
 * （0.2.6/0.2.18 遗留写法），生成端始终输出 yq 原生形式。
 *
 * 不支持（yq 复杂运算符族）：select/with/if/then、管道与逗号多路径、递归下降 ..、
 * env()/load()、字符串函数族、datetime、entries、anchor 运算符等。
 * 解析失败的行记入 errors，不产出指令（不写坏文件）。
 */

import type { Instruction, ValueType } from './types.ts';
import { compilePath } from './pathLang.ts';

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

/** rhs 含这些记号时按派生值表达式处理（0.2.6 遗留语法仍兼容） */
const EXPR_TOKEN_RE = /\$\{|\+|-|\*|\/|concat\(/;

/** 内部相对更新记号：|= / 通配 op= 的 RHS 中「当前目标自身原值」 */
const SELF = '$this';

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

/** 裸值字面量类型（yq 语义）：true/false/null/数字 → 对应类型，其余不是字面量 */
function literalValue(raw: string): { value: unknown; valueType: ValueType } | null {
  const s = raw.trim();
  if (s === 'true') return { value: true, valueType: 'boolean' };
  if (s === 'false') return { value: false, valueType: 'boolean' };
  if (s === 'null') return { value: null, valueType: 'null' };
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)) return { value: Number(s), valueType: 'number' };
  return null;
}

/** 剥离未引号部分的行尾 # 注释（yq 语义）；无注释原样返回 */
function stripTrailingComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '#') return line.slice(0, i).trimEnd();
  }
  return line;
}

/** 注释标注行：「# (停用) 语句」——停用指令以注释往返，yq 中本就是注释、安全跳过 */
function parseAnnotation(line: string): { flags: string[]; rest: string } | null {
  const m = /^#\s*\(([^)]+)\)\s*(.+)$/.exec(line);
  if (!m) return null;
  return { flags: m[1].split(/[、,，]/).map(s => s.trim()), rest: m[2].trim() };
}

/** RHS 是否含 yq 原生路径引用（.x / $.x / ."k" / .[0]，不含 ${} 内部——那由翻译器原样保留） */
function containsYqPathRef(s: string): boolean {
  return /(^|[^\w$.])\$?\.[A-Za-z_"'\[]/.test(s);
}

/** yq 路径段是否从该位置开始（. 后跟字母/引号/下标/通配） */
function startsPathSegment(src: string, i: number): boolean {
  return i < src.length && /[A-Za-z0-9_$"'\[]/.test(src[i]);
}

/**
 * 从 start 处扫描一条 yq 路径（$?\.? 开头），返回内部统一路径文本与结束位置。
 * 支持：.a.b、$\.a、"."键（."k" 与 .["k"]）、[0]、[*]、[]（归一为 [*]）。
 * 裸段字符与 yq 一致（不含 - * / 等，含 - 的键在 yq 里也必须加引号）。
 */
function scanYqPath(src: string, start: number): { path: string; next: number } {
  let i = start;
  if (src[i] === '$') {
    i += 1;
    if (src[i] === '.') i += 1;
  } else {
    i += 1; // 跳过 '.'
  }
  let out = '$';
  const pushKey = (key: string) => {
    out += /^[A-Za-z0-9_]+$/.test(key) ? `.${key}` : `.${JSON.stringify(key)}`;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '[') {
      i += 1;
      if (src[i] === '*' || src[i] === ']') {
        // [*] 与 []（yq splat）→ 内部 [*]
        if (src[i] === '*') i += 1;
        if (src[i] !== ']') throw new Error('路径语法错误（缺少 ]）');
        i += 1;
        out += '[*]';
        continue;
      }
      if (src[i] === '"' || src[i] === "'") {
        const q = src[i];
        i += 1;
        let buf = '';
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\' && i + 1 < src.length) { buf += src[i + 1]; i += 2; }
          else { buf += src[i]; i += 1; }
        }
        if (i >= src.length) throw new Error('路径语法错误（引号未闭合）');
        i += 1;
        if (src[i] !== ']') throw new Error('路径语法错误（缺少 ]）');
        i += 1;
        pushKey(buf);
        continue;
      }
      let num = '';
      while (i < src.length && /[0-9]/.test(src[i])) { num += src[i]; i += 1; }
      if (!num || src[i] !== ']') throw new Error('路径语法错误（数组下标无效）');
      i += 1;
      out += `[${num}]`;
      continue;
    }
    if (c === '.') {
      // ."key" 形式
      if (src[i + 1] === '"' || src[i + 1] === "'") {
        const q = src[i + 1];
        i += 2;
        let buf = '';
        while (i < src.length && src[i] !== q) {
          if (src[i] === '\\' && i + 1 < src.length) { buf += src[i + 1]; i += 2; }
          else { buf += src[i]; i += 1; }
        }
        if (i >= src.length) throw new Error('路径语法错误（引号未闭合）');
        i += 1;
        pushKey(buf);
        continue;
      }
      if (!startsPathSegment(src, i + 1) || /[0-9]/.test(src[i + 1])) break;
      i += 1;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(c)) {
      let buf = '';
      while (i < src.length && /[A-Za-z0-9_]/.test(src[i])) { buf += src[i]; i += 1; }
      pushKey(buf);
      continue;
    }
    break;
  }
  return { path: out, next: i };
}

/**
 * yq 原生 RHS → 内部 valueExpr：路径引用包成 ${}，独立「.」（仅 |=）包成 ${$this}；
 * 已有的 ${...} 与引号字符串原样保留，运算符/数字/括号原样保留。
 */
function translateYqRhs(rhs: string, allowSelf: boolean): string {
  let out = '';
  let i = 0;
  const n = rhs.length;
  while (i < n) {
    const c = rhs[i];
    if (c === '"' || c === "'") {
      const q = c;
      let buf = c;
      i += 1;
      while (i < n && rhs[i] !== q) {
        if (rhs[i] === '\\' && i + 1 < n) { buf += rhs[i] + rhs[i + 1]; i += 2; }
        else { buf += rhs[i]; i += 1; }
      }
      if (i >= n) throw new Error('字符串引号未闭合');
      buf += q;
      i += 1;
      out += buf;
      continue;
    }
    if (c === '$' && rhs[i + 1] === '{') {
      const end = rhs.indexOf('}', i + 2);
      if (end === -1) throw new Error('表达式缺少 }');
      out += rhs.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (c === '$') {
      const { path, next } = scanYqPath(rhs, i);
      out += `\${${path}}`;
      i = next;
      continue;
    }
    if (c === '.') {
      if (startsPathSegment(rhs, i + 1)) {
        const { path, next } = scanYqPath(rhs, i);
        out += `\${${path}}`;
        i = next;
        continue;
      }
      if (!allowSelf) throw new Error('右侧的「.」仅用于 |=（表示当前值）');
      out += `\${${SELF}}`;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

type Rhs =
  | { type: 'value'; value: unknown; valueType: ValueType }
  | { type: 'expr'; expr: string };

/** RHS 解析：引号/字面量/JSON → 具体值；其余按表达式（含 yq 路径引用翻译） */
function resolveRhs(rawRhs: string, allowSelf: boolean): Rhs {
  const s = rawRhs.trim();
  const quoted = quotedLiteral(s);
  if (quoted !== undefined) return { type: 'value', value: quoted, valueType: 'string' };
  if (s[0] === '{' || s[0] === '[') {
    let v: unknown;
    try {
      v = JSON.parse(s);
    } catch {
      throw new Error('对象/数组字面量必须是合法 JSON');
    }
    return { type: 'value', value: v, valueType: Array.isArray(v) ? 'array' : 'object' };
  }
  const lit = literalValue(s);
  if (lit) return { type: 'value', ...lit };
  if (allowSelf) {
    // |=：RHS 以目标节点为上下文，独立「.」= 当前值，必须整段翻译
    const t = translateYqRhs(s, true);
    if (EXPR_TOKEN_RE.test(t)) return { type: 'expr', expr: t };
    return { type: 'value', value: s, valueType: 'string' };
  }
  if (containsYqPathRef(s)) return { type: 'expr', expr: translateYqRhs(s, false) };
  if (s === '.') throw new Error('右侧的「.」仅用于 |=（表示当前值）');
  if (/concat\(/.test(s)) return { type: 'expr', expr: s };
  if (EXPR_TOKEN_RE.test(s)) return { type: 'expr', expr: s };
  return { type: 'value', value: s, valueType: 'string' };
}

/** 具体值 → 表达式记号文本（引号字符串/裸数字布尔/null/JSON） */
function renderRhsValue(v: unknown, vt: ValueType): string {
  if (vt === 'string') return JSON.stringify(String(v));
  if (vt === 'null') return 'null';
  if (vt === 'object' || vt === 'array') return JSON.stringify(v);
  return String(v);
}

/** 具体值 → instruction.value 原始文本（object/array 存 JSON，其余 String） */
function valueToRaw(v: unknown, vt: ValueType): string {
  if (vt === 'object' || vt === 'array') return JSON.stringify(v);
  return String(v);
}

function buildAssign(path: string, op: string, rawRhs: string): Omit<Instruction, 'id' | 'enabled'> {
  const base = {
    engine: 'structured' as const,
    fileScope: { mode: 'structured' } as const,
    kind: 'set' as const,
    path,
  };
  const hasWildcard = compilePath(path).some(t => t.kind === 'wildcard');
  if (op === '|=') {
    // 相对更新：RHS 以每个目标节点为上下文；值为普通字面量时退化为直接赋值（yq 同）
    const rhs = resolveRhs(rawRhs, true);
    if (rhs.type === 'value') return { ...base, value: valueToRaw(rhs.value, rhs.valueType), valueType: rhs.valueType };
    return { ...base, valueExpr: rhs.expr, selfExpr: true };
  }
  const rhs = resolveRhs(rawRhs, false);
  if (op === '=') {
    if (rhs.type === 'value') return { ...base, value: valueToRaw(rhs.value, rhs.valueType), valueType: rhs.valueType };
    return { ...base, valueExpr: rhs.expr };
  }
  // += -= *= /=：自身原值参与运算（数字运算 / 字符串拼接）
  const yqOp = op[0];
  if (rhs.type === 'value') {
    if (rhs.valueType === 'object' || rhs.valueType === 'array') {
      throw new Error(`yq 的 ${op} 不支持对象/数组右值（映射合并等复杂运算未实现），请用 = 整体赋值`);
    }
    if (hasWildcard) {
      return { ...base, valueExpr: `\${${SELF}} ${yqOp} ${renderRhsValue(rhs.value, rhs.valueType)}`, selfExpr: true };
    }
    const ref = path.startsWith('$') ? path : `$${path}`;
    return { ...base, valueExpr: `\${${ref}} ${yqOp} ${renderRhsValue(rhs.value, rhs.valueType)}` };
  }
  if (hasWildcard) {
    return { ...base, valueExpr: `\${${SELF}} ${yqOp} ${rhs.expr}`, selfExpr: true };
  }
  const ref = path.startsWith('$') ? path : `$${path}`;
  return { ...base, valueExpr: `\${${ref}} ${yqOp} ${rhs.expr}` };
}

/** yq []（splat）→ 内部 [*]；无前缀时补 $. */
function normalizePath(raw: string): string {
  const p = raw.replace(/\[\]/g, '[*]');
  return p.startsWith('.') || p.startsWith('$') ? p : `$.${p}`;
}

function parseStatement(
  line: string,
  idx: number,
  instructions: Instruction[],
  errors: string[],
  enabled: boolean,
  strict: boolean,
): void {
  const noPipe = line.replace(/\s*\|\s*$/, '');
  const fail = (msg: string) => errors.push(`第 ${idx + 1} 行无法解析（${msg}）：${line}`);
  // del(.a.b)
  const del = /^del\(\s*(\$?\.?[^\s)]+)\s*\)$/.exec(noPipe);
  if (del) {
    instructions.push({
      id: makeId(), enabled, engine: 'structured',
      fileScope: { mode: 'structured' }, kind: 'delete', path: normalizePath(del[1]),
      ...(strict ? { strict: true } : {}),
    });
    return;
  }
  // .a.b = / += / -= / *= / /= / |= value（LHS 允许 [ ] * 引号连字符等路径字符，如 .a[*].b）
  const assign = /^(\$?\.?[\w$.\[\]*"'-]+)\s*(\+=|-=|\*=|\/=|\|=|=)\s*(.+)$/.exec(noPipe);
  if (assign) {
    try {
      instructions.push({
        id: makeId(), enabled,
        ...buildAssign(normalizePath(assign[1]), assign[2], assign[3].trim()),
        ...(strict ? { strict: true } : {}),
      } as Instruction);
    } catch (e) {
      fail(`${(e as Error).message}`);
    }
    return;
  }
  fail('支持 .a.b = v / .a.b += v / .a.b |= expr / del(.a.b)，# 后为注释');
}

/** 解析 yq 子集文本（每行一条语句，# 注释、空行忽略；# (停用)/(严格) 标注行还原停用/严格指令）。 */
export function parseYqSubset(src: string): YqParseResult {
  const instructions: Instruction[] = [];
  const errors: string[] = [];
  src.split('\n').forEach((raw, idx) => {
    const line = raw.trim();
    if (!line) return;
    if (line[0] === '#') {
      const ann = parseAnnotation(line);
      if (!ann) return;
      const rest = stripTrailingComment(ann.rest).trim();
      if (!rest) return;
      parseStatement(rest, idx, instructions, errors, !ann.flags.includes('停用'), ann.flags.includes('严格'));
      return;
    }
    const stmt = stripTrailingComment(line);
    if (!stmt) return;
    parseStatement(stmt, idx, instructions, errors, true, false);
  });
  return { instructions, errors };
}

/* ───────────────────────── 生成端：指令 → yq 原生脚本 ───────────────────────── */

/** 内部路径 → yq 遍历文本：通配 → []、下标 → [n]、合法裸键 → .k、其余 → ."k" */
function internalPathToYq(raw: string): string {
  const tokens = compilePath(raw);
  let out = '';
  for (const t of tokens) {
    if (t.kind === 'wildcard') out += '[]';
    else if (t.kind === 'index') out += `[${t.value}]`;
    else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(t.value)) out += `.${t.value}`;
    else out += `.${JSON.stringify(t.value)}`;
  }
  return out;
}

/** 在未引号区域查找子串首次出现位置；无则 -1 */
function findUnquoted(s: string, needle: string): number {
  let quote: string | null = null;
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (s.startsWith(needle, i)) return i;
  }
  return -1;
}

/** 从 openIdx 的 ( 找配对 )（quote 感知）；无则 -1 */
function matchParen(s: string, openIdx: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 按顶层逗号切分参数（quote/括号感知） */
function splitArgs(s: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let buf = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      buf += c;
      if (c === '\\' && quote === '"') { buf += s[i + 1] ?? ''; i += 1; }
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; buf += c; continue; }
    if (c === '(') depth += 1;
    if (c === ')') depth -= 1;
    if (c === ',' && depth === 0) { args.push(buf.trim()); buf = ''; continue; }
    buf += c;
  }
  if (buf.trim()) args.push(buf.trim());
  return args;
}

/** concat(a, b, ...) → (a + b + ...)（yq 用 + 拼接；quote 感知，支持嵌套） */
function expandConcat(s: string): string {
  let out = s;
  for (let guard = 0; guard < 20; guard += 1) {
    const at = findUnquoted(out, 'concat(');
    if (at === -1) break;
    const close = matchParen(out, at + 6);
    if (close === -1) break;
    const args = splitArgs(out.slice(at + 7, close));
    out = `${out.slice(0, at)}(${args.join(' + ')})${out.slice(close + 1)}`;
  }
  return out;
}

/** 内部 valueExpr → yq 原生 RHS：${path} → yq 路径、${$this} → .、concat → + */
function revTranslateExpr(expr: string): string {
  let out = expandConcat(expr);
  out = out.replace(/\$\{([^}]*)\}/g, (_, p: string) => {
    const t = p.trim();
    if (!t || t === SELF) return '.';
    try {
      const yq = internalPathToYq(t);
      return yq || '.';
    } catch {
      return t;
    }
  });
  return out;
}

/**
 * 结构化表单指令 → yq 子集脚本。除执行条件/数组下标新增外均可无损往返：
 * 停用与严格策略以「# (停用) / # (严格) 语句」注解行保留并可在解析端还原；
 * 显式值类型与对象/数组以 yq 字面量表达；相对更新输出原生 |=。
 */
export function instructionsToYq(instructions: Instruction[]): YqGenResult {
  const lines: string[] = [];
  const lost: string[] = [];
  let nWhen = 0;
  let nType = 0;
  let nIdxInsert = 0;
  let nComplex = 0;
  let nBadPath = 0;
  for (const ins of instructions) {
    if (ins.engine !== 'structured' || ins.yqScript !== undefined) continue;
    const rawPath = String(ins.path ?? '').trim();
    if (!rawPath || /\s/.test(rawPath)) { nBadPath += 1; continue; }
    let yqPath: string;
    try {
      yqPath = internalPathToYq(rawPath);
    } catch {
      nBadPath += 1;
      continue;
    }
    if (!yqPath) { nBadPath += 1; continue; }
    // 0.2.19：停用与严格策略都以行首注解往返（yq 中是注释、安全跳过），解析端可还原
    const flags: string[] = [];
    if (!ins.enabled) flags.push('停用');
    if (ins.strict) flags.push('严格');
    const prefix = flags.length ? `# (${flags.join('、')}) ` : '';
    if (ins.when?.length) nWhen += 1;
    if (ins.kind === 'delete') {
      lines.push(`${prefix}del(${yqPath})`);
      continue;
    }
    // 数组下标 insert（按位置插入）转脚本后按覆盖语义，记入丢失
    if (ins.kind === 'insert' && /\[\d+\]$/.test(yqPath)) nIdxInsert += 1;
    const expr = String(ins.valueExpr ?? '').trim();
    if (expr) {
      if (/[\n\r]/.test(expr)) { nComplex += 1; continue; }
      // 无表达式记号的派生表达式按引号字符串落脚本（往返确定）
      if (!EXPR_TOKEN_RE.test(expr)) {
        lines.push(`${prefix}${yqPath} = ${JSON.stringify(expr)}`);
        continue;
      }
      lines.push(`${prefix}${yqPath} ${ins.selfExpr ? '|=' : '='} ${revTranslateExpr(expr)}`);
      continue;
    }
    const vt = ins.valueType;
    const raw = String(ins.value ?? '');
    if (vt === 'object' || vt === 'array') {
      // JSON 字面量（yq 同语法），往返无损
      let json: string;
      try {
        json = JSON.stringify(JSON.parse(raw));
      } catch {
        nType += 1;
        continue;
      }
      lines.push(`${prefix}${yqPath} = ${json}`);
      continue;
    }
    if (vt === 'number' || vt === 'boolean' || vt === 'null') {
      if (!plainToken(raw)) { nType += 1; continue; }
      lines.push(`${prefix}${yqPath} = ${raw}`);
      continue;
    }
    if (vt === 'string') {
      lines.push(`${prefix}${yqPath} = ${JSON.stringify(raw)}`);
      continue;
    }
    // 缺省（沿用旧值）：可安全裸写则裸写（解析端按字面量定类型，yq 语义）
    if (plainToken(raw)) {
      lines.push(`${prefix}${yqPath} = ${raw}`);
    } else {
      lines.push(`${prefix}${yqPath} = ${JSON.stringify(raw)}`);
    }
  }
  if (nWhen) lost.push(nWhen > 1 ? `执行条件（${nWhen} 条）` : '执行条件');
  if (nIdxInsert) lost.push(nIdxInsert > 1 ? `数组下标新增（按覆盖转换，${nIdxInsert} 条）` : '数组下标新增（按覆盖转换）');
  if (nType) lost.push(nType > 1 ? `无法用 yq 字面量表达的值（${nType} 条）` : '无法用 yq 字面量表达的值');
  if (nComplex) lost.push(nComplex > 1 ? `多行表达式（${nComplex} 条）` : '多行表达式');
  if (nBadPath) lost.push(nBadPath > 1 ? `路径为空或含空格的指令（${nBadPath} 条）` : '路径为空或含空格的指令');
  return { script: `${lines.join('\n')}${lines.length ? '\n' : ''}`, lost };
}
