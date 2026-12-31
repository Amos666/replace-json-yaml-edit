import type { TreeFilter } from './types.ts';
import { extOf, globMatch } from './extensionPolicy.ts';

/** §6.3 空格分隔 AND；!x / -x 为排除；非法字符转义为字面量，不抛异常 */
export function parseTreeFilter(raw: string, view: 'tree' | 'flat' = 'tree'): TreeFilter {
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  const include: string[] = [];
  const exclude: string[] = [];
  for (const token of tokens) {
    if (token.startsWith('!') || token.startsWith('-')) exclude.push(token.slice(1));
    else include.push(token);
  }
  return { raw, include, exclude, view };
}

/**
 * 同义扩展名（筛选是「大概范围」，不应因 .yaml/.yml、.json/.jsonc 之差漏文件）。
 * 反馈 bug2：选 YAML 格式后 .yml 文件用 `*.yaml` 筛不出来。
 */
const EXT_ALIAS: Record<string, string[]> = {
  yaml: ['yaml', 'yml'],
  yml: ['yaml', 'yml'],
  json: ['json', 'jsonc'],
  jsonc: ['json', 'jsonc'],
};

/** glob 条件的候选写法：原样 + 同义扩展名 + 任意深度前缀 + 仅文件名匹配。 */
function globCandidates(condition: string): string[] {
  const out = new Set<string>([condition]);
  const alias = EXT_ALIAS[condition];
  if (alias) for (const a of alias) out.add(`*.${a}`);
  // `*.yml` ↔ `*.yaml` 这类带前缀的写法也要互认
  for (const key of Object.keys(EXT_ALIAS)) {
    if (condition === `*.${key}`) for (const a of EXT_ALIAS[key]) out.add(`*.${a}`);
  }
  const withDepth = [...out].map((g) => `**/${g}`);
  return [...out, ...withDepth];
}

function matchesCondition(relPath: string, name: string, condition: string): boolean {
  const c = condition.toLowerCase();
  if (c.startsWith('ext:')) {
    const raw = c.slice(4).split(',').map(s => s.trim()).filter(Boolean);
    const exts = new Set<string>();
    for (const e of raw) {
      exts.add(e.replace(/^\*?\.?/, ''));
      for (const a of EXT_ALIAS[e.replace(/^\*?\.?/, '')] ?? []) exts.add(a);
    }
    return exts.has(extOf(name));
  }
  if (c.includes('*') || c.includes('?') || c.includes('/')) {
    return globCandidates(c).some(
      g => globMatch(relPath, g) || globMatch(name, g),
    );
  }
  return relPath.includes(c);
}

/** 对全部目录的相对路径求值；过滤不改变已勾选态 */
export function matchTreeFilter(fileRelPath: string, f: TreeFilter): boolean {
  const path = fileRelPath.toLowerCase();
  const name = path.split('/').pop() ?? path;
  for (const e of f.exclude) {
    if (matchesCondition(path, name, e)) return false;
  }
  for (const c of f.include) {
    if (!matchesCondition(path, name, c)) return false;
  }
  return true;
}

/**
 * 只显示规则的严格 glob 匹配：原样 + 任意深度前缀（自动补任意层级目录前缀），
 * 不做同义扩展名互认。0.2.27 反馈：只加 `*.yaml` 时 `.yml` 也被筛进来了——白名单是
 * 精确声明，想同看两种后缀应各加一条规则（规则间是「或」）；筛选框（模糊搜索语义）仍走 matchesCondition。
 */
function matchesGlobStrict(relPath: string, name: string, condition: string): boolean {
  const c = condition.toLowerCase();
  if (c.startsWith('ext:')) {
    const exts = new Set<string>(
      c.slice(4).split(',').map(s => s.trim().replace(/^\*?\.?/, '')).filter(Boolean),
    );
    return exts.has(extOf(name));
  }
  if (c.includes('*') || c.includes('?') || c.includes('/')) {
    const g = [c, `**/${c}`];
    return g.some(p => globMatch(relPath, p) || globMatch(name, p));
  }
  return relPath.includes(c);
}

/**
 * 0.2.25 只显示规则：OR 语义 —— 任一模式命中即保留（与筛选框的 AND-includes 相反）。
 * 0.2.27 起为严格匹配（`*.yaml` 只命中 .yaml），不再复用 matchesCondition 的同义互认。
 */
export function matchAnyGlob(relPath: string, patterns: readonly string[]): boolean {
  const path = relPath.toLowerCase();
  const name = path.split('/').pop() ?? path;
  return patterns.some((p) => matchesGlobStrict(path, name, p));
}

/** §6.3 可读回显：「conf ∧ *.yaml ∧ ¬legacy」 */
export function describeTreeFilter(f: TreeFilter): string {
  return [...f.include, ...f.exclude.map(c => `¬${c}`)].join(' ∧ ');
}
