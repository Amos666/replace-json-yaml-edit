/**
 * VS Code 扩展入口：注册附录 B 的命令，宿主逻辑全部委托 PanelController。
 * 0.2.7 U0：提供编辑器 Tab 面板 + 原生侧栏 TreeView（唯一文件选择器）。
 *
 * TreeView 是 UI 薄壳：数据来自 controller 的现有 state，勾选/菜单/根目录
 * 全走 controller 的公共 API（复用既有消息语义），不引入后端能力。
 */

import * as vscode from 'vscode';
import { PanelController } from './controllers/controller.ts';
import { SidebarViewProvider } from './controllers/sidebarView.ts';
import { ht } from './shared/i18n.ts';
import { DISPLAY_NAME } from './controllers/types.ts';

export function activate(context: vscode.ExtensionContext): void {
  console.error('[Batch Replace] activate() v'
    + (context.extension?.packageJSON as { version?: string } | undefined)?.version
    + ' → register sidebar provider first');
  const controller = new PanelController(context);

  /* ── 0.2.14：侧栏 WebviewView 必须最先注册 ──
   * 之前放在命令注册之后：任何一步抛错都会让 provider 缺席，
   * 视图区就只剩「There is no data provider registered that can provide view data.」，
   * 且活动栏图标点了也没反应（面板靠侧栏可见性联动打开）。
   */
  const sidebar = new SidebarViewProvider(
    controller,
    (context.extension?.packageJSON as { version?: string } | undefined)?.version,
    context.extensionUri,
  );
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('structeditFiles', sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
  );
  controller.setTreeRefresh(() => sidebar.refresh());
  // 0.2.16：主题 / 字体变化联动 —— workbench.colorTheme 与 editor.font* 变化时推送 Webview 重绘。
  // 0.2.26：settings.json 直接改排除 / 只显示规则（不经侧栏面板）→ 立即重扫生效。
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
    if (e.affectsConfiguration('batchReplace.defaultExclude')
      || e.affectsConfiguration('batchReplace.includeOnly')) {
      controller.refreshForRuleChange();
      return;
    }
    if (e.affectsConfiguration('workbench.colorTheme')
      || e.affectsConfiguration('editor.fontFamily')
      || e.affectsConfiguration('editor.fontSize')
      || e.affectsConfiguration('editor.fontWeight')) {
      controller.appearanceChanged();
    }
  }));

  // 所有命令统一 try/catch：错误以 {type:'error'} 回发 Webview，不静默吞掉（§9）。
  const safe = (fn: () => void | Promise<void>): (() => Promise<void>) => async () => {
    try {
      await fn();
    } catch (e) {
      controller.postError(e);
    }
  };

  const commands: Array<[string, () => void | Promise<void>]> = [
    // 0.2.12：openPanel = 双视图总开关（图标点击 / Ctrl+Alt+B 同语义）：已全开 → 一起关；否则一起开。
    ['structedit.openPanel', () => controller.commandTogglePanelAndTree()],
    ['structedit.useCursorPath', () => controller.commandUseCursorPath()],
    ['structedit.useSelectionAsPattern', () => controller.commandUseSelectionAsPattern()],
    ['structedit.applyFile', () => controller.commandApplyFile()],
    ['structedit.showReport', () => controller.commandShowReport()],
    ['structedit.selectAllMatches', () => controller.commandSelectAllMatches()],
    ['structedit.sequentialReview', () => controller.commandSequentialReview()],
    ['structedit.undoLast', () => controller.commandUndoLast()],
    // 0.2.7 U0：侧栏 TreeView 命令
    ['structedit.setRoot', () => controller.sidebarChooseRoot()],
    ['structedit.resetRoot', () => controller.sidebarResetRoot()],
    ['structedit.refreshTree', () => controller.sidebarRefresh()],
    ['structedit.clearAll', () => controller.sidebarClearAll()],
    // 0.2.10：TreeView 过滤条件框（原型侧栏过滤入口）
    ['structedit.filterFiles', () => {
      // 打开过滤框时，保证 edit 区 webview 也一并打开
      void controller.commandOpenPanel();
      const cur = controller.getSidebarFilterText();
      return vscode.window.showInputBox({
        title: ht('{name} · 文件过滤条件', { name: DISPLAY_NAME }),
        prompt: ht('路径 / 扩展名 / 关键词，空格分隔；! 排除。例：conf *.yaml !legacy'),
        placeHolder: ht('如 conf *.yaml !legacy'),
        value: cur,
      }).then((raw) => {
        if (raw !== undefined) {
          controller.sidebarSetFilter(raw);
          void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', !!raw.trim());
        }
      });
    }],
    ['structedit.clearFilter', () => {
      controller.sidebarSetFilter('');
      void vscode.commands.executeCommand('setContext', 'structedit.hasFilter', false);
    }],
  ];

  for (const [id, handler] of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(id, safe(handler)));
  }

  // 侧栏命令（菜单由 WebviewView 内部的 HTML 实现，这些命令仍兼容旧调用入口）
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderSelect',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.folderDeselect',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeOpenFile',
    safe(() => { void controller.commandOpenPanel(); })));
  context.subscriptions.push(vscode.commands.registerCommand('structedit.treeCopyPath',
    safe(() => { /* 由侧栏 HTML 内部处理 */ })));
}

export function deactivate(): void {}
