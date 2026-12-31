/**
 * §6 三层过滤管道 + §6.6 读取与一致性 + §5.3 安全跳过 + 扫描结果/树/diff 构建。
 *
 * 管道：
 *   第 1 层 目录/路径选择：workspace.findFiles 一次拉取（§6.5），glob + overrides 求范围集 S
 *   第 2 层 扩展名策略：candidateExtensions / matchScope（唯一真相 §5.4）
 *   第 3 层 树筛选条件：parseTreeFilter / matchTreeFilter 求命中集 H（只影响显示/批量，不改勾选态）
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import {
  applyPatches, candidateExtensions, effectiveFiles, extOf, isSelected,
  linePathMapOf, matchAnyGlob, matchScope, matchTreeFilter, pathToString, planFile,
} from '../core/index.ts';
import { structuredFormatOf } from '../core/extensionPolicy.ts';
import type { MinimalPatch, TreeFilter } from '../core/types.ts';
import { ht } from '../shared/i18n.ts';
import type { DiffLine, FileDiff, FlatItem, TreeNode } from '../shared/protocol.ts';
import { buildEquivalentGlob, searchIncludeGlob } from './state.ts';
import type { FileEntry, FileRecord, HostConfig, HostState, SkipItem, TextCacheEntry } from './types.ts';

export class ScanCancelledError extends Error {
  constructor() { super('扫描已取消'); }
}

export function readConfig(): HostConfig {
  const c = vscode.workspace.getConfiguration('batchReplace');
  return {
    maxMatches: c.get<number>('maxMatchesPerFile', 2000),
    maxFileSizeMB: c.get<number>('maxFileSizeMB', 5),
    maxFiles: Math.max(100, Math.min(20000, c.get<number>('maxFiles', 5000))),
    defaultExclude: c.get<string[]>('defaultExclude', [
      '**/node_modules/**', '**/dist/**', '**/out/**', '**/.*/**', '**/.*',
    ]),
    includeOnly: c.get<string[]>('includeOnly', []),
  };
}

/** 第 1 层：一次 findFiles（可配置上限），建 FileEntry[] 与 uri↔relPath 双向映射。 */
export async function refreshFileList(
  state: HostState,
  cfg: HostConfig,
  token?: vscode.CancellationToken,
): Promise<void> {
  // 用户设定的目录/glob 优先（第①步「先选文件」），其次按启用指令的 fileScope 收窄。
  // 两者都只是「拉哪些文件进树」的优化；真正的作用范围仍由 runScan 的 matchScope 逐文件裁决。
  const userInclude = (state.selection.baseInclude ?? [])
    .filter((g) => g && g !== '**/*')
    .map(normalizeIncludeGlob)
    .filter(Boolean);
  const scopeGlob = searchIncludeGlob(state.instructions);
  let include = '**/*';
  if (userInclude.length) {
    include = userInclude.length === 1 ? userInclude[0] : `{${userInclude.join(',')}}`;
  } else if (scopeGlob) {
    include = scopeGlob;
  }
  const excludeGlobs = [...cfg.defaultExclude, ...(state.selection.baseExclude ?? [])];
  const exclude = excludeGlobs.length ? `{${excludeGlobs.join(',')}}` : undefined;
  // 0.2.25 只显示规则：不能并进 include 括号展开（那是 OR，会放大范围），
  // 作为拉取后的第二道过滤，与排除规则同时生效。
  const includeOnly = (cfg.includeOnly ?? []).filter(Boolean);

  // 用户选了别的目录（可在工作区之外）→ RelativePattern 以该目录为根；
  // 否则默认以 VS Code 打开的工作区根目录扫描。
  const uris = state.scopeRoot
    ? await vscode.workspace.findFiles(
      new vscode.RelativePattern(state.scopeRoot, include), exclude, cfg.maxFiles, token,
    )
    : await vscode.workspace.findFiles(include, exclude, cfg.maxFiles, token);
  state.listTruncated = uris.length >= cfg.maxFiles;
  const folders = vscode.workspace.workspaceFolders ?? [];

  const entries: FileEntry[] = [];
  const uriToRel = new Map<string, string>();
  const relToUri = new Map<string, string>();
  for (const uri of uris) {
    // 扫描根优先（scopeRoot 可在工作区之外），其次回落到所属工作区文件夹。
    const scoped = isUnderRoot(uri.fsPath, state.scopeRoot);
    const folder = scoped ? undefined : vscode.workspace.getWorkspaceFolder(uri);
    if (!scoped && !folder) continue; // §6.6 / §9：既不在扫描根也不在工作区的文件不跟随
    const baseFs = scoped ? state.scopeRoot! : folder!.uri.fsPath;
    const rel = path.relative(baseFs, uri.fsPath).split(path.sep).join('/');
    const relPath = !scoped && folders.length > 1 ? `${folder!.name}/${rel}` : rel;
    const name = relPath.split('/').pop() ?? relPath;
    if (includeOnly.length && !matchAnyGlob(relPath, includeOnly)) continue;
    const uriStr = uri.toString();
    entries.push({ uri: uriStr, relPath, name, ext: extOf(name) });
    uriToRel.set(uriStr, relPath);
    relToUri.set(relPath, uriStr);
  }
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  state.entries = entries;
  state.allRelPaths = entries.map((e) => e.relPath);
  state.uriToRel = uriToRel;
  state.relToUri = relToUri;
}

/** 是否位于扫描根（绝对路径前缀判断；root 为空即 false）。 */
function isUnderRoot(fsPath: string, root?: string | null): boolean {
  if (!root) return false;
  return fsPath === root || fsPath.startsWith(root + path.sep);
}

/**
 * 用户输入的 include glob 归一化：
 * - `*.yml` / `*.env` 这类不含路径分隔符的模式补「任意深度」前缀，否则 findFiles
 *   只能命中根目录一层（0.1.x 反馈：「选 yml 不识别扫描」的常见根因）；
 * - 含 `/` 的模式按扫描根相对路径原样使用（`aaa/bbbb/xs*.yml`）。
 */
export function normalizeIncludeGlob(g: string): string {
  const t = (g ?? '').trim();
  if (!t) return '';
  if (t.startsWith('**/') || t.startsWith('/') || t.startsWith('./')) return t;
  if (t.includes('/')) return t;
  return `**/${t}`;
}

/** §6.6 hash：扫描时记录内容 hash，apply 前重读比对。 */
export function hashText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 符号链接 / 扫描根外：best-effort realpath 不跟随出界（远程/虚拟工作区退化为不疑罪）。
 */
async function insideRoot(uri: vscode.Uri, rootFsPath: string): Promise<boolean> {
  try {
    const real = await realpath(uri.fsPath);
    const root = await realpath(rootFsPath);
    return real === root || real.startsWith(root + path.sep);
  } catch {
    return true;
  }
}

/**
 * §6.6 读取一致性：已打开用 openTextDocument().getText()（含未保存），
 * 否则 workspace.fs.readFile + fatal UTF-8。§5.3 安全跳过：8KB NUL / 非 UTF-8 / 超限大小。
 * scopeRoot：用户自选的扫描根（可在工作区之外），在其下的文件允许读写。
 */
export async function readText(
  uriStr: string,
  cfg: HostConfig,
  scopeRoot?: string | null,
): Promise<{ text: string; hash: string; skip?: string }> {
  const uri = vscode.Uri.parse(uriStr);
  const scoped = isUnderRoot(uri.fsPath, scopeRoot);
  const folder = scoped ? undefined : vscode.workspace.getWorkspaceFolder(uri);
  if (!scoped && !folder) return { text: '', hash: '', skip: ht('工作区外文件已忽略') };
  const rootFsPath = scoped ? scopeRoot! : folder!.uri.fsPath;
  if (!(await insideRoot(uri, rootFsPath))) {
    return { text: '', hash: '', skip: ht('符号链接指向扫描根之外，已跳过') };
  }
  const maxBytes = Math.max(1, cfg.maxFileSizeMB) * 1024 * 1024;
  const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
  let text: string;
  let byteLen: number;
  if (open) {
    text = open.getText(); // 含未保存内容
    byteLen = new TextEncoder().encode(text).length;
  } else {
    // 读前先 stat：大文件直接跳过，避免 readFile 卡死在 GB 级文件上（§5.3）
    try {
      const st = await vscode.workspace.fs.stat(uri);
      if (st.size > maxBytes) {
        return { text: '', hash: '', skip: ht('文件超过大小上限，已跳过') };
      }
    } catch {
      // stat 失败不跳过，交给 readFile 的错误处理
    }
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(uri);
    } catch (e) {
      return { text: '', hash: '', skip: ht('读取失败：{msg}', { msg: (e as Error).message }) };
    }
    byteLen = bytes.length;
    if (byteLen > maxBytes) return { text: '', hash: '', skip: ht('文件超过大小上限，已跳过') };
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return { text: '', hash: '', skip: ht('非 UTF-8 文本已忽略') };
    }
  }
  if (byteLen > maxBytes) return { text: '', hash: '', skip: ht('文件超过大小上限，已跳过') };
  if (text.slice(0, 8192).includes('\u0000')) return { text: '', hash: '', skip: ht('二进制文件已忽略') };
  return { text, hash: hashText(text) };
}

/**
 * 第 3 层：命中集 H 的高亮区间。raw 为空时 UI 会把全部文件纳入 H（返回 [] 即可）。
 * 命中但无可高亮片段时用零宽标记，保证 UI 的 hitPathSet 把它算作命中。
 */
export function computeHitRanges(
  entry: { relPath: string; ext: string },
  filter: TreeFilter,
): Array<[number, number]> {
  if (!filter.raw.trim()) return [];
  if (!matchTreeFilter(entry.relPath, filter)) return [];
  const lower = entry.relPath.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const cond of filter.include) {
    const c = cond.toLowerCase();
    if (c.startsWith('ext:')) {
      if (entry.ext) {
        const idx = lower.lastIndexOf(`.${entry.ext}`);
        if (idx >= 0) ranges.push([idx, idx + entry.ext.length + 1]);
      }
    } else if (c.includes('*') || c.includes('?') || c.includes('/')) {
      const nameStart = lower.lastIndexOf('/') + 1;
      ranges.push([nameStart, entry.relPath.length]);
    } else {
      const idx = lower.indexOf(c);
      if (idx >= 0) ranges.push([idx, idx + c.length]);
    }
  }
  if (!ranges.length) return [[0, 0]];
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

export function buildFlat(state: HostState): FlatItem[] {
  return state.entries.map((e) => {
    const rec = state.records.get(e.uri);
    return {
      uri: e.uri,
      path: e.relPath,
      ext: e.ext,
      applicable: rec?.applicable ?? false,
      instructionCount: rec?.instructionCount ?? 0,
      changeCount: rec?.changeCount ?? 0,
      checked: isSelected(e.relPath, state.selection),
      hitRanges: rec?.hitRanges ?? [],
    };
  });
}

interface DirBucket {
  node: TreeNode;
  dirs: Map<string, DirBucket>;
}

/** flat 的 hitRanges 以完整相对路径为坐标系；树文件行只显示 basename，需裁剪到 basename。 */
function toBasenameRanges(
  relPath: string,
  name: string,
  ranges: Array<[number, number]>,
): Array<[number, number]> {
  const offset = relPath.length - name.length;
  const out: Array<[number, number]> = [];
  for (const [s, e] of ranges) {
    const ns = Math.max(0, s - offset);
    const ne = Math.min(name.length, e - offset);
    if (ne > ns) out.push([ns, ne]);
  }
  return out;
}

/** 由 flat 反建目录树（相对路径分段），目录 checked 自底向上三态汇总。 */
export function buildTree(state: HostState): TreeNode[] {
  const root: DirBucket = {
    node: {
      path: '', name: '', kind: 'dir', checked: false, applicable: true,
      changeCount: 0, ext: '', children: [],
    },
    dirs: new Map(),
  };
  const bucketByNode = new Map<TreeNode, DirBucket>();

  const ensureDir = (parent: DirBucket, seg: string, fullPath: string): DirBucket => {
    let bucket = parent.dirs.get(seg);
    if (!bucket) {
      const node: TreeNode = {
        path: fullPath, name: seg, kind: 'dir', checked: false, applicable: true,
        changeCount: 0, ext: '', children: [],
      };
      bucket = { node, dirs: new Map() };
      parent.dirs.set(seg, bucket);
      parent.node.children!.push(node);
      bucketByNode.set(node, bucket);
    }
    return bucket;
  };

  for (const f of state.flat) {
    const parts = f.path.split('/');
    let bucket = root;
    let acc = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      bucket = ensureDir(bucket, parts[i], acc);
    }
    const name = parts[parts.length - 1];
    const rec = state.records.get(f.uri);
    // reason 供 UI「灰显/跳过说明」分组（§8.2）：解析失败独立分组、仅结构化跳过标注。
    let reason: string | undefined;
    if (!f.applicable) {
      reason = ht('当前指令不适用此类型（.{ext}）', { ext: f.ext || ht('无扩展名') });
    } else if (rec?.parseErrors.length) {
      reason = ht('{what}：{errs}', {
        what: rec.changeCount > 0 ? ht('仅结构化跳过') : ht('解析失败'),
        errs: rec.parseErrors.join('；'),
      });
    } else if (rec?.skippedReason) {
      reason = rec.skippedReason;
    }
    bucket.node.children!.push({
      path: f.path,
      name,
      kind: 'file',
      checked: f.checked,
      applicable: f.applicable,
      changeCount: f.changeCount,
      ext: f.ext,
      hitRanges: toBasenameRanges(f.path, name, f.hitRanges ?? []),
      ...(reason ? { reason } : {}),
    });
  }

  const finalize = (b: DirBucket): boolean | 'mixed' => {
    const children = b.node.children!;
    children.sort((a, b2) => {
      if (a.kind !== b2.kind) return a.kind === 'dir' ? -1 : 1;
      return a.path < b2.path ? -1 : a.path > b2.path ? 1 : 0;
    });
    let anyChecked = false;
    let allChecked = true;
    for (const c of children) {
      let cs: boolean | 'mixed';
      if (c.kind === 'dir') {
        const sub = bucketByNode.get(c)!;
        cs = finalize(sub);
        c.checked = cs;
      } else {
        cs = c.checked;
      }
      if (cs === true || cs === 'mixed') anyChecked = true;
      if (cs !== true) allChecked = false;
    }
    const value: boolean | 'mixed' = allChecked && anyChecked ? true : anyChecked ? 'mixed' : false;
    b.node.checked = value;
    return value;
  };
  finalize(root);
  return root.node.children!;
}

/**
 * 侧栏显示优化：目录下只有一个子目录（无文件兄弟）时，把目录链合并为一行
 * （如 aaa/bbbb），不再逐级展开树桩目录。path 取末级真实目录路径，
 * 勾选 / 设为根目录 / 复制路径等交互不受影响。
 */
export function mergeSingleDirChains(nodes: TreeNode[]): TreeNode[] {
  return nodes.map((n) => {
    if (n.kind !== 'dir') return n;
    let leaf = n;
    while (leaf.children?.length === 1 && leaf.children[0].kind === 'dir') {
      leaf = leaf.children[0];
    }
    if (leaf === n) return n;
    return { ...leaf, name: `${n.name}/${leaf.name}` };
  });
}

/**
 * 行级 diff（git 风格最小化）：公共行保留为 context，只把真正变化的行标为
 * remove/add。整体先裁剪公共前缀/后缀；变化区若较大，先用「唯一公共行锚点」
 * （patience diff）切分，块间再用 LCS 动态规划对齐 —— 大段改动也能逐行对照，
 * 而不是整段标红标绿。
 */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  type Op = { k: 'ctx' | 'del' | 'add'; b?: number; a?: number };
  const ops: Op[] = [];
  const DP_CELLS_LIMIT = 2_000_000; // LCS DP 内存上限（Uint32Array ≈ 8MB）

  // [bs,be) × [as,ae) 区域内：唯一公共行锚点（两侧都只出现一次的相同行），
  // 按 before 顺序取最长递增子序列作为对齐锚，锚间递归。
  const uniqueAnchors = (bs: number, be: number, as: number, ae: number): Array<[number, number]> => {
    const bCount = new Map<string, number>();
    for (let i = bs; i < be; i += 1) bCount.set(before[i], (bCount.get(before[i]) ?? 0) + 1);
    const aCount = new Map<string, number>();
    const aFirst = new Map<string, number>();
    for (let j = as; j < ae; j += 1) {
      aCount.set(after[j], (aCount.get(after[j]) ?? 0) + 1);
    }
    for (let j = ae - 1; j >= as; j -= 1) {
      if ((aCount.get(after[j]) ?? 0) === 1) aFirst.set(after[j], j);
    }
    const pairs: Array<[number, number]> = [];
    for (let i = bs; i < be; i += 1) {
      const line = before[i];
      if ((bCount.get(line) ?? 0) !== 1) continue;
      const aj = aFirst.get(line);
      if (aj !== undefined) pairs.push([i, aj]);
    }
    // patience LIS：按 b 序遍历，维护 a 严格递增的堆顶，回溯出锚点链
    const tops: number[] = [];
    const topPair: number[] = [];
    const prev = new Array<number>(pairs.length).fill(-1);
    for (let p = 0; p < pairs.length; p += 1) {
      const ai = pairs[p][1];
      let lo = 0;
      let hi = tops.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (tops[mid] < ai) lo = mid + 1; else hi = mid; }
      if (lo === tops.length) { tops.push(ai); topPair.push(p); } else { tops[lo] = ai; topPair[lo] = p; }
      prev[p] = lo > 0 ? topPair[lo - 1] : -1;
    }
    const out: Array<[number, number]> = [];
    let cur = tops.length ? topPair[tops.length - 1] : -1;
    while (cur !== -1) { out.push(pairs[cur]); cur = prev[cur]; }
    return out.reverse();
  };

  // 小区域直接 LCS DP（回溯时优先删后加，remove 成组出现在 add 之前）
  const dpRegion = (bs: number, be: number, as: number, ae: number): void => {
    const n = be - bs;
    const m = ae - as;
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i -= 1) {
      const rowBase = i * w;
      const nextBase = rowBase + w;
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[rowBase + j] = before[bs + i] === after[as + j]
          ? dp[nextBase + j + 1] + 1
          : Math.max(dp[nextBase + j], dp[rowBase + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (before[bs + i] === after[as + j]) { ops.push({ k: 'ctx', b: bs + i, a: as + j }); i += 1; j += 1; } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) { ops.push({ k: 'del', b: bs + i }); i += 1; } else { ops.push({ k: 'add', a: as + j }); j += 1; }
    }
    for (; i < n; i += 1) ops.push({ k: 'del', b: bs + i });
    for (; j < m; j += 1) ops.push({ k: 'add', a: as + j });
  };

  const region = (bs: number, be: number, as: number, ae: number, depth: number): void => {
    while (bs < be && as < ae && before[bs] === after[as]) { ops.push({ k: 'ctx', b: bs, a: as }); bs += 1; as += 1; }
    const suffix: Array<[number, number]> = [];
    let eb = be;
    let ea = ae;
    while (eb > bs && ea > as && before[eb - 1] === after[ea - 1]) { eb -= 1; ea -= 1; suffix.push([eb, ea]); }
    const n = eb - bs;
    const m = ea - as;
    if (n === 0 && m === 0) {
      // 区域完全对齐
    } else if (n * m <= DP_CELLS_LIMIT) {
      dpRegion(bs, eb, as, ea);
    } else if (depth < 40) {
      const anchors = uniqueAnchors(bs, eb, as, ea);
      if (anchors.length) {
        let pb = bs;
        let pa = as;
        for (const [bi, ai] of anchors) {
          region(pb, bi, pa, ai, depth + 1);
          ops.push({ k: 'ctx', b: bi, a: ai });
          pb = bi + 1;
          pa = ai + 1;
        }
        region(pb, eb, pa, ea, depth + 1);
      } else {
        for (let i = bs; i < eb; i += 1) ops.push({ k: 'del', b: i });
        for (let j = as; j < ea; j += 1) ops.push({ k: 'add', a: j });
      }
    } else {
      for (let i = bs; i < eb; i += 1) ops.push({ k: 'del', b: i });
      for (let j = as; j < ea; j += 1) ops.push({ k: 'add', a: j });
    }
    for (let x = suffix.length - 1; x >= 0; x -= 1) ops.push({ k: 'ctx', b: suffix[x][0], a: suffix[x][1] });
  };

  region(0, before.length, 0, after.length, 0);
  return ops.map((op) => op.k === 'ctx'
    ? { kind: 'context' as const, text: before[op.b!], oldNo: op.b! + 1, newNo: op.a! + 1 }
    : op.k === 'del'
      ? { kind: 'remove' as const, text: before[op.b!], oldNo: op.b! + 1 }
      : { kind: 'add' as const, text: after[op.a!], newNo: op.a! + 1 });
}

export function makeFileDiff(rec: FileRecord, text: string): FileDiff {
  const before = text.split('\n');
  const afterText = applyPatches(text, rec.patches);
  const after = afterText.split('\n');
  return {
    uri: rec.uri, path: rec.relPath,
    lines: annotateKeyPaths(
      annotateDiffLines(diffLines(before, after), text, rec.patches),
      text, afterText, rec.relPath,
    ),
    ...(rec.parseErrors.length || rec.conflictIds.length ? { failed: true } : {}),
  };
}

/**
 * 0.2.18 反馈：未修改的行（上下文行）也要有 key 路径，否则悬停无提示、双击无法复制。
 * 结构化文件用节点清单把每一行映射到所在 key 的路径；已带补丁标注的行
 * （路径 + 写入新值）优先保留。文本/sed 文件不标注。
 */
function annotateKeyPaths(
  lines: DiffLine[], beforeText: string, afterText: string, fileName: string,
): DiffLine[] {
  const fmt = structuredFormatOf(fileName);
  if (!fmt) return lines;
  const beforeMap = linePathMapOf(beforeText, fmt);
  const afterMap = linePathMapOf(afterText, fmt);
  if (!beforeMap.size && !afterMap.size) return lines;
  return lines.map((l) => {
    if (l.path) return l;
    if (l.kind === 'add') {
      const p = l.newNo != null ? afterMap.get(l.newNo) : undefined;
      return p ? { ...l, path: p } : l;
    }
    const p = l.oldNo != null ? beforeMap.get(l.oldNo) : undefined;
    return p ? { ...l, path: p } : l;
  });
}

/**
 * 把结构化补丁映射到 diff 行：命中行的 path（$.a.b）与写入的新值，
 * 供预览悬停提示与双击复制 key 路径。文本补丁没有节点路径，不标注。
 */
function annotateDiffLines(lines: DiffLine[], text: string, patches: MinimalPatch[]): DiffLine[] {
  const segPatches = patches.filter((p) => p.match.segs?.length);
  if (!segPatches.length) return lines;
  const removeAt = new Map<number, { path: string; value?: string }>();
  const addAt = new Map<number, { path: string; value?: string }>();
  const byStart = [...segPatches].sort((a, b) => a.start - b.start);
  let delta = 0; // 之前的补丁造成的行数偏移
  for (const p of byStart) {
    const beforeLine = text.slice(0, p.start).split('\n').length;
    const afterLine = beforeLine + delta;
    const oldLines = p.end > p.start ? text.slice(p.start, p.end).split('\n').length : 0;
    const newLines = p.newText ? p.newText.split('\n').length : 0;
    const path = pathToString(p.match.segs!);
    // 值取序列化片段去掉首尾空白/换行（YAML 块值会带缩进与换行）
    const value = p.newText.trim();
    for (let i = 0; i < Math.max(oldLines, 1); i += 1) {
      const no = beforeLine + i;
      if (!removeAt.has(no)) removeAt.set(no, { path, value });
    }
    if (newLines) {
      for (let i = 0; i < newLines; i += 1) {
        const no = afterLine + i;
        if (!addAt.has(no)) addAt.set(no, { path, value });
      }
    }
    delta += newLines - oldLines;
  }
  return lines.map((l) => {
    if (l.kind === 'remove' && l.oldNo != null && removeAt.has(l.oldNo)) {
      return { ...l, ...removeAt.get(l.oldNo)! };
    }
    if (l.kind === 'add' && l.newNo != null && addAt.has(l.newNo)) {
      return { ...l, ...addAt.get(l.newNo)! };
    }
    return l;
  });
}

/** 轻量：仅筛选条件变化 → 重算命中高亮并重建树/扁平，不重新读盘、不重新 findFiles。 */
export function recomputeFilter(state: HostState): void {
  for (const rec of state.records.values()) {
    rec.hitRanges = computeHitRanges(rec, state.filter);
  }
  state.flat = buildFlat(state);
  state.tree = buildTree(state);
}

/**
 * 完整扫描：按 fileScope 挑选适用指令（§5.4 唯一真相）→ planFile → detectConflicts 语义
 * （planFile 内部已裁决重叠，整文件标红不部分应用）→ 计数 / 树 / 扁平 / diff / 报告素材。
 * 文本缓存复用，apply 前仍由 applyChanges 重读做 hash 二次校验。
 */
export async function runScan(
  state: HostState,
  cfg: HostConfig,
  cache: Map<string, TextCacheEntry>,
  cancelled: () => boolean,
  progress?: (scanned: number, total: number) => void,
): Promise<void> {
  // 第①步「先选文件」时用户还没写指令：此时所有文件都应可选，
  // 且 applicableFor.length===0 → 循环内完全不读盘，只产出文件树。
  const hasEnabled = state.instructions.some((i) => i.enabled);
  const cand = hasEnabled ? candidateExtensions(state.instructions) : 'all';
  const candSet = cand === 'all' ? null : cand;
  state.candidateExtensions = cand === 'all' ? 'all' : [...cand].sort();

  // 兼容以完整 URI 记录 overrides 的表达式集（附录 A 示例），统一换算到相对路径空间。
  for (const [uriStr, rel] of state.uriToRel) {
    if (state.selection.overrides.add.delete(uriStr)) state.selection.overrides.add.add(rel);
    if (state.selection.overrides.remove.delete(uriStr)) state.selection.overrides.remove.add(rel);
  }

  const selectedRel = new Set(effectiveFiles(state.allRelPaths, state.selection));
  const records = new Map<string, FileRecord>();
  const diffs: FileDiff[] = [];
  const skipped: SkipItem[] = [];
  const conflicts = state.scanConflicts;
  conflicts.length = 0;

  let changes = 0;
  let filesWithChanges = 0;
  let warnings = 0;
  let parseErrors = 0;
  let conflictFiles = 0;
  let scanned = 0;
  const total = state.entries.length;
  const opts = {
    maxMatches: cfg.maxMatches,
    maxBytes: Math.max(1, cfg.maxFileSizeMB) * 1024 * 1024,
  };

  for (const entry of state.entries) {
    if (cancelled()) throw new ScanCancelledError();
    const applicableFor = state.instructions.filter(
      (i) => i.enabled && matchScope({ path: entry.relPath, name: entry.name }, i.fileScope),
    );
    const applicable = cand === 'all' || (candSet?.has(entry.ext) ?? false) || applicableFor.length > 0;
    const checked = selectedRel.has(entry.relPath);
    const rec: FileRecord = {
      uri: entry.uri,
      relPath: entry.relPath,
      name: entry.name,
      ext: entry.ext,
      applicable,
      instructionCount: applicableFor.length,
      changeCount: 0,
      checked,
      hitRanges: computeHitRanges(entry, state.filter),
      hash: '',
      patches: [],
      parseErrors: [],
      conflictIds: [],
      scanned: false,
      ...(applicable ? {} : { reason: ht('当前指令不适用此类型（.{ext}）', { ext: entry.ext || ht('无扩展名') }) }),
    };

    if (checked && applicable && applicableFor.length > 0) {
      scanned += 1;
      let cached = cache.get(entry.uri);
      if (!cached) {
        const r = await readText(entry.uri, cfg, state.scopeRoot);
        if (r.skip) {
          rec.skippedReason = r.skip;
          skipped.push({ uri: entry.uri, reason: r.skip });
          records.set(entry.uri, rec);
          continue;
        }
        cached = { text: r.text, hash: r.hash };
        cache.set(entry.uri, cached);
      }
      rec.hash = cached.hash;
      rec.scanned = true;

      const plan = planFile(cached.text, entry.uri, applicableFor, opts);
      rec.patches = plan.patches;
      rec.parseErrors = plan.parseErrors ?? [];
      rec.changeCount = plan.patches.length;
      if (rec.changeCount >= cfg.maxMatches) warnings += 1;
      for (const p of plan.patches) if (p.match.risky) warnings += 1;

      // planFile 对重叠补丁已整文件标红（清空 patches 并写入冲突消息），不部分应用。
      const conflict = rec.parseErrors.some((m) => m.includes(ht('补丁区间重叠冲突')));
      if (conflict) {
        conflictFiles += 1;
        rec.conflictIds = applicableFor.map((i) => i.id);
        conflicts.push({ uri: entry.uri, instructionIds: rec.conflictIds });
      } else if (rec.parseErrors.length) {
        parseErrors += 1;
        if (rec.changeCount === 0) {
          // 结构化解析失败且文本指令未产出 → 整文件跳过进报告
          skipped.push({ uri: entry.uri, reason: ht('解析失败：{errs}', { errs: rec.parseErrors.join('；') }) });
        }
      }
      changes += rec.changeCount;
      if (rec.changeCount > 0) {
        filesWithChanges += 1;
        diffs.push(makeFileDiff(rec, cached.text));
      }
    }

    records.set(entry.uri, rec);
    if (progress && scanned % 10 === 0) progress(scanned, total);
  }

  state.records = records;
  state.diffs = diffs;
  state.scanSkipped = skipped;
  state.counts = {
    changes,
    files: filesWithChanges,
    warnings,
    parseErrors,
    conflicts: conflictFiles,
    scanned,
    total,
  };
  state.flat = buildFlat(state);
  state.tree = buildTree(state);
  state.equivalentGlob = buildEquivalentGlob(state);
}
