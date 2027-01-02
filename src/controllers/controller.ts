/**
 * 宿主层总控：WebviewPanel 生命周期、§8.2 状态机、onDidReceiveMessage 全消息分发、
 * 懒加载扫描（首屏不扫描）、轻量重算、扫描取消、命令（附录 B）。
 *
 * 0.2.5 起写回走 workspace.fs.writeFile 字节写入（apply.ts），不打开编辑器标签；
 * 撤销依赖原文快照「一键回退」，不依赖编辑器 undo 栈。
 * 协议约定：selectAllMatches / sequentialReview 以 { type:'command', command } 转发给面板，
 * UI 端会忽略未知 type；宿主侧同时真正执行并回写 tree/review，保证功能可用。
 */

import * as vscode from 'vscode';
import * as path from 'node:path';
import {
  applyBatch, clearOverrides, effectiveFiles, extOf, matchTreeFilter, parseTreeFilter, pathToString,
  resetToGlob, reviewQueue, reviewStep, setSelected,
} from '../core/index.ts';
import type { FileScope, Instruction } from '../core/types.ts';
import type {
  BatchOp, FlatItem, HostToWebview, ReviewAction, ReviewPayload, TemplateInfo, TreeNode, WebviewToHost,
} from '../shared/protocol.ts';
import { applyChanges, restoreSnapshot } from './apply.ts';
import type { SnapshotEntry } from './apply.ts';
import { exportExpressionSet, importExpressionSet } from './expressionSet.ts';
import { buildHtml, createPanel } from './html.ts';
import { buildReport, exportReport, showReport } from './report.ts';
import {
  mergeSingleDirChains, readConfig, recomputeFilter, refreshFileList, runScan, ScanCancelledError,
} from './scan.ts';
import { collectPreviewNodes, linePathsOf } from '../core/nodePaths.ts';
import {
  applyExpressionSet, buildEquivalentGlob, createInitialState, finalizeExportSet, normalizeTemplates, toInitPayload, toTreePayload,
} from './state.ts';
import { DISPLAY_NAME } from './types.ts';
import type { ExpressionSetV3, HostState, TextCacheEntry } from './types.ts';
import type { SelectionState } from '../core/types.ts';
import {
  LOCALE_KEY, ht, normalizePref, resolveLocale, setHostLocale, setLocalePref,
} from '../shared/i18n.ts';
import type { LocalePref } from '../shared/i18n.ts';

let insSeq = 0;
function genInsId(): string {
  insSeq += 1;
  return `cmd${Date.now().toString(36)}${insSeq.toString(36)}`;
}

/** 0.2.13：侧栏根目录下拉的候选清单（当前根 / 工作区根 / 最近使用）。 */
export interface SidebarRootEntry {
  path: string;
  label: string;
  desc: string;
}
export interface SidebarRoots {
  current: SidebarRootEntry | null;
  workspace: SidebarRootEntry | null;
  recents: Array<{ path: string; label: string; ts: number }>;
}

const RECENT_ROOTS_KEY = 'structedit.recentRoots';
const RECENT_ROOTS_MAX = 8;
/** 0.2.24 指令模板：宿主持久化（globalState），webview 编辑后整表回写。 */
const TEMPLATES_KEY = 'structedit.instructionTemplates';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface ScanOptions {
  refreshFiles: boolean;
  clearCache: boolean;
  sendInit: boolean;
  /** 0.2.30：本次 init 的过滤条件来自刚导入的表达式集，面板本地条件应让位（防止 setFilter 覆盖回去）。 */
  initFilterReset?: boolean;
}

interface WebviewClient {
  webview: vscode.Webview;
  ready: boolean;
  queue: Array<() => void>;
  disposables: vscode.Disposable[];
}

export class PanelController {
  private readonly context: vscode.ExtensionContext;
  private readonly extensionUri: vscode.Uri;
  private readonly state: HostState = createInitialState();
  private readonly textCache = new Map<string, TextCacheEntry>();
  /** 上次应用的原文快照，供「一键回退」整体还原（每次应用覆盖，回退后清空）。 */
  private lastSnapshot: SnapshotEntry[] = [];

  private panel: vscode.WebviewPanel | undefined;
  private readonly clients = new Set<WebviewClient>();
  private scanTimer: ReturnType<typeof setTimeout> | undefined;
  private filterTimer: ReturnType<typeof setTimeout> | undefined;
  private scanGeneration = 0;
  private scanCts: vscode.CancellationTokenSource | undefined;
  /** 首屏懒加载：用户首次设定过滤/范围后自动扫描一次，代替已删除的「扫描文件」按钮。 */
  private autoScanDone = false;
  private autoScanTimer: ReturnType<typeof setTimeout> | undefined;
  /** 0.2.7 U0：侧栏 TreeView 的刷新回调（由扩展入口注入；薄壳，非后端能力）。 */
  private treeRefresh: (() => void) | undefined;
  /** 0.2.12：侧栏 WebviewView 可见性查询（由 SidebarViewProvider 注入，用于双视图联动）。 */
  private sidebarVisibleFn: (() => boolean) | undefined;
  /** 0.2.12：由侧栏隐藏触发的面板关闭置位，避免 onDidDispose 再反向关侧栏造成循环。 */
  private suppressSidebarClose = false;
  /** 0.2.18 i18n：用户语言偏好（'auto'|'zh'|'en'），持久化于 globalState。 */
  private localePref: LocalePref = 'auto';

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    // 0.2.18 i18n：'auto' 偏好按 VS Code 环境语言解析；用户可在设置浮层手动切换。
    this.localePref = normalizePref(context.globalState.get<unknown>(LOCALE_KEY));
    setLocalePref(this.localePref);
    setHostLocale(resolveLocale(this.localePref, vscode.env.language));
  }

  /** 0.2.18 i18n：设置浮层切换语言 → 持久化偏好并重发 init / 侧栏刷新。 */
  private async onSetLocale(locale: LocalePref): Promise<void> {
    this.localePref = normalizePref(locale);
    await this.context.globalState.update(LOCALE_KEY, this.localePref);
    setLocalePref(this.localePref);
    setHostLocale(resolveLocale(this.localePref, vscode.env.language));
    this.post({ type: 'init', payload: toInitPayload(this.state, this.readTemplates()) });
    await this.sidebarRefresh();
  }

  /** 0.2.18 i18n：宿主文案翻译（等价模块级 ht，便于 this.ht(...) 调用）。 */
  private ht(s: string, params?: Record<string, string | number>): string { return ht(s, params); }

  /* ── 消息发送 / 错误 ─────────────────────────────────────── */

  /** 广播给所有已就绪的 Webview；未就绪的客户端在 ready 时统一发 init。 */
  private post(msg: HostToWebview): number {
    let delivered = 0;
    for (const client of this.clients) {
      if (!client.ready) continue;
      void client.webview.postMessage(msg);
      delivered += 1;
    }
    return delivered;
  }

  private postTo(client: WebviewClient, msg: HostToWebview): void {
    void client.webview.postMessage(msg);
  }

  /** 命令/消息统一错误出口：不静默吞掉，回发 {type:'error'}。 */
  postError(e: unknown): void {
    const err = e instanceof Error ? e : new Error(String(e));
    const delivered = this.post({
      type: 'error',
      payload: { message: err.message, detail: err.stack },
    });
    if (!delivered) {
      void vscode.window.showErrorMessage(ht('{name}：{msg}', { name: DISPLAY_NAME, msg: err.message }));
    }
  }

  private postState(phase: HostState['phase'], message?: string): void {
    this.post({
      type: 'state',
      payload: {
        phase,
        counts: this.state.counts,
        scopeRoot: this.state.scopeRoot,
        ...(message ? { message } : {}),
      },
    });
  }

  private postTree(): void {
    this.post({ type: 'tree', payload: toTreePayload(this.state) });
    this.treeRefresh?.();
  }

  /** 0.2.7 P1 F3/F4：保存勾选快照（可撤销通知用）。 */
  private snapshotSelection(): SelectionState {
    const s = this.state.selection;
    return {
      baseInclude: s.baseInclude.slice(),
      baseExclude: s.baseExclude.slice(),
      treeFilter: { ...s.treeFilter, include: s.treeFilter.include.slice(), exclude: s.treeFilter.exclude.slice() },
      overrides: { add: new Set(s.overrides.add), remove: new Set(s.overrides.remove) },
    };
  }
  /** 0.2.7 P1 F3/F4：清空勾选并弹「已清空 N 个…」通知，可撤销还原。 */
  private clearSelectionWithUndo(what: string): void {
    const before = this.snapshotSelection();
    const selBefore = this.state.selection;
    const count = this.state.flat.filter((f) => f.checked).length;
    selBefore.overrides.add.clear();
    selBefore.overrides.remove.clear();
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
    void vscode.window.showInformationMessage(
      ht('{name}：{what}，已清空 {n} 个文件的勾选。', { name: DISPLAY_NAME, what: ht(what), n: count }),
      ht('撤销'),
    ).then((choice) => {
      if (choice !== ht('撤销')) return;
      this.state.selection.baseInclude = before.baseInclude;
      this.state.selection.baseExclude = before.baseExclude;
      this.state.selection.treeFilter = before.treeFilter;
      this.state.selection.overrides = before.overrides;
      this.state.equivalentGlob = buildEquivalentGlob(this.state);
      this.scheduleRecompute();
    });
  }

  /* ── 0.2.7 U0：侧栏 TreeView 公共 API（复用既有 state / 消息语义，不新增后端能力） ── */

  /** 由扩展入口注入侧栏刷新回调。 */
  setTreeRefresh(cb: () => void): void { this.treeRefresh = cb; }

  /** 0.2.12：注入侧栏可见性查询（SidebarViewProvider 持有 WebviewView 实例）。 */
  setSidebarVisibilityQuery(fn: () => boolean): void { this.sidebarVisibleFn = fn; }

  /** 侧栏读取当前树节点：按过滤框原文做「显示过滤」，只隐藏不匹配的行，不改勾选态。 */
  getSidebarNodes(): TreeNode[] {
    const f = this.state.filter;
    const walk = (nodes: TreeNode[]): TreeNode[] => {
      const out: TreeNode[] = [];
      for (const n of nodes) {
        if (n.kind === 'dir') {
          const children = walk(n.children ?? []);
          if (children.length) out.push({ ...n, children });
        } else if (matchTreeFilter(n.path, f)) {
          out.push(n);
        }
      }
      return out;
    };
    const nodes = f.raw.trim() ? walk(this.state.tree) : this.state.tree;
    return mergeSingleDirChains(nodes);
  }
  getSidebarFlat(): FlatItem[] { return this.state.flat; }
  getScopeRoot(): string | null { return this.state.scopeRoot; }

  /** 侧栏勾选文件 → 复用既有 onSelect 语义。 */
  sidebarSelect(uri: string, checked: boolean): void { this.onSelect(uri, checked); }
  /** 侧栏勾选文件夹 → 用当前可见 flat 计算后代 URI，复用 onSelectFolder。 */
  sidebarSelectFolder(dirPath: string, checked: boolean): void {
    const uris = this.state.flat
      .filter((f) => f.path.indexOf(dirPath + '/') === 0)
      .map((f) => f.uri);
    this.onSelectFolder(checked, uris);
  }
  /**
   * 0.2.23：侧栏过滤框旁「全选过滤项」= 切换：命中项未全选 → 全选；已全选 → 全部取消。
   * 以 effectiveFiles（权威勾选集）判断当前态，不依赖可能滞后的 flat.checked。
   */
  sidebarSelectFiltered(): void {
    const hits = this.state.allRelPaths.filter((p) => matchTreeFilter(p, this.state.filter));
    if (!hits.length) return;
    const selectedRel = new Set(effectiveFiles(this.state.allRelPaths, this.state.selection));
    const target = !hits.every((p) => selectedRel.has(p));
    this.onSelectFolder(target, hits.map((p) => this.uriOf(p)));
  }
  /** 侧栏按钮态：过滤命中是否已全部勾选（驱动全选/取消全选图标与提示）。 */
  areAllFilteredSelected(): boolean {
    const hits = this.state.allRelPaths.filter((p) => matchTreeFilter(p, this.state.filter));
    if (!hits.length) return false;
    const selectedRel = new Set(effectiveFiles(this.state.allRelPaths, this.state.selection));
    return hits.every((p) => selectedRel.has(p));
  }
  /** 侧栏根目录操作 → 复用既有根目录 handler。 */
  sidebarChooseRoot(): Promise<void> {
    this.clearSelectionWithUndo('已切换根目录');
    return this.onPickDirectory();
  }
  sidebarResetRoot(): void {
    this.clearSelectionWithUndo('已恢复工作区根目录');
    this.onResetScopeRoot();
  }

  /* ── 0.2.13：侧栏根目录下拉（最近目录 / 设为根目录 / 新建文件夹） ── */

  private readRecentRoots(): Array<{ path: string; ts: number }> {
    const raw = this.context.globalState.get<unknown>(RECENT_ROOTS_KEY);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e): e is { path: string; ts: number } =>
        !!e && typeof (e as { path?: unknown }).path === 'string')
      .map((e) => ({ path: e.path, ts: typeof e.ts === 'number' ? e.ts : 0 }));
  }

  private async pushRecentRoot(dir: string): Promise<void> {
    const next = [
      { path: dir, ts: Date.now() },
      ...this.readRecentRoots().filter((e) => e.path !== dir),
    ].slice(0, RECENT_ROOTS_MAX);
    await this.context.globalState.update(RECENT_ROOTS_KEY, next);
  }

  /* ── 0.2.24：指令模板（globalState 持久化；webview 是唯一编辑方，整表回写） ── */

  readTemplates(): TemplateInfo[] {
    return normalizeTemplates(this.context.globalState.get<unknown>(TEMPLATES_KEY));
  }

  private async onSaveTemplates(list: unknown): Promise<void> {
    await this.context.globalState.update(TEMPLATES_KEY, normalizeTemplates(list));
  }

  /** 下拉候选：当前根目录、工作区根目录（若与当前不同）、最近用过的其它目录。 */
  getSidebarRoots(): SidebarRoots {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
    const cur = this.state.scopeRoot ?? ws;
    const segs = (p: string): string[] => p.split(/[\\/]/).filter(Boolean);
    return {
      current: cur
        ? {
            path: cur,
            label: segs(cur).pop() || cur,
            desc: ht('当前根目录 · {n} 个文件', { n: this.state.flat.length }),
          }
        : null,
      workspace: ws && ws !== cur ? { path: ws, label: ws, desc: ht('工作区根目录') } : null,
      recents: this.readRecentRoots()
        .filter((e) => e.path !== cur && e.path !== ws)
        .map((e) => ({ path: e.path, label: segs(e.path).slice(-2).join('/') || e.path, ts: e.ts })),
    };
  }

  /** 下拉点目录 / 文件夹菜单「设为根目录」→ 以它为扫描根重扫（相对路径按当前根解析）。 */
  async sidebarSetRoot(target: string): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const base = this.state.scopeRoot ?? ws;
    const dir = path.isAbsolute(target) || !base ? target : path.join(base, target);
    if (dir === (this.state.scopeRoot ?? ws)) return; // 已是当前根目录
    this.clearSelectionWithUndo('已切换根目录');
    await this.applyScopeRoot(dir);
  }

  /** 下拉「新建文件夹…」→ 在当前根目录下创建子目录并刷新树。 */
  async sidebarNewFolder(): Promise<void> {
    const base = this.state.scopeRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!base) {
      void vscode.window.showErrorMessage(ht('{name}：未打开工作区，请先「选择其他文件夹…」。', { name: DISPLAY_NAME }));
      return;
    }
    const name = await vscode.window.showInputBox({
      title: ht('新建文件夹'),
      prompt: ht('在 {base} 下新建子目录', { base }),
      placeHolder: ht('文件夹名称'),
      validateInput: (v) =>
        v.trim() && !/[\\/:*?"<>|]/.test(v) ? undefined : ht('名称不能为空，且不能包含 \\ / : * ? " < > |'),
    });
    const trimmed = name?.trim();
    if (!trimmed) return;
    const dir = path.join(base, trimmed);
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.file(dir));
    } catch (e) {
      this.postError(e);
      return;
    }
    await this.doScan({ refreshFiles: true, clearCache: false, sendInit: false });
    this.postState(this.state.phase, ht('已新建文件夹：{dir}', { dir }));
  }
  /** 0.2.7 P1 F4：清空全部勾选（侧栏/批量条共用），可撤销。 */
  sidebarClearAll(): void { this.clearSelectionWithUndo('已清空全部勾选'); }
  sidebarRefresh(): Promise<void> {
    return this.doScan({ refreshFiles: true, clearCache: true, sendInit: false });
  }
  /** 侧栏点文件 → 让 Webview 切换右侧 Diff / 或打开文件（加消息，不改语义）。 */
  sidebarFocusFile(uri: string): void {
    this.post({ type: 'focusDiff', payload: { uri } });
  }
  /** 0.2.10：侧栏过滤框 → 复用既有 onSetFilter 语义（与 webview setFilter 完全同源）。 */
  sidebarSetFilter(raw: string): void {
    this.onSetFilter(raw, 'tree');
  }
  /** 侧栏读取当前过滤串（用于输入框回显与 message 展示）。 */
  getSidebarFilterText(): string { return this.state.filter.raw || ''; }

  /* ── 0.2.23：侧栏排除规则管理（持久化到 batchReplace.defaultExclude 用户设置） ── */

  /** 当前生效的排除规则（默认值 + 用户自定义合并后的结果）。 */
  getSidebarExcludes(): string[] {
    return readConfig().defaultExclude.slice();
  }

  /** 规则校验：refreshFileList 把规则按逗号拼进一个 {a,b} 括号展开，含逗号/花括号会破坏展开。 */
  private validateExcludeRule(rule: string): string | null {
    const r = rule.trim();
    if (!r) return ht('排除规则不能为空');
    if (r.includes(',') || r.includes('{') || r.includes('}')) {
      return ht('排除规则不能包含逗号或花括号，多个扩展名请拆成多条规则');
    }
    return null;
  }

  /** 0.2.26：面板写入引发的配置变更事件由 ruleWriteDepth 拦截，避免双重扫描。 */
  private ruleWriteDepth = 0;

  /**
   * settings.json 直接改规则（不经侧栏面板）→ 立即重扫使规则生效。
   * 面板自身的写入（updateExcludeRules / updateIncludeRules）已显式 doScan，
   * 写入期间到达的配置变更事件在此被忽略。
   */
  refreshForRuleChange(): void {
    if (this.ruleWriteDepth > 0) return;
    void this.doScan({ refreshFiles: true, clearCache: true, sendInit: false });
  }

  private async updateExcludeRules(rules: string[]): Promise<void> {
    this.ruleWriteDepth += 1;
    try {
      await vscode.workspace.getConfiguration('batchReplace').update(
        'defaultExclude', rules, vscode.ConfigurationTarget.Global,
      );
      await this.doScan({ refreshFiles: true, clearCache: true, sendInit: false });
    } finally {
      this.ruleWriteDepth -= 1;
    }
    this.postState(this.state.phase, ht('排除规则已更新'));
  }

  sidebarAddExclude(rule: string): void {
    const err = this.validateExcludeRule(rule);
    if (err) { this.postError(new Error(err)); return; }
    const rules = this.getSidebarExcludes();
    const trimmed = rule.trim();
    if (rules.includes(trimmed)) {
      void vscode.window.showInformationMessage(ht('排除规则已存在：{rule}', { rule: trimmed }));
      return;
    }
    rules.push(trimmed);
    void this.updateExcludeRules(rules);
  }

  sidebarUpdateExclude(oldRule: string, rule: string): void {
    const err = this.validateExcludeRule(rule);
    if (err) { this.postError(new Error(err)); return; }
    const rules = this.getSidebarExcludes();
    const idx = rules.indexOf(oldRule);
    if (idx < 0) { this.postError(new Error(ht('排除规则不存在：{rule}', { rule: oldRule }))); return; }
    const trimmed = rule.trim();
    if (rules.includes(trimmed) && trimmed !== oldRule) {
      void vscode.window.showInformationMessage(ht('排除规则已存在：{rule}', { rule: trimmed }));
      return;
    }
    rules[idx] = trimmed;
    void this.updateExcludeRules(rules);
  }

  sidebarRemoveExclude(rule: string): void {
    const rules = this.getSidebarExcludes().filter((r) => r !== rule);
    void this.updateExcludeRules(rules);
  }

  /* ── 0.2.25：侧栏只显示规则管理（持久化到 batchReplace.includeOnly，与排除规则同时生效） ── */

  /** 当前生效的只显示规则（空数组 = 不限制，显示全部文件）。 */
  getSidebarIncludes(): string[] {
    return readConfig().includeOnly.slice();
  }

  /** 校验逻辑与排除一致：matcher 不支持花括号展开，逗号同理必须拆成多条规则。 */
  private validateIncludeRule(rule: string): string | null {
    const r = rule.trim();
    if (!r) return ht('只显示规则不能为空');
    if (r.includes(',') || r.includes('{') || r.includes('}')) {
      return ht('只显示规则不能包含逗号或花括号，多个扩展名请拆成多条规则');
    }
    return null;
  }

  private async updateIncludeRules(rules: string[]): Promise<void> {
    this.ruleWriteDepth += 1;
    try {
      await vscode.workspace.getConfiguration('batchReplace').update(
        'includeOnly', rules, vscode.ConfigurationTarget.Global,
      );
      await this.doScan({ refreshFiles: true, clearCache: true, sendInit: false });
    } finally {
      this.ruleWriteDepth -= 1;
    }
    this.postState(this.state.phase, ht('只显示规则已更新'));
  }

  sidebarAddInclude(rule: string): void {
    const err = this.validateIncludeRule(rule);
    if (err) { this.postError(new Error(err)); return; }
    const rules = this.getSidebarIncludes();
    const trimmed = rule.trim();
    if (rules.includes(trimmed)) {
      void vscode.window.showInformationMessage(ht('只显示规则已存在：{rule}', { rule: trimmed }));
      return;
    }
    rules.push(trimmed);
    void this.updateIncludeRules(rules);
  }

  sidebarUpdateInclude(oldRule: string, rule: string): void {
    const err = this.validateIncludeRule(rule);
    if (err) { this.postError(new Error(err)); return; }
    const rules = this.getSidebarIncludes();
    const idx = rules.indexOf(oldRule);
    if (idx < 0) { this.postError(new Error(ht('只显示规则不存在：{rule}', { rule: oldRule }))); return; }
    const trimmed = rule.trim();
    if (rules.includes(trimmed) && trimmed !== oldRule) {
      void vscode.window.showInformationMessage(ht('只显示规则已存在：{rule}', { rule: trimmed }));
      return;
    }
    rules[idx] = trimmed;
    void this.updateIncludeRules(rules);
  }

  sidebarRemoveInclude(rule: string): void {
    const rules = this.getSidebarIncludes().filter((r) => r !== rule);
    void this.updateIncludeRules(rules);
  }

  /**
   * 0.2.16：主题 / 字体设置变化 → 通知 Webview 重绘。
   * body 的 vscode-light / vscode-dark / vscode-high-contrast 类与 --vscode-* 变量由 VS Code 自动切换，
   * 这里只重推当前状态触发重绘（不新增消息类型，不触碰业务状态）。
   */
  appearanceChanged(): void {
    if (this.panel) this.postState(this.state.phase);
    this.treeRefresh?.();
  }
  /** 侧栏范围摘要（原型 side-scope：根目录 · 已选 N/M）。 */
  getSidebarScopeText(): string {
    const root = this.state.scopeRoot
      ? (this.state.scopeRoot.split(/[\\/]/).filter(Boolean).pop() || this.state.scopeRoot)
      : ht('工作区根目录');
    const flat = this.state.flat;
    const sel = flat.filter((f) => f.checked).length;
    return ht('根目录 {root} · 已选 {sel}/{total} 个文件', { root, sel, total: flat.length });
  }
  /**
   * 0.2.12：图标/命令 = 双视图总开关。侧栏与编辑面板要么一起开、要么一起关：
   *   两者都已打开 → 关闭编辑面板（onDidDispose 会联动收起侧栏）；
   *   否则         → 显示侧栏容器并打开/聚焦编辑面板。
   */
  commandTogglePanelAndTree(): void {
    const sidebarVisible = this.sidebarVisibleFn?.() ?? false;
    if (this.panel && sidebarVisible) {
      this.panel.dispose();
      return;
    }
    void vscode.commands.executeCommand('structeditFiles.focus');
    void this.commandOpenPanel();
  }

  /** 0.2.12：侧栏隐藏（图标再次点击 / 切到其它视图）→ 同步关闭编辑面板。由 SidebarViewProvider 调用。 */
  commandClosePanelForSidebar(): void {
    if (!this.panel) return;
    this.suppressSidebarClose = true;
    try {
      this.panel.dispose();
    } finally {
      this.suppressSidebarClose = false;
    }
  }

  /** 0.2.5：每次重算/扫描后主动下发最新 diff，前端 S.diffs 始终跟随宿主 state。 */
  private postDiffs(): void {
    this.post({ type: 'preview', payload: { diffs: this.state.diffs } });
  }

  /** 协议约定转发：HostToWebview 未定义 command 类型，UI 端忽略未知 type。 */
  private postCommand(command: string): void {
    this.post({ type: 'command', command } as unknown as HostToWebview);
  }

  /* ── Webview 生命周期（编辑器面板 + 侧边栏视图共用） ─────── */

  private attachWebview(webview: vscode.Webview): WebviewClient {
    const client: WebviewClient = {
      webview, ready: false, queue: [], disposables: [],
    };
    client.disposables.push(webview.onDidReceiveMessage((msg: WebviewToHost) => {
      void this.onMessage(msg, client);
    }));
    this.clients.add(client);
    return client;
  }

  private detachClient(client: WebviewClient): void {
    client.ready = false;
    client.queue = [];
    for (const d of client.disposables.splice(0)) d.dispose();
    this.clients.delete(client);
    this.panel = undefined;
    // 面板关闭时停止扫描并释放缓存。
    if (this.clients.size === 0) {
      this.cancelScan();
      this.textCache.clear();
    }
  }

  private panelClient(): WebviewClient | undefined {
    return this.clients.values().next().value as WebviewClient | undefined;
  }

  private async createPanelClient(): Promise<WebviewClient> {
    const existing = this.panelClient();
    if (existing) return existing;
    const panel = createPanel(this.extensionUri);
    this.panel = panel;
    const client = this.attachWebview(panel.webview);
    // 0.2.12 双视图联动：用户直接关掉编辑器 Tab 时，同步收起侧栏（图标点击开合的另一半）。
    // 由侧栏隐藏触发的 dispose 已置 suppressSidebarClose，不再反向关侧栏。
    panel.onDidDispose(() => {
      this.detachClient(client);
      if (!this.suppressSidebarClose && this.sidebarVisibleFn?.()) {
        void vscode.commands.executeCommand('workbench.action.closeSidebar');
      }
    }, undefined, this.context.subscriptions);
    this.context.subscriptions.push(panel);
    panel.webview.html = await buildHtml(panel.webview, this.extensionUri);
    return client;
  }

  /** 命令入口：复用已打开的编辑器面板，否则新建。 */
  private async ensureClient(): Promise<{ client: WebviewClient; created: boolean }> {
    const panel = this.panelClient();
    if (panel) { this.panel?.reveal(); return { client: panel, created: false }; }
    return { client: await this.createPanelClient(), created: true };
  }

  private waitReady(client: WebviewClient): Promise<void> {
    if (client.ready) return Promise.resolve();
    return new Promise<void>((resolve) => { client.queue.push(resolve); });
  }

  /* ── 扫描：防抖 / 取消 / 进度 ───────────────────────────── */

  private cancelScan(): void {
    if (this.scanTimer) { clearTimeout(this.scanTimer); this.scanTimer = undefined; }
    if (this.filterTimer) { clearTimeout(this.filterTimer); this.filterTimer = undefined; }
    if (this.autoScanTimer) { clearTimeout(this.autoScanTimer); this.autoScanTimer = undefined; }
    this.scanGeneration += 1;
    this.scanCts?.cancel();
    this.scanCts?.dispose();
    this.scanCts = undefined;
  }

  /**
   * 轻量重算（默认路径）：不 findFiles、不重复读盘（复用文本缓存），
   * 只对已加载的文件列表重跑「指令 → 补丁」。勾选 / 筛选 / 指令编辑都走这里，
   * 避免超大仓库里每次点击都全量扫描。
   */
  private async recomputePlans(): Promise<void> {
    if (!this.state.entries.length) {
      // 不再提示用户点按钮：设定过滤条件/目录后由 scheduleAutoScan 自动载入。
      return;
    }
    const cfg = readConfig();
    const gen = ++this.scanGeneration;
    const cancelled = (): boolean => gen !== this.scanGeneration;
    try {
      await runScan(this.state, cfg, this.textCache, cancelled);
      if (cancelled()) return;
      this.state.phase = 'results';
      this.postTree();
      this.postDiffs();
      this.postState('results');
    } catch (e) {
      if (e instanceof ScanCancelledError || cancelled()) return;
      this.state.phase = 'results';
      this.postError(e);
      this.postState('results');
    }
  }

  private scheduleRecompute(delay = 200): void {
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = setTimeout(() => {
      this.scanTimer = undefined;
      void this.recomputePlans();
    }, delay);
  }

  /**
   * 有挂起的轻量重算时立刻执行（previewAll / apply 前调用）。
   * UI 侧 setInstructions → 200ms 防抖窗口内若用户直接点预览/应用，
   * 否则会用上一版指令的补丁出 diff、写文件（反馈「修改值后不起效」）。
   */
  private async flushRecompute(): Promise<void> {
    if (!this.scanTimer) return;
    clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    await this.recomputePlans();
  }

  /**
   * 用户首次设定过滤条件 / 目录范围后自动扫描一次（0.1.7：删除「扫描文件」按钮）。
   * 首屏 ready 仍不扫描；只在从未加载过文件列表时触发，且 250ms 防抖合并连续输入。
   */
  private scheduleAutoScan(): void {
    if (this.autoScanDone || this.state.entries.length > 0) return;
    if (this.autoScanTimer) clearTimeout(this.autoScanTimer);
    this.autoScanTimer = setTimeout(() => {
      this.autoScanTimer = undefined;
      if (this.autoScanDone || this.state.entries.length > 0) return;
      this.autoScanDone = true;
      void this.doScan({ refreshFiles: true, clearCache: true, sendInit: false });
    }, 250);
  }

  private scheduleFilter(): void {
    if (this.filterTimer) clearTimeout(this.filterTimer);
    this.filterTimer = setTimeout(() => {
      this.filterTimer = undefined;
      recomputeFilter(this.state);
      this.postTree();
    }, 150);
  }

  /** 扫描：findFiles → runScan → tree/state。入口为自动扫描 / 选目录 / 手动刷新图标。 */
  private async doScan(opts: ScanOptions): Promise<void> {
    this.autoScanDone = true;
    // 取消仍在进行的扫描（generation + findFiles token），避免旧结果覆盖新状态。
    this.scanCts?.cancel();
    this.scanCts?.dispose();
    this.scanCts = undefined;
    const gen = ++this.scanGeneration;
    const cancelled = (): boolean => gen !== this.scanGeneration;

    const cfg = readConfig();
    // 没有文件列表且不是显式刷新 → 无效扫描，静默返回（页面首屏完全不扫描）。
    if (!opts.refreshFiles && this.state.entries.length === 0) return;

    this.state.phase = 'scanning';
    // 0.1.7 反馈：删掉「就绪 N/M」数量对比后不再逐文件广播 state，
    // 扫描期间只发一次 phase，跑完再 postTree + postState，显著减少消息量。
    this.postState('scanning');

    try {
      if (opts.refreshFiles) {
        const cts = new vscode.CancellationTokenSource();
        this.scanCts = cts;
        await refreshFileList(this.state, cfg, cts.token);
        cts.dispose();
        if (this.scanCts === cts) this.scanCts = undefined;
      }
      if (cancelled()) return;
      if (opts.clearCache) this.textCache.clear();

      await runScan(this.state, cfg, this.textCache, cancelled);
      if (cancelled()) return;

      this.state.phase = 'results';
      const truncMsg = this.state.listTruncated
        ? ht('文件数已达到上限 {max}，列表可能不完整；请用筛选条件缩小范围，或在设置中调高 batchReplace.maxFiles。', { max: cfg.maxFiles })
        : undefined;
      if (opts.sendInit) {
        this.post({ type: 'init', payload: toInitPayload(this.state, this.readTemplates(), { filterReset: opts.initFilterReset === true }) });
        this.postDiffs();
        if (truncMsg) this.postState('results', truncMsg);
      } else {
        this.postTree();
        this.postDiffs();
        this.postState('results', truncMsg);
      }
    } catch (e) {
      if (e instanceof ScanCancelledError || cancelled()) return;
      this.state.phase = 'results';
      this.postError(e);
      this.postState('results');
    }
  }

  /* ── uri ↔ relPath ─────────────────────────────────────── */

  private relOf(uri: string): string {
    return this.state.uriToRel.get(uri) ?? uri;
  }

  private uriOf(rel: string): string {
    return this.state.relToUri.get(rel) ?? rel;
  }

  /** 命中集 H（第 3 层）：宿主按 matchTreeFilter 求，供批量/审阅/命中高亮使用。 */
  private hitRelPaths(): string[] {
    return this.state.allRelPaths.filter((p) => matchTreeFilter(p, this.state.filter));
  }

  /* ── onDidReceiveMessage 全消息分发 ─────────────────────── */

  private async onMessage(msg: WebviewToHost, client: WebviewClient): Promise<void> {
    try {
      switch (msg.type) {
        case 'ready': {
          if (client.ready) return;
          client.ready = true;
          // 先同步下发 init / state / undoState，页面立即可渲染（首屏不阻塞）。
          this.postTo(client, { type: 'init', payload: toInitPayload(this.state, this.readTemplates()) });
          this.postTo(client, {
            type: 'state',
            payload: { phase: 'input', counts: this.state.counts },
          });
          this.postTo(client, {
            type: 'undoState',
            payload: { available: this.lastSnapshot.length > 0, files: this.lastSnapshot.length },
          });
          for (const fn of client.queue.splice(0)) fn();
          // 0.2.1 反馈：用户第一次打开插件、未自选目录时，异步后台加载当前项目
          // 根目录并刷新树状目录（250ms 防抖 + 只扫一次 + 无指令时不读盘）。
          // 用 setTimeout 排在消息下发之后，不影响页面加载。
          if (!this.state.scopeRoot) this.scheduleAutoScan();
          break;
        }
        case 'setInstructions': this.onSetInstructions(msg.instructions); break;
        case 'setFilter': this.onSetFilter(msg.raw, msg.view); break;
        case 'setLocale': await this.onSetLocale(msg.locale); break;
        case 'saveTemplates': await this.onSaveTemplates(msg.templates); break;
        case 'setScope': this.onSetScope(msg.instructionId, msg.scope); break;
        case 'select': this.onSelect(msg.uri, msg.checked); break;
        case 'selectFolder': this.onSelectFolder(msg.checked, msg.visibleUris); break;
        case 'batch': this.onBatch(msg.op, msg.hits, msg.dir); break;
        case 'review': this.onReview(msg.action, msg.uri); break;
        case 'setGlob': this.onSetGlob(msg.include, msg.exclude); break;
        case 'resetToGlob': this.onResetToGlob(); break;
        case 'scan': void this.doScan({ refreshFiles: true, clearCache: true, sendInit: false }); break;
        case 'cancelScan': this.cancelScan(); this.postState('input', ht('扫描已取消')); break;
        case 'pickDirectory': await this.onPickDirectory(); break;
        case 'resetScopeRoot': this.onResetScopeRoot(); break;
        case 'previewAll':
          // 应用/预览前先把「未落定的指令编辑」立即重算，避免拿到过期 diff（0.1.3 反馈：改值后不起效）。
          await this.flushRecompute();
          this.post({ type: 'preview', payload: { diffs: this.state.diffs } });
          break;
        case 'apply':
          await this.flushRecompute();
          await this.onApply(msg.uris);
          break;
        case 'undoLast': await this.onUndoLast(); break;
        case 'openFile': await this.onOpenFile(msg.uri, msg.line); break;
        case 'previewFile': await this.onPreviewFile(msg.uri, msg.path, msg.into); break;
        case 'copyToClipboard': {
          try {
            await vscode.env.clipboard.writeText(msg.text);
            void vscode.window.showInformationMessage(ht('{name}：已复制 {text}', { name: DISPLAY_NAME, text: msg.text }));
          } catch (e) {
            this.postError(e);
          }
          break;
        }
        case 'importExpressionSet': await this.onImport(); break;
        case 'exportExpressionSet': await this.onExport(msg.data); break;
        case 'exportReport': await exportReport(this.state); break;
        case 'showReport': showReport((m) => this.post(m), this.state); break;
        case 'help': this.onHelp(); break;
        default: break;
      }
    } catch (e) {
      this.postError(e);
    }
  }

  private onSetInstructions(instructions: Instruction[]): void {
    this.state.instructions = instructions.map((i) => ({ ...i }));
    this.scheduleRecompute(); // 指令变化：只对已加载列表轻量重算
  }

  private onSetScope(instructionId: string, scope: FileScope): void {
    const ins = this.state.instructions.find((i) => i.id === instructionId);
    if (!ins) return;
    ins.fileScope = scope;
    this.scheduleRecompute(); // 扩展名策略变化：轻量重算补丁
  }

  private onSelect(uri: string, checked: boolean): void {
    setSelected(this.relOf(uri), checked, this.state.selection);
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
  }

  private onSelectFolder(checked: boolean, visibleUris: string[]): void {
    for (const u of visibleUris) setSelected(this.relOf(u), checked, this.state.selection);
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
  }

  /** §6.4 批量操作只作用于命中集 H 并写回 overrides。 */
  private onBatch(op: BatchOp, hits: string[], _dir?: string): void {
    const relHits = hits.map((h) => this.relOf(h));
    switch (op) {
      case 'selectAll':
      case 'deselectAll':
      case 'invert':
      case 'keepOnly':
      case 'clearAll':
        applyBatch(this.state.selection, relHits, this.state.allRelPaths, op);
        break;
      case 'selectDirHits':
        applyBatch(this.state.selection, relHits, this.state.allRelPaths, 'selectAll');
        break;
      case 'deselectDirHits':
        applyBatch(this.state.selection, relHits, this.state.allRelPaths, 'deselectAll');
        break;
      case 'clearFilter':
        // 恢复全量视图，勾选状态原样保留（不重扫、不改 overrides）
        this.state.filter = parseTreeFilter('', this.state.filter.view);
        this.state.selection.treeFilter = this.state.filter;
        recomputeFilter(this.state);
        this.state.equivalentGlob = buildEquivalentGlob(this.state);
        this.postTree();
        return;
      case 'onlyApplicable':
      case 'showAll':
        // 纯显示开关（UI 侧维护），宿主只回发当前树
        this.postTree();
        return;
      default:
        return;
    }
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
  }

  private onSetFilter(raw: string, view: 'tree' | 'flat'): void {
    this.state.filter = parseTreeFilter(raw, view);
    this.state.selection.treeFilter = this.state.filter;
    if (this.state.review.active) {
      this.exitReview(ht('筛选条件已变化，已退出逐个审阅，请重新进入。'));
    }
    this.scheduleFilter(); // 150ms 防抖，仅重算命中高亮，不重新 findFiles
    this.scheduleAutoScan(); // 首次设定条件时自动载入一次文件列表
  }

  private onSetGlob(include: string[], exclude: string[]): void {
    resetToGlob(this.state.selection, include, exclude);
    this.state.selection.treeFilter = this.state.filter;
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
    this.scheduleAutoScan();
    this.postState(this.state.phase, ht('文件范围已更新，将自动载入文件列表。'));
  }

  private onResetToGlob(): void {
    clearOverrides(this.state.selection);
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.scheduleRecompute();
    this.scheduleAutoScan();
    this.postState(this.state.phase, ht('已重置为 glob，将自动载入文件列表。'));
  }

  /* ── 选择目录（bug1）：默认工作区根目录，可弹窗改到任意目录 ── */

  /** 弹出目录选择框；选定后以该目录为扫描根立即重扫（可选工作区之外的目录）。 */
  private async onPickDirectory(): Promise<void> {
    const defaultPath = this.state.scopeRoot
      ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: ht('选择扫描根目录'),
      ...(defaultPath ? { defaultPath } : {}),
    });
    const dir = picked?.[0]?.fsPath;
    if (!dir) return; // 用户取消：范围保持不变
    await this.applyScopeRoot(dir);
  }

  /** 以 dir 为扫描根重扫，并记入「最近使用」。dir 等于工作区根时回到默认（scopeRoot=null）。 */
  private async applyScopeRoot(
    dir: string,
    opts: { sendInit?: boolean; initFilterReset?: boolean } = {},
  ): Promise<void> {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    this.state.scopeRoot = ws && dir === ws ? null : dir;
    this.textCache.clear();
    await this.doScan({
      refreshFiles: true, clearCache: true, sendInit: opts.sendInit === true,
      initFilterReset: opts.initFilterReset === true,
    });
    await this.pushRecentRoot(dir);
    this.postState(this.state.phase, ht('扫描根目录已切换为：{dir}', { dir }));
  }

  /**
   * 0.2.30：恢复表达式集里保存的扫描根目录。目录存在 → applyScopeRoot（含扫描，可带 init）；
   * 不存在 → 保留当前根目录并把提示写进 warnings。返回是否已恢复。
   */
  private async restoreSetRoot(
    set: ExpressionSetV3,
    warnings: string[],
    opts: { sendInit?: boolean; initFilterReset?: boolean } = {},
  ): Promise<boolean> {
    const savedRoot = (set.scopeRoot ?? '').trim();
    if (!savedRoot) return false;
    let isDir = false;
    try {
      const st = await vscode.workspace.fs.stat(vscode.Uri.file(savedRoot));
      isDir = (st.type & vscode.FileType.Directory) !== 0;
    } catch {
      isDir = false;
    }
    if (!isDir) {
      warnings.push(ht('表达式集的根目录不存在，保留当前根目录：{dir}', { dir: savedRoot }));
      return false;
    }
    await this.applyScopeRoot(savedRoot, opts);
    return true;
  }

  /** 恢复默认：以 VS Code 打开的工作区根目录扫描。 */
  private onResetScopeRoot(): void {
    if (!this.state.scopeRoot) return;
    this.state.scopeRoot = null;
    this.textCache.clear();
    void this.doScan({ refreshFiles: true, clearCache: true, sendInit: false })
      .then(() => this.postState(this.state.phase, ht('已恢复以工作区根目录扫描。')));
  }

  /* ── 逐个审阅 §6.4 ─────────────────────────────────────── */

  private onReview(action: ReviewAction, _uri?: string): void {
    if (action === 'start') {
      const queue = reviewQueue(this.hitRelPaths());
      this.state.review = { active: queue.length > 0, index: 0, queue };
      this.postReview(queue.length ? undefined : ht('当前没有命中文件，无法进入逐个审阅。'));
      return;
    }
    const step = reviewStep(
      this.state.selection,
      this.state.review.queue,
      this.state.review.index,
      action,
    );
    this.state.review = { active: step.active, index: step.index, queue: this.state.review.queue };
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.postReview();
    this.scheduleRecompute(); // 每步即时写 overrides，与 glob 双向同步
  }

  private postReview(message?: string): void {
    const r = this.state.review;
    const payload: ReviewPayload = { active: r.active, index: r.index, total: r.queue.length };
    if (message) payload.message = message;
    if (r.active && r.queue.length > 0) {
      const rel = r.queue[Math.min(r.index, r.queue.length - 1)];
      const uri = this.uriOf(rel);
      const rec = this.state.records.get(uri);
      const diff = this.state.diffs.find((d) => d.uri === uri);
      payload.item = {
        uri,
        path: rel,
        ext: rec?.ext ?? '',
        instructionCount: rec?.instructionCount ?? 0,
        changeCount: rec?.changeCount ?? 0,
        ...(diff ? { diff } : {}),
      };
    } else if (!r.active && !message) {
      payload.message = ht('逐个审阅已结束。');
    }
    this.post({ type: 'review', payload });
  }

  private exitReview(message: string): void {
    this.state.review = { active: false, index: 0, queue: [] };
    this.post({ type: 'review', payload: { active: false, index: 0, total: 0, message } });
    this.postState(this.state.phase, message);
  }

  /* ── 应用 §7.5 ─────────────────────────────────────────── */

  private async onApply(uris: string[]): Promise<void> {
    if (!uris.length) {
      this.post({ type: 'error', payload: { message: '请先选择文件范围' } });
      return;
    }
    this.state.phase = 'applying';
    this.postState('applying');
    try {
      const cfg = readConfig();
      const result = await applyChanges(this.state, cfg, uris);
      // 记录原文快照：一键回退用它整文件还原（0.1.5 反馈：Ctrl+Z 无法跨文件整体撤销）。
      this.lastSnapshot = result.snapshot;
      const report = buildReport(this.state, result.appliedUris, result.changes, result.hashSkips);
      this.state.lastReport = report;
      this.textCache.clear(); // 文件已变更，缓存失效
      // 0.2.5：应用后旧 diff 已失效，清空并同步前端，避免报告阶段残留上一轮内容。
      this.state.diffs = [];
      this.state.records.forEach((rec) => { rec.patches = []; rec.changeCount = 0; });
      this.state.counts = { ...this.state.counts, changes: 0, files: 0, warnings: 0, parseErrors: 0, conflicts: 0 };
      this.postDiffs();
      this.state.phase = 'report';
      this.post({ type: 'report', payload: report });
      this.post({
        type: 'undoState',
        payload: { available: this.lastSnapshot.length > 0, files: this.lastSnapshot.length },
      });
      let toast = ht('已修改 {n} 个文件 · {c} 处变更（已保存）', { n: result.appliedUris.length, c: result.changes });
      if (result.saveFailures.length) {
        toast += ht('；{n} 个文件保存失败', { n: result.saveFailures.length });
        void vscode.window.showWarningMessage(
          ht('{name}：部分文件保存失败：{files}', { name: DISPLAY_NAME, files: result.saveFailures.join('；') }),
        );
      }
      this.postState('report', toast);
      void vscode.window.showInformationMessage(`${DISPLAY_NAME}：${toast}`);
    } catch (e) {
      this.state.phase = 'results';
      this.postError(e);
      this.postState('results');
    }
  }

  /** 一键回退：整体还原上次应用过的全部文件并立即保存（0.1.5）。 */
  private async onUndoLast(): Promise<void> {
    if (this.lastSnapshot.length === 0) {
      this.postState(this.state.phase, ht('没有可回退的批量修改。'));
      void vscode.window.showInformationMessage(ht('{name}：没有可回退的批量修改。', { name: DISPLAY_NAME }));
      return;
    }
    this.state.phase = 'applying';
    this.postState('applying', ht('正在回退上次批量修改…'));
    try {
      const result = await restoreSnapshot(this.lastSnapshot);
      this.lastSnapshot = [];
      this.textCache.clear(); // 文件已还原，缓存失效
      this.state.phase = 'results';
      this.post({ type: 'undoState', payload: { available: false, files: 0 } });
      // 用还原后的原文重算补丁，避免旧 hash / 旧 diff 让「应用」重复写入
      await this.doScan({ refreshFiles: false, clearCache: true, sendInit: false });
      let toast = ht('已回退 {n} 个文件（已保存）', { n: result.restored.length });
      if (result.saveFailures.length) {
        toast += ht('；{n} 个文件保存失败', { n: result.saveFailures.length });
        void vscode.window.showWarningMessage(
          ht('{name}：回退后部分文件保存失败：{files}', { name: DISPLAY_NAME, files: result.saveFailures.join('；') }),
        );
      }
      this.postState('results', toast);
      void vscode.window.showInformationMessage(`${DISPLAY_NAME}：${toast}`);
    } catch (e) {
      this.state.phase = 'results';
      this.postError(e);
      this.postState('results');
    }
  }

  /** 命令面板入口：structedit.undoLast（面板关闭时也能回退）。 */
  commandUndoLast(): Promise<void> {
    return this.onUndoLast();
  }

  /* ── 其余 Webview 消息 ─────────────────────────────────── */

  /** 双击文件行：只读预览源文件（带大小/截断保护），不改文件、不触发扫描。 */
  /** into='results'：结果预览区的原始内容（双击无改动文件），不收集结构节点。 */
  private async onPreviewFile(uriOrPath: string, relPath: string, into?: 'results'): Promise<void> {
    const uriStr = this.uriOf(uriOrPath) || uriOrPath;
    const ext = extOf(relPath || uriStr);
    let text = '';
    let truncated = false;
    let error: string | undefined;
    try {
      const uri = vscode.Uri.parse(uriStr);
      const st = await vscode.workspace.fs.stat(uri);
      const MAX_BYTES = 2 * 1024 * 1024;
      if (st.size > MAX_BYTES) {
        error = `文件 ${(st.size / 1024 / 1024).toFixed(1)} MB 超过预览上限（2 MB），请用「在编辑器中打开」查看。`;
      } else {
        const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uriStr);
        // 已打开的文档用 getText() 含未保存内容；fatal:false 避免非 UTF-8 直接抛错。
        const full = open
          ? open.getText()
          : new TextDecoder('utf-8', { fatal: false }).decode(await vscode.workspace.fs.readFile(uri));
        const LIMIT = 128 * 1024;
        if (full.length > LIMIT) {
          text = full.slice(0, LIMIT);
          truncated = true;
        } else {
          text = full;
        }
      }
    } catch (e) {
      error = `读取失败：${(e as Error).message}`;
    }
    // 0.2.6 需求1：结构化文件生成节点路径清单（仅在前 1500 行内），供复制 $.a.b。
    // 0.2.18 反馈：原文预览/文本视图也要有逐行 key 路径（悬停提示 + 双击复制），不再只在结构节点视图提供。
    const low = ext.toLowerCase();
    const fmt: 'json' | 'yaml' | 'text' =
      low === 'json' || low === 'jsonc' ? 'json'
        : low === 'yaml' || low === 'yml' ? 'yaml' : 'text';
    const nodes = !error && text && fmt !== 'text' ? collectPreviewNodes(text, fmt) : [];
    const linePaths = linePathsOf(text, nodes);
    this.post({
      type: 'fileContent',
      payload: {
        uri: uriStr,
        path: relPath || uriStr,
        ext,
        text,
        truncated,
        ...(fmt !== 'text' ? { nodes, linePaths } : {}),
        ...(error ? { error } : {}),
        ...(into ? { into } : {}),
      },
    });
  }

  private async onOpenFile(uri: string, line?: number): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(uri));
    const options: vscode.TextDocumentShowOptions = {};
    if (line && line > 0) {
      const pos = new vscode.Position(line - 1, 0);
      options.selection = new vscode.Range(pos, pos);
    }
    await vscode.window.showTextDocument(doc, options);
  }

  private async onImport(): Promise<void> {
    const result = await importExpressionSet();
    if (!result) return;
    applyExpressionSet(this.state, result.set);
    this.textCache.clear();
    // 0.2.30：恢复集内根目录（目录存在才切；不存在保留当前根并提示）。
    // init 带 filterReset：面板本地持久化的过滤条件让位，防止旧条件被 setFilter 发回覆盖。
    const restored = await this.restoreSetRoot(result.set, result.warnings, { sendInit: true, initFilterReset: true });
    if (!restored) {
      await this.doScan({ refreshFiles: true, clearCache: true, sendInit: true, initFilterReset: true });
    }
    if (result.warnings.length) {
      void vscode.window.showInformationMessage(ht('{name}：{msg}', { name: DISPLAY_NAME, msg: result.warnings.join(' ') }));
    }
  }

  private async onExport(data: unknown): Promise<void> {
    // 0.2.30：根目录/过滤条件取宿主权威值；勾选状态（overrides）不随集导出。
    const result = await exportExpressionSet(finalizeExportSet(data, this.state));
    if (!result) return;
    void vscode.window.showInformationMessage(
      result.warnings.length
        ? ht('{name}：{msg}', { name: DISPLAY_NAME, msg: result.warnings.join(' ') })
        : ht('{name}：表达式集已导出。', { name: DISPLAY_NAME }),
    );
  }

  private onHelp(): void {
    void vscode.window.showInformationMessage(
      ht('{name}：在「指令」区添加结构化(JSON/YAML)或文本(sed 风格)替换；' +
      '在「文件范围」区用筛选条件与树勾选收敛范围；预览 Diff 后点「应用」，一次 Ctrl+Z 可整体撤销。', { name: DISPLAY_NAME }),
    );
  }

  /* ── 7 个命令（附录 B） ────────────────────────────────── */

  /** 把一条新指令并入会话：右键命令是显式用户动作，主动按新 fileScope 扫描一次。 */
  private async pushInstructionAndRefresh(ins: Instruction): Promise<void> {
    this.state.instructions.push(ins);
    const { client, created } = await this.ensureClient();
    await this.waitReady(client);
    await this.doScan({ refreshFiles: true, clearCache: false, sendInit: false });
    if (!created) this.postTo(client, { type: 'init', payload: toInitPayload(this.state, this.readTemplates()) });
  }

  async commandOpenPanel(): Promise<void> {
    if (this.panel) { this.panel.reveal(); return; }
    await this.createPanelClient();
  }

  /** 编辑器右键：把光标处键名填入一条新的结构化指令（简化：取光标标识符为路径）。 */
  async commandUseCursorPath(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(ht('{name}：请先打开 JSON/YAML 文件并把光标放到目标键上。', { name: DISPLAY_NAME }));
      return;
    }
    const isYaml = /\.ya?ml$/i.test(editor.document.fileName);
    const isJson = /\.jsonc?$/i.test(editor.document.fileName);
    if (!isYaml && !isJson) {
      void vscode.window.showInformationMessage(ht('{name}：该命令仅支持 .json/.jsonc/.yaml/.yml 文件。', { name: DISPLAY_NAME }));
      return;
    }
    const key = this.cursorKey(editor);
    const ins: Instruction = {
      id: genInsId(),
      enabled: true,
      engine: 'structured',
      fileScope: { mode: 'structured' },
      kind: 'set',
      path: key ? pathToString([key]) : '$',
      value: '',
      scope: 'all',
    };
    await this.pushInstructionAndRefresh(ins);
  }

  private cursorKey(editor: vscode.TextEditor): string {
    const doc = editor.document;
    const sel = editor.selection;
    let raw = '';
    if (!sel.isEmpty) {
      raw = doc.getText(sel).trim().split(/[\s:]+/)[0] ?? '';
    } else {
      const range = doc.getWordRangeAtPosition(sel.active, /[A-Za-z0-9_.$@\-/]+/);
      if (range) raw = doc.getText(range);
    }
    return raw.replace(/^["']|["']$/g, '');
  }

  /** 编辑器右键：把选区转义成 JS RegExp 源文本，预填一条文本替换指令。 */
  async commandUseSelectionAsPattern(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(ht('{name}：请先选中一段文本。', { name: DISPLAY_NAME }));
      return;
    }
    let text = editor.document.getText(editor.selection).trim();
    if (!text) {
      const range = editor.document.getWordRangeAtPosition(editor.selection.active);
      if (range) text = editor.document.getText(range).trim();
    }
    if (!text) {
      void vscode.window.showInformationMessage(ht('{name}：请先选中一段文本作为匹配模式。', { name: DISPLAY_NAME }));
      return;
    }
    const ins: Instruction = {
      id: genInsId(),
      enabled: true,
      engine: 'text',
      fileScope: { mode: 'all' },
      textOp: 'replace',
      pattern: escapeRegExp(text),
      replacement: '',
      flags: 'g',
    };
    await this.pushInstructionAndRefresh(ins);
  }

  /** 直接应用某个 .structedit.json：导入 → 重扫 → 应用到全部勾选文件。 */
  async commandApplyFile(): Promise<void> {
    const result = await importExpressionSet();
    if (!result) return;
    applyExpressionSet(this.state, result.set);
    this.textCache.clear();
    const { client } = await this.ensureClient();
    await this.waitReady(client);
    // 0.2.30：同样恢复集内根目录；init 带 filterReset 让面板本地条件让位。
    const restored = await this.restoreSetRoot(result.set, result.warnings, { sendInit: true, initFilterReset: true });
    if (!restored) {
      await this.doScan({ refreshFiles: true, clearCache: true, sendInit: true, initFilterReset: true });
    }
    if (result.warnings.length) {
      void vscode.window.showInformationMessage(ht('{name}：{msg}', { name: DISPLAY_NAME, msg: result.warnings.join(' ') }));
    }
    const uris = this.state.flat.filter((f) => f.checked).map((f) => f.uri);
    if (!uris.length) {
      void vscode.window.showInformationMessage(ht('{name}：表达式集未匹配到可应用的文件。', { name: DISPLAY_NAME }));
      return;
    }
    await this.onApply(uris);
  }

  async commandShowReport(): Promise<void> {
    const { client } = await this.ensureClient();
    await this.waitReady(client);
    showReport((m) => this.post(m), this.state);
  }

  /** 后两者：转发 command 给面板（UI 忽略未知 type）+ 宿主侧真正执行。 */
  async commandSelectAllMatches(): Promise<void> {
    const { client } = await this.ensureClient();
    await this.waitReady(client);
    this.postCommand('selectAllMatches');
    const hits = this.hitRelPaths();
    applyBatch(this.state.selection, hits, this.state.allRelPaths, 'selectAll');
    this.state.equivalentGlob = buildEquivalentGlob(this.state);
    this.postState(this.state.phase, ht('已全选 {n} 个命中文件', { n: hits.length }));
    this.scheduleRecompute();
  }

  async commandSequentialReview(): Promise<void> {
    const { client } = await this.ensureClient();
    await this.waitReady(client);
    this.postCommand('sequentialReview');
    this.onReview('start');
  }
}

