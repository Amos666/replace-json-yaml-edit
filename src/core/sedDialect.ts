import type { Instruction } from './types.ts';

/* ───────────────────────── 解析端：sed 命令 → 文本指令 ─────────────────────────
 * 语义与直接运行 sed CLI 保持一致：一行一条命令、# 注释、s/查找/替换/flags、/模式/d。
 * 底层正则仍用 JS RegExp（查找段是 JS 正则源文本）。
 * 0.2.21：s 命令是「每行」语义 —— 无 g 时每行只替换首次命中（perLine），而非整文件首次。
 */

export type SedParseResult =
  | { ok: true; fields: Partial<Instruction> }
  | { ok: false; error: string };

export interface SedScriptResult {
  instructions: Instruction[];
  errors: string[];
}

const DELIMITERS = new Set(['/', '|', ',', '#', '~']);

/* 只按「未转义的分隔符」切段，其余字符（含 \sep、\.、\\ 等一切转义）原样保留。
 * 旧实现把 pattern 里的 \/ 还原成 /，会破坏 \/usr\/bin 这类本身就是合法 JS 正则的写法。 */
function findParts(src: string, sep: string): string[] {
  const parts: string[] = [];
  let buf = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      buf += ch + src[i + 1];
      i += 1;
    } else if (ch === sep) {
      parts.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  parts.push(buf);
  return parts;
}

/** sed 替换段 RHS → JS 替换串：\1→$1、\0→$&、\&→&、\n/\t、\\；裸 &→$&、裸 $→$$。
 * 单次扫描，避免 \\ 与后续转义被二次解释。 */
export function sedRhsToJs(rhs: string): string {
  let out = '';
  for (let i = 0; i < rhs.length; i += 1) {
    const ch = rhs[i];
    if (ch === '\\') {
      const next = rhs[i + 1];
      if (next === undefined) { out += '\\'; break; }
      if (next >= '1' && next <= '9') out += `$${next}`;
      else if (next === '0') out += '$&';
      else if (next === '&') out += '&';
      else if (next === 'n') out += '\n';
      else if (next === 't') out += '\t';
      else out += next;
      i += 1;
    } else if (ch === '&') {
      out += '$&';
    } else if (ch === '$') {
      out += '$$';
    } else {
      out += ch;
    }
  }
  return out;
}

/** JS 替换串 → sed 替换段 RHS（sedRhsToJs 的逆）：$1→\1、$&→&、$$→$、裸 &→\&、\→\\。 */
export function jsRhsToSed(rhs: string): string {
  let out = '';
  for (let i = 0; i < rhs.length; i += 1) {
    const ch = rhs[i];
    if (ch === '$') {
      const next = rhs[i + 1];
      if (next === '&') { out += '&'; i += 1; }
      else if (next !== undefined && next >= '1' && next <= '9') { out += `\\${next}`; i += 1; }
      else if (next === '$') { out += '$'; i += 1; }
      else out += '$';
    } else if (ch === '&') {
      out += '\\&';
    } else if (ch === '\\') {
      out += '\\\\';
    } else {
      out += ch;
    }
  }
  return out;
}

/** 把 sed 命令串按「;」拆成单命令：s 命令吞掉自身段内的 ;（如 s/a/b/g;d），其余命令到未转义的 ; 为止。
 * 仅行内拆分，跨行不拼（GNU sed 语义：一行可写多条用 ; 连接）。 */
function splitSedCommands(line: string): string[] {
  const cmds: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) { i += 1; continue; }
    const start = i;
    if (line[i] === 's' && DELIMITERS.has(line[i + 1] ?? '')) {
      const sep = line[i + 1];
      i += 2;
      // s<sep>查找<sep>替换<sep>标志：剩余还需吞 2 个分隔符（查找/替换段），标志段吞到 ; 或行尾
      let segs = 0;
      while (i < line.length && segs < 2) {
        const ch = line[i];
        if (ch === '\\') i += 2;
        else {
          if (ch === sep) segs += 1;
          i += 1;
        }
      }
      while (i < line.length && line[i] !== ';') i += 1;
    } else {
      // 其他命令（如 /pat/d）：到未转义的 ; 或行尾
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === ';') break;
        i += 1;
      }
    }
    cmds.push(line.slice(start, i).trim());
    i += 1; // 跳过 ;
  }
  return cmds.filter(c => c.length > 0);
}

function detectUnsupported(src: string): string | null {
  if (/\\[ULuElL]/.test(src)) return '不支持 sed 的 \\U / \\L / \\u / \\l 大小写转换，请改用 JS 替换串语义（$1、$&）。';
  if (/^\s*\d+\s*,\s*\d+\s*[dp]\s*$/.test(src)) return '行地址语法（1,10d）将在 P1 支持，当前请用表单模式。';
  return null;
}

function parseFlags(raw: string): { ok: true; flags: string } | { ok: false; error: string } {
  const seen = new Set<string>();
  for (const ch of raw) {
    if (ch === 'g' || ch === 'i' || ch === 'm') seen.add(ch);
    else if (ch === 'I') seen.add('i'); // sed 的 I = 忽略大小写
    else if (ch === 'M') seen.add('m'); // sed 的 M = 多行
    else return { ok: false, error: `未知 flag「${ch}」，仅支持 g / i(m) 组合；请改用表单输入` };
  }
  return { ok: true, flags: [...seen].join('') };
}

/** 单条 sed 命令 → 文本指令字段（engine 展开 / UI 校验共用） */
export function parseSed(raw: string): SedParseResult {
  const src = raw.trim();
  if (!src) return { ok: false, error: '表达式为空' };
  if (/;\s*\S/.test(src) && !(src[0] === 's' && DELIMITERS.has(src[1] ?? ''))) {
    return { ok: false, error: '不支持多命令「;」连接，请拆成多条指令。' };
  }

  const unsupported = detectUnsupported(src);
  if (unsupported) return { ok: false, error: unsupported };

  // A. 替换：s<sep>pattern<sep>replacement<sep>flags（pattern 里的 \sep 原样保留给 JS RegExp）
  if (src[0] === 's') {
    const sep = src[1];
    if (!sep || !DELIMITERS.has(sep)) {
      return { ok: false, error: `替换表达式的分隔符只支持 / | , # ~，收到「${sep ?? ''}」` };
    }
    const parts = findParts(src.slice(2), sep);
    if (parts.length < 2) return { ok: false, error: '替换表达式缺少替换段（应为 s/模式/替换/标志）' };
    const pattern = parts[0];
    const replacement = sedRhsToJs(parts[1]);
    const fr = parseFlags(parts[2] ?? '');

    if (!pattern) return { ok: false, error: '模式不能为空' };
    if (!fr.ok) return { ok: false, error: fr.error };
    try {
      new RegExp(pattern, fr.flags);
    } catch (e) {
      return { ok: false, error: `正则语法错误：${(e as Error).message}` };
    }
    return {
      ok: true,
      fields: { engine: 'text', textOp: 'replace', pattern, replacement, flags: fr.flags, perLine: true },
    };
  }

  // B. 删除行：<sep>pattern<sep>d
  const sep = src[0];
  if (DELIMITERS.has(sep)) {
    const parts = findParts(src.slice(1), sep);
    const pattern = parts[0];
    const command = parts[1] ?? '';
    if (command === 'd') {
      if (!pattern) return { ok: false, error: '删除行表达式的模式不能为空' };
      try {
        new RegExp(pattern, 'm');
      } catch (e) {
        return { ok: false, error: `正则语法错误：${(e as Error).message}` };
      }
      return { ok: true, fields: { engine: 'text', textOp: 'deleteLine', pattern, flags: '' } };
    }
    if (/^[pywhgGx]$/.test(command)) {
      return { ok: false, error: `不支持 sed 的 ${command} 命令 / hold space；仅支持 s/…/…/ 与 /pat/d` };
    }
    return { ok: false, error: `无法识别 sed 简写「${raw}」，仅支持 s/…/…/flags 与 /pat/d` };
  }

  return { ok: false, error: `无法识别 sed 简写「${raw}」，仅支持 s/…/…/flags 与 /pat/d` };
}

/** 整段 sed 脚本 → 多条文本指令。一行一条命令（; 亦可连接），# 开头为注释；
 * 解析失败的行记入 errors（带行号），其余命令照常产出。 */
export function parseSedScript(src: string): SedScriptResult {
  const instructions: Instruction[] = [];
  const errors: string[] = [];
  src.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    splitSedCommands(line).forEach((cmd, n) => {
      const r = parseSed(cmd);
      if (r.ok) {
        instructions.push({
          ...r.fields,
          id: `sed${idx + 1}-${n}`,
          enabled: true,
          fileScope: { mode: 'all' },
        } as Instruction);
      } else {
        errors.push(`第 ${idx + 1} 行：${r.error}`);
      }
    });
  });
  return { instructions, errors };
}

/* ───────────────────────── 生成端：指令 → sed 原生脚本 ───────────────────────── */

function makeId(): string {
  return `sed${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** pattern/replacement 中「未转义地」出现 sep 才算冲突（\sep 无碍） */
function containsUnescaped(src: string, sep: string): boolean {
  for (let i = 0; i < src.length; i += 1) {
    if (src[i] === '\\') { i += 1; continue; }
    if (src[i] === sep) return true;
  }
  return false;
}

/** 生成端把转义对（\x）原样保留、裸 sep 加 \、裸 \ 转成 \\ */
function escapeRhs(src: string, sep: string): string {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) { out += ch + src[i + 1]; i += 1; }
    else if (ch === '\\') out += '\\\\';
    else if (ch === sep) out += `\\${sep}`;
    else out += ch;
  }
  return out;
}

function pickSep(pattern: string, replacement: string): string {
  for (const sep of ['/', '|', ',', '#', '~']) {
    if (!containsUnescaped(pattern, sep) && !containsUnescaped(replacement, sep)) return sep;
  }
  return '/';
}

const JS_METACHARS = new Set(['.', '*', '+', '?', '(', ')', '[', ']', '{', '}', '|', '^', '$']);
const PUNCT_RE = /[!-/:-@[-`{-~]/; // ASCII 标点：\p 形式的转义视作字面量标点

/** 字面量转换判定：s 命令的查找段是纯文本（无正则语法/反向引用）且替换段无 $ 引用时，可无缝切回字面量模式。 */
export function sedToLiteral(fields: {
  pattern?: string;
  replacement?: string;
  flags?: string;
}): { find: string; replace: string; caseSensitive: boolean; firstOnly: boolean } | null {
  const pat = fields.pattern ?? '';
  const rep = fields.replacement ?? '';
  let find = '';
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i];
    if (ch === '\\') {
      const next = pat[i + 1];
      if (next === undefined || !PUNCT_RE.test(next)) return null; // \d \1 等正则特性
      find += next;
      i += 1;
    } else if (JS_METACHARS.has(ch)) {
      return null;
    } else {
      find += ch;
    }
  }
  let replace = '';
  for (let i = 0; i < rep.length; i += 1) {
    const ch = rep[i];
    if (ch === '$') {
      const next = rep[i + 1];
      if (next !== undefined && (next === '&' || (next >= '1' && next <= '9'))) return null; // $1 / $&
      replace += '$';
      if (next === '$') { replace += ''; i += 1; continue; } // $$ → $
      continue;
    }
    replace += ch;
  }
  const flags = fields.flags ?? '';
  return {
    find,
    replace,
    caseSensitive: !flags.includes('i'),
    firstOnly: !flags.includes('g'),
  };
}

export interface SedGenResult {
  script: string;
  /** 转换会丢失/降级的指令清单（供切换前确认框），如 ['2 条字面量指令'] */
  lost: string[];
}

/** 文本指令数组 → sed 原生脚本（字面量 → sed 的正向转换，语义无损：字面量串转义后仍是同一正则） */
export function instructionsToSed(instructions: Instruction[]): SedGenResult {
  const lines: string[] = [];
  const lost: string[] = [];
  for (const ins of instructions) {
    if (!ins.enabled) continue;
    if (ins.textOp === 'replace') {
      const sep = pickSep(ins.pattern ?? '', ins.replacement ?? '');
      const flags = ins.flags ?? '';
      lines.push(`s${sep}${ins.pattern ?? ''}${sep}${escapeRhs(jsRhsToSed(ins.replacement ?? ''), sep)}${sep}${flags}`);
    } else if (ins.textOp === 'deleteLine') {
      const sep = pickSep(ins.pattern ?? '', '');
      lines.push(`${sep}${ins.pattern ?? ''}${sep}d`);
    } else {
      lost.push(`指令 ${ins.id.slice(0, 6)}（不支持的操作）`);
    }
  }
  return { script: lines.join('\n'), lost: lost.length ? lost : [] };
}
