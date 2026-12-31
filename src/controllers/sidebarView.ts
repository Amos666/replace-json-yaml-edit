/**
 * 0.2.11：原型侧栏 WebviewView —— 按 minimax 原型 sidebar 的结构渲染（root-bar / 过滤框 / 树 / 注脚），
 * 替换原生 TreeView（原生树承载不了根目录下拉条 / 行内过滤框 / 注脚）。
 * 0.2.16：HTML/CSS/JS 外提为 src/ui/sidebar.{html,css,js}（视觉对齐 VS Code 原生工作台：
 * 颜色全走 --vscode-* 变量、图标全用 codicon、无内联 style/script、CSP nonce）。
 *
 * 仍是 UI 薄壳：数据全部来自 controller 的 sidebar API，勾选/根目录/过滤/打开文件
 * 全部委托既有 API（复用 onSelect / onSelectFolder / onSetFilter / onPickDirectory），
 * 不新增任何后端能力（符合 docs/minimax-融合分析.md §7 / §9）。
 */

import * as vscode from 'vscode';
import type { PanelController, SidebarRoots } from './controller.ts';
import type { TreeNode } from '../shared/protocol.ts';
import { getHostLocale, ht } from '../shared/i18n.ts';
import { buildWebviewHtml, webviewResourceRoots } from './html.ts';

interface RenderData {
  type: 'render';
  nodes: TreeNode[];
  scopeText: string;
  filterText: string;
  rootName: string;
  roots: SidebarRoots;
  version: string;
  /** 0.2.18 i18n：侧栏自适应宿主语言（侧栏不提供手动切换入口）。 */
  lang: 'zh' | 'en';
  /** 0.2.23：生效的排除规则清单（batchReplace.defaultExclude）。 */
  excludes: string[];
  /** 0.2.25：生效的只显示规则清单（batchReplace.includeOnly，空 = 不限制）。 */
  includes: string[];
  /** 0.2.23：过滤命中是否已全部勾选（驱动全选/取消全选按钮）。 */
  allFilteredSelected: boolean;
}

type SidebarMsg =
  | { type: 'ready' }
  | { type: 'select'; path: string; checked: boolean }
  | { type: 'selectFolder'; path: string; checked: boolean }
  | { type: 'selectFolderOnly'; path: string }
  | { type: 'unselectFolder'; path: string }
  | { type: 'filter'; raw: string }
  | { type: 'clearFilter' }
  | { type: 'selectAllFiltered' }
  | { type: 'chooseRoot' }
  | { type: 'setRoot'; path: string }
  | { type: 'newFolder' }
  | { type: 'refresh' }
  | { type: 'clearAll' }
  | { type: 'focusFile'; path: string }
  | { type: 'copyPath'; path: string }
  | { type: 'addExclude'; rule: string }
  | { type: 'updateExclude'; old: string; rule: string }
  | { type: 'removeExclude'; rule: string }
  | { type: 'addInclude'; rule: string }
  | { type: 'updateInclude'; old: string; rule: string }
  | { type: 'removeInclude'; rule: string };

export class SidebarViewProvider implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private readonly controller: PanelController;
  private readonly version: string;
  private readonly extensionUri: vscode.Uri | undefined;

  constructor(controller: PanelController, version?: string, extensionUri?: vscode.Uri) {
    this.controller = controller;
    this.version = version ?? '';
    this.extensionUri = extensionUri;
  }

  /**
   * 侧栏 HTML 来自 dist/ui/sidebar.html：样式 sidebar.css、脚本 sidebar.js、codicon.css
   * 全部经 asWebviewUri 加载，CSP 为 webview.cspSource + nonce，无内联 style / script。
   */
  async resolveWebviewView(
    view: vscode.WebviewView,
  ): Promise<void> {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: this.extensionUri ? webviewResourceRoots(this.extensionUri) : undefined,
    };
    view.webview.onDidReceiveMessage((m) => this.onMessage(m as SidebarMsg));
    // 0.2.12 双视图联动：注入可见性查询，面板关闭时据此收起侧栏。
    this.controller.setSidebarVisibilityQuery(() => this.view?.visible ?? false);
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.render();
        // 侧栏可见 → 编辑面板必须一起打开（图标点击 = 两个视图一起出现）。
        void this.controller.commandOpenPanel();
      } else {
        // 侧栏隐藏（再次点击图标 / 切到其它侧栏视图）→ 编辑面板一起关闭。
        this.controller.commandClosePanelForSidebar();
      }
    });
    if (this.extensionUri) view.webview.html = await buildWebviewHtml(view.webview, this.extensionUri, 'sidebar');
    // 用户点活动栏图标打开侧栏时，同时打开 edit 区 webview（保证两个 view 一起出现）。
    if (view.visible) void this.controller.commandOpenPanel();
    this.render();
  }

  refresh(): void { this.render(); }

  private flatUri(path: string): string | undefined {
    return this.controller.getSidebarFlat().find((f) => f.path === path)?.uri;
  }

  private onMessage(m: SidebarMsg): void {
    switch (m.type) {
      case 'ready': this.render(); break;
      case 'select': {
        const uri = this.flatUri(m.path);
        if (uri) this.controller.sidebarSelect(uri, m.checked);
        break;
      }
      case 'selectFolder': this.controller.sidebarSelectFolder(m.path, m.checked); break;
      case 'selectFolderOnly':
        this.controller.sidebarClearAll();
        this.controller.sidebarSelectFolder(m.path, true);
        break;
      case 'unselectFolder': this.controller.sidebarSelectFolder(m.path, false); break;
      case 'filter': this.controller.sidebarSetFilter(m.raw); break;
      case 'clearFilter':
        this.controller.sidebarSetFilter('');
        void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', false);
        break;
      case 'selectAllFiltered': this.controller.sidebarSelectFiltered(); break;
      case 'addExclude': this.controller.sidebarAddExclude(m.rule); break;
      case 'updateExclude': this.controller.sidebarUpdateExclude(m.old, m.rule); break;
      case 'removeExclude': this.controller.sidebarRemoveExclude(m.rule); break;
      case 'addInclude': this.controller.sidebarAddInclude(m.rule); break;
      case 'updateInclude': this.controller.sidebarUpdateInclude(m.old, m.rule); break;
      case 'removeInclude': this.controller.sidebarRemoveInclude(m.rule); break;
      case 'chooseRoot': void this.controller.sidebarChooseRoot(); break;
      case 'setRoot': void this.controller.sidebarSetRoot(m.path); break;
      case 'newFolder': void this.controller.sidebarNewFolder(); break;
      case 'refresh': void this.controller.sidebarRefresh(); break;
      case 'clearAll': this.controller.sidebarClearAll(); break;
      case 'focusFile': {
        const uri = this.flatUri(m.path);
        if (uri) this.controller.sidebarFocusFile(uri);
        break;
      }
      case 'copyPath': void vscode.env.clipboard.writeText(m.path); break;
    }
  }

  private render(): void {
    if (!this.view) return;
    const root = this.controller.getScopeRoot();
    const rootName = root
      ? (root.split(/[\\/]/).filter(Boolean).pop() || root)
      : ht('工作区根目录');
    const data: RenderData = {
      type: 'render',
      nodes: this.controller.getSidebarNodes(),
      scopeText: this.controller.getSidebarScopeText(),
      filterText: this.controller.getSidebarFilterText(),
      rootName,
      roots: this.controller.getSidebarRoots(),
      version: this.version,
      lang: getHostLocale(),
      excludes: this.controller.getSidebarExcludes(),
      includes: this.controller.getSidebarIncludes(),
      allFilteredSelected: this.controller.areAllFilteredSelected(),
    };
    void this.view.webview.postMessage(data);
  }
}
